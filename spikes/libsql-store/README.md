# Spike: Encrypted per-company libSQL store (`NMM-3`)

**Environment verified:** Windows (`win32 x64`), Node.js `v22.23.2`, `@libsql/client@0.15.15` (`libsql@0.5.29`, SQLite `3.45.1`).

## How to run

```bash
cd spikes/libsql-store
pnpm install --ignore-workspace
pnpm test
pnpm run bench
```

## Verdict

`@libsql/client` in local `file:` mode **supports transparent page-level encryption at rest on Node 22 / Windows** via `encryptionKey`, including encrypted WAL frames and encrypted `VACUUM INTO` backups. It satisfies all M0 storage requirements (per-company key isolation, atomic source revision + outbox transactions, optimistic revision concurrency, idempotent capture, encrypted backup/restore, and crypto-shredding) **provided `storage-libsql` works around three `@libsql/client` / Windows native driver quirks documented below.**

---

## Findings by check

| # | Check | Result | Notes |
|---|---|---|---|
| 1 | Encryption at rest | Pass | Main `.db` header is encrypted (not `SQLite format 3\0`); plaintext markers absent from `.db` and `-wal`. Wrong or missing key fails with `SQLITE_NOTADB: file is not a database`. |
| 2 | Two company DBs, distinct keys | Pass | Separate files with distinct keys are fully isolated; opening Company A with Company B's key fails with `SQLITE_NOTADB`. |
| 3 | Atomic revision + outbox | Pass | `BEGIN IMMEDIATE` writes `source_heads`, `source_revisions`, `outbox_events`, and `capture_idempotency` together. Mid-transaction thrown error triggers `ROLLBACK`, leaving zero rows in all tables. |
| 4 | Optimistic revision (`correct`) | Pass | Tested both (a) two concurrent connections in one process and (b) two separate Node processes (`src/worker-correct.mjs`). Conditional `UPDATE source_heads SET current_revision = ? WHERE source_id = ? AND current_revision = ?` lets exactly one writer advance `1 -> 2`; the loser receives `RevisionConflictError`. |
| 5 | Idempotent `capture` | Pass | Repeating `requestKey` with identical canonical payload hash returns the original `sourceId`, `revision`, `revisionId`, `outboxEventId`, and `contentHash` (`deduplicated: true`) without duplicate rows. Reusing `requestKey` with different content throws `IdempotencyConflictError`. |
| 6 | Backup and restore | Pass | `VACUUM INTO` captures uncheckpointed WAL rows into a single encrypted `delete`-mode snapshot file. Restoring to a new path and opening with the same key matches `computeIntegrityDigest()` (counts + SHA-256 content hashes). |
| 7 | Crypto-shred | Pass | Removing/discarding the company key renders both the live `.db` and the `VACUUM INTO` backup unreadable (`SQLITE_NOTADB` on unkeyed or replacement-key open; no plaintext markers). |
| 8 | WAL, Windows locks, perf, sizes | Pass | See measurements and limits below. |

---

## Limits and quirks of libSQL local encryption

### 1. Cipher and key verification
- **Cipher:** `libsql@0.5.29` defaults to **`aes256cbc`** (`PRAGMA cipher` returns `aes256cbc`). `@libsql/client@0.15.15` only forwards `encryptionKey` (not `encryptionCipher`), and the Windows native binary rejects `aes128cbc`, `chacha20`, and `sqlcipher`.
- **Empty key disables encryption:** Passing `encryptionKey: ""` or omitting it creates/opens an unencrypted SQLite file. `storage-libsql` must reject empty keys before calling `createClient`.
- **Lazy key check in `createClient()`:** `@libsql/client`'s `createClient()` runs `SELECT 1 AS checkThatTheDatabaseCanBeOpened`, which does **not** touch page 1 (`sqlite_master`) and therefore **succeeds even with a wrong key**. `EncryptedCompanyStore.open()` runs `SELECT count(*) FROM sqlite_master` immediately on open so bad/missing keys fail fast.

### 2. WAL and backup encryption
- **Default journal mode:** `@libsql/client` opens new databases in `delete` mode unless `PRAGMA journal_mode = WAL` is executed.
- **WAL encryption:** In `WAL` mode, the 32-byte WAL file header magic (`0x377f0682`) and frame headers are unencrypted SQLite metadata, while **page payloads inside `-wal` frames are encrypted** with `aes256cbc` (confirmed by scanning `-wal` bytes for plaintext markers).
- **Backups (`VACUUM INTO`):** `VACUUM INTO ?` produces a consistent, compacted, `delete`-mode database file **encrypted with the same `encryptionKey`**, including any uncommitted/uncheckpointed WAL frames present at the start of `VACUUM INTO`.

### 3. Windows file locking and `@libsql/client` driver traps
1. **Immediate `unlink` after `close()` returns `EBUSY`:** `libsql@0.5.29`'s `Statement` wrapper exposes no `.finalize()` method, and `@libsql/client` calls `db.prepare(sql)` on every query. On Windows, the native handle stays open until V8 GC + Neon finalizers run on a subsequent tick (or process exit), so `fs.rmSync(dbPath)` immediately after `client.close()` fails with `EBUSY`. (Not an issue for normal operation or crypto-shredding, which destroys the key rather than relying on synchronous unlink; relevant for company-delete file cleanup and tests.)
2. **Avoid `client.transaction("write")` in high-throughput loops:** In `@libsql/client@0.15.15` (`lib-esm/sqlite3.js`), `client.transaction()` sets `this.#db = null` and hands the `Database` instance to `Sqlite3Transaction`, which **never closes `this.#database` on `commit()` or `close()`**. Every transaction therefore opens a new native connection (with encryption setup + page-1 read) and leaks the handle until GC. Running 3 x 1,000 `client.transaction("write")` loops in one process leaked 3,000+ native handles and crashed at Windows process exit (`-1073741819` / `0xC0000005`). Reusing the single connection via `client.batch(..., "write")` or a per-store serialized `BEGIN IMMEDIATE` queue (`withWriteTx`) fixes both the leak and the exit crash, and is ~73x faster.
3. **Avoid large synchronous `PRAGMA busy_timeout` with multi-connection in-process contention:** `@libsql/client`'s `file:` driver executes SQL synchronously on the Node.js main thread. If two connections in the same process contend on `BEGIN IMMEDIATE` with `busy_timeout = 5000`, SQLite's C sleep blocks the Node event loop for the full 5,000 ms, starving the connection trying to `await COMMIT`. Keeping `busy_timeout = 50` ms combined with async JS retry backoff (`withBusyRetry`) handles both in-process and cross-process contention in tens of milliseconds without event-loop starvation.

---

## Measurements (1,000 single-row transactions, Node `v22.23.2`, `win32 x64`)

Measured by `pnpm run bench` (`src/benchmark.mjs`) using `client.batch([...], "write")` on a single encrypted connection:

| Mode | Total (1000 tx) | p50 | p95 | p99 | max | Empty DB | DB after 1000 rows (pre-ckpt) | WAL (pre-ckpt) | DB after `TRUNCATE` | `VACUUM INTO` backup |
|---|---|---|---|---|---|---|---|---|---|---|
| `WAL` + `synchronous=NORMAL` | 184.38 ms | 0.153 ms | 0.204 ms | 0.248 ms | 16.218 ms | 4,096 B | 77,824 B | 4,120,032 B | 81,920 B | 81,920 B |
| `WAL` + `synchronous=FULL` | 787.05 ms | 0.740 ms | 0.878 ms | 0.999 ms | 2.177 ms | 4,096 B | 77,824 B | 4,120,032 B | 81,920 B | 81,920 B |
| `DELETE` + `synchronous=FULL` | 2,953.26 ms | 2.914 ms | 3.198 ms | 3.575 ms | 7.905 ms | 12,288 B | 81,920 B | 0 B | 81,920 B | 81,920 B |

*(For comparison, using `@libsql/client`'s handle-leaking `client.transaction("write")` in `WAL + NORMAL` measured `11,531.53 ms` total, `p50 = 11.398 ms`, `p95 = 12.917 ms`.)*

**Recommendation for `storage-libsql`:** Use `PRAGMA journal_mode = WAL` with `PRAGMA synchronous = NORMAL` (or `FULL` where power-loss durability of every individual commit outweighs 0.8 ms latency), run `PRAGMA wal_checkpoint(TRUNCATE)` periodically / before shutdown, and serialize interactive writes on a single connection per company store via an async queue wrapping `BEGIN IMMEDIATE`.

---

## Proposed minimal schema (`packages/storage-libsql`)

Each company database uses this core schema (one encrypted `.db` per company, plus separate encrypted stores for `platform_outcomes`, `group_learning`, `export_mapping`, `credentials`, and `audit_log` per `docs/03-Engineering-Handoff.md`):

```sql
CREATE TABLE IF NOT EXISTS source_heads (
  source_id TEXT PRIMARY KEY,
  current_revision INTEGER NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS source_revisions (
  revision_id TEXT PRIMARY KEY,
  source_id TEXT NOT NULL REFERENCES source_heads(source_id),
  revision INTEGER NOT NULL,
  scope_level TEXT NOT NULL,         -- 'company' | 'team' | 'project'
  scope_id TEXT NOT NULL,
  author TEXT NOT NULL,
  source_kind TEXT NOT NULL,
  content TEXT NOT NULL,
  content_hash TEXT NOT NULL,        -- sha256 hex
  predecessor_revision INTEGER,
  redacted_at TEXT,
  redaction_reason TEXT,
  redacted_by TEXT,
  recorded_at TEXT NOT NULL,
  UNIQUE (source_id, revision)
);

CREATE TABLE IF NOT EXISTS capture_idempotency (
  request_key TEXT PRIMARY KEY,
  payload_hash TEXT NOT NULL,
  source_id TEXT NOT NULL,
  revision INTEGER NOT NULL,
  revision_id TEXT NOT NULL,
  outbox_event_id TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS outbox_events (
  event_id TEXT PRIMARY KEY,
  event_type TEXT NOT NULL,
  event_version INTEGER NOT NULL,
  scope_level TEXT NOT NULL,
  scope_id TEXT NOT NULL,
  source_id TEXT NOT NULL,
  revision INTEGER NOT NULL,
  payload_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  dispatched_at TEXT
);

CREATE TABLE IF NOT EXISTS event_checkpoints (
  consumer_id TEXT PRIMARY KEY,
  last_event_id TEXT NOT NULL,
  last_processed_at TEXT NOT NULL
);

-- M1 domain tables stored in the same per-company encrypted store:
-- claims, claim_conflicts, decisions, decision_premises, reviews, review_entries,
-- work_log_entries, wiki_pages, handoff_snapshots.
```

---

## Proposed `StorageProvider` method list (`packages/contracts` -> `packages/storage-libsql`)

```ts
export interface StorageProvider {
  // Lifecycle & store management
  openCompanyStore(companyId: string, encryptionKey: string): Promise<CompanyStoreHandle>;
  closeCompanyStore(companyId: string): Promise<void>;
  healthCheck(companyId: string): Promise<{ ok: boolean; journalMode: string; cipher: string }>;

  // Sources & revisions (atomic with outbox)
  captureSource(companyId: string, input: CaptureSourceInput, requestKey: string): Promise<CaptureResult>;
  correctSource(companyId: string, input: CorrectSourceInput): Promise<CorrectResult>;
  getSourceRevision(companyId: string, sourceId: string, revision?: number): Promise<SourceRevision | null>;
  listSourceRevisions(companyId: string, filter: ScopeFilter): Promise<SourceRevision[]>;
  redactRevision(companyId: string, revisionId: string, reason: string, actor: string): Promise<RedactionResult>;

  // Claims, decisions, reviews, work log, derived views (M1+)
  upsertClaims(companyId: string, claims: ClaimInput[]): Promise<void>;
  queryClaims(companyId: string, filter: ClaimQuery): Promise<Claim[]>;
  recordDecision(companyId: string, decision: DecisionInput): Promise<Decision>;
  getDecision(companyId: string, decisionId: string): Promise<Decision | null>;
  upsertReview(companyId: string, review: ReviewInput): Promise<Review>;
  listReviews(companyId: string, filter: ReviewFilter): Promise<Review[]>;
  appendWorkLog(companyId: string, entry: WorkLogInput): Promise<WorkLogEntry>;
  listWorkLog(companyId: string, filter: ScopeFilter): Promise<WorkLogEntry[]>;
  saveDerivedPage(companyId: string, page: DerivedPageInput): Promise<DerivedPage>;
  getDerivedPage(companyId: string, pageId: string): Promise<DerivedPage | null>;

  // Outbox & checkpoints
  claimPendingOutboxEvents(companyId: string, limit: number): Promise<OutboxEvent[]>;
  markOutboxDispatched(companyId: string, eventIds: string[]): Promise<void>;
  getCheckpoint(companyId: string, consumerId: string): Promise<string | null>;
  saveCheckpoint(companyId: string, consumerId: string, lastEventId: string): Promise<void>;

  // Backup, restore, and crypto-shred support
  backupCompanyStore(companyId: string, destinationPath: string): Promise<BackupManifest>;
  verifyBackupIntegrity(backupPath: string, encryptionKey: string): Promise<IntegrityDigest>;
  exportPortableBundle(companyId: string): Promise<PortableExportBundle>;
}
```
