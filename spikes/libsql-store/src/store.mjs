import { createClient } from "@libsql/client";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

export class RevisionConflictError extends Error {
  constructor(sourceId, expectedRevision, actualRevision) {
    super(
      `Revision conflict for source ${sourceId}: expected ${expectedRevision}, actual ${actualRevision ?? "missing"}`
    );
    this.name = "RevisionConflictError";
    this.code = "REVISION_CONFLICT";
    this.sourceId = sourceId;
    this.expectedRevision = expectedRevision;
    this.actualRevision = actualRevision;
  }
}

export class IdempotencyConflictError extends Error {
  constructor(requestKey) {
    super(`Idempotency conflict for requestKey ${requestKey}: payload differs from original capture`);
    this.name = "IdempotencyConflictError";
    this.code = "IDEMPOTENCY_CONFLICT";
    this.requestKey = requestKey;
  }
}

export class InjectedFailureError extends Error {
  constructor(message = "Injected mid-transaction failure") {
    super(message);
    this.name = "InjectedFailureError";
    this.code = "INJECTED_FAILURE";
  }
}

export function sha256Hex(value) {
  return createHash("sha256").update(value).digest("hex");
}

function canonicalPayloadHash({ sourceId, scopeLevel, scopeId, author, sourceKind, content }) {
  return sha256Hex(
    JSON.stringify({
      sourceId: sourceId ?? null,
      scopeLevel,
      scopeId,
      author,
      sourceKind,
      content,
    })
  );
}

const SCHEMA_STATEMENTS = [
  `CREATE TABLE IF NOT EXISTS source_heads (
    source_id TEXT PRIMARY KEY,
    current_revision INTEGER NOT NULL,
    updated_at TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS source_revisions (
    revision_id TEXT PRIMARY KEY,
    source_id TEXT NOT NULL,
    revision INTEGER NOT NULL,
    scope_level TEXT NOT NULL,
    scope_id TEXT NOT NULL,
    author TEXT NOT NULL,
    source_kind TEXT NOT NULL,
    content TEXT NOT NULL,
    content_hash TEXT NOT NULL,
    predecessor_revision INTEGER,
    redacted_at TEXT,
    redaction_reason TEXT,
    recorded_at TEXT NOT NULL,
    UNIQUE(source_id, revision),
    FOREIGN KEY (source_id) REFERENCES source_heads(source_id)
  )`,
  `CREATE TABLE IF NOT EXISTS capture_idempotency (
    request_key TEXT PRIMARY KEY,
    payload_hash TEXT NOT NULL,
    source_id TEXT NOT NULL,
    revision INTEGER NOT NULL,
    revision_id TEXT NOT NULL,
    outbox_event_id TEXT NOT NULL,
    created_at TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS outbox_events (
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
  )`,
  `CREATE INDEX IF NOT EXISTS idx_source_revisions_scope ON source_revisions (scope_level, scope_id, recorded_at)`,
  `CREATE INDEX IF NOT EXISTS idx_outbox_pending ON outbox_events (dispatched_at, created_at)`,
];

function isSqliteBusyError(err) {
  const code = err?.code ?? err?.cause?.code ?? "";
  const msg = String(err?.message ?? "");
  return code === "SQLITE_BUSY" || msg.includes("SQLITE_BUSY") || msg.includes("database is locked");
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export class EncryptedCompanyStore {
  #client;
  #dbPath;
  #closed = false;
  #txQueue = Promise.resolve();

  constructor(client, dbPath) {
    this.#client = client;
    this.#dbPath = path.resolve(dbPath);
  }

  get dbPath() {
    return this.#dbPath;
  }

  get client() {
    return this.#client;
  }

  static async open({
    dbPath,
    encryptionKey,
    journalMode = "WAL",
    synchronous = "NORMAL",
    // Keep synchronous SQLite busy_timeout short (50 ms) because @libsql/client's
    // file: driver executes SQL synchronously on the Node.js main thread. A large
    // busy_timeout blocks the event loop and starves another in-process async
    // transaction trying to COMMIT; cross-process and in-process contention are
    // handled cleanly via async withBusyRetry() below.
    busyTimeoutMs = 50,
    initSchema = true,
  }) {
    if (typeof encryptionKey !== "string" || encryptionKey.length === 0) {
      throw new Error("encryptionKey must be a non-empty string");
    }

    const absPath = path.resolve(dbPath);
    fs.mkdirSync(path.dirname(absPath), { recursive: true });
    const url = pathToFileURL(absPath).href;

    const client = createClient({
      url,
      encryptionKey,
    });

    try {
      // createClient() only runs SELECT 1 which does not decrypt page 1;
      // querying sqlite_master forces header + schema decryption immediately.
      await client.execute(`PRAGMA busy_timeout = ${Number(busyTimeoutMs)}`);
      await client.execute("SELECT count(*) AS table_count FROM sqlite_master");
      await client.execute("PRAGMA foreign_keys = ON");

      if (journalMode) {
        await client.execute(`PRAGMA journal_mode = ${journalMode}`);
      }
      if (synchronous) {
        await client.execute(`PRAGMA synchronous = ${synchronous}`);
      }

      const store = new EncryptedCompanyStore(client, absPath);
      if (initSchema) {
        await store.withWriteTx(async (exec) => {
          for (const stmt of SCHEMA_STATEMENTS) {
            await exec(stmt);
          }
        });
      }

      return store;
    } catch (err) {
      client.close();
      throw err;
    }
  }

  async pragma(name) {
    const res = await this.#client.execute(`PRAGMA ${name}`);
    return res.rows;
  }

  /**
   * Runs an interactive BEGIN IMMEDIATE transaction on the store's single
   * underlying connection (serialized per store instance via #txQueue).
   *
   * Note: We avoid @libsql/client's `client.transaction("write")` because in
   * @libsql/client@0.15.15 it sets `this.#db = null` and opens a new native
   * handle per transaction without closing it on commit/close.
   */
  withWriteTx(fn) {
    const run = async () => {
      return withBusyRetry(async () => {
        await this.#client.execute("BEGIN IMMEDIATE");
        try {
          const result = await fn((stmt, args) =>
            args === undefined ? this.#client.execute(stmt) : this.#client.execute({ sql: stmt, args })
          );
          await this.#client.execute("COMMIT");
          return result;
        } catch (err) {
          try {
            await this.#client.execute("ROLLBACK");
          } catch {
            // ignore rollback error if transaction was not active
          }
          throw err;
        }
      });
    };

    const next = this.#txQueue.then(run, run);
    this.#txQueue = next.catch(() => {});
    return next;
  }

  async capture({
    sourceId = undefined,
    scopeLevel = "project",
    scopeId = "proj-default",
    author = "agent:test",
    sourceKind = "report",
    content,
    requestKey,
    injectFailureAfterRevision = false,
  }) {
    if (!requestKey) {
      throw new Error("requestKey is required");
    }
    const payloadHash = canonicalPayloadHash({
      sourceId,
      scopeLevel,
      scopeId,
      author,
      sourceKind,
      content,
    });
    const contentHash = sha256Hex(content);

    return this.withWriteTx(async (exec) => {
      const existing = await exec(
        `SELECT request_key, payload_hash, source_id, revision, revision_id, outbox_event_id
         FROM capture_idempotency
         WHERE request_key = ?`,
        [requestKey]
      );

      if (existing.rows.length > 0) {
        const row = existing.rows[0];
        if (row.payload_hash !== payloadHash) {
          throw new IdempotencyConflictError(requestKey);
        }
        const revRow = await exec(
          `SELECT content_hash FROM source_revisions WHERE revision_id = ?`,
          [row.revision_id]
        );
        return {
          sourceId: row.source_id,
          revision: Number(row.revision),
          revisionId: row.revision_id,
          outboxEventId: row.outbox_event_id,
          contentHash: revRow.rows[0]?.content_hash ?? contentHash,
          deduplicated: true,
        };
      }

      const resolvedSourceId = sourceId ?? randomUUID();
      const revision = 1;
      const revisionId = randomUUID();
      const eventId = randomUUID();
      const now = new Date().toISOString();

      await exec(
        `INSERT INTO source_heads (source_id, current_revision, updated_at)
         VALUES (?, ?, ?)`,
        [resolvedSourceId, revision, now]
      );

      await exec(
        `INSERT INTO source_revisions (
           revision_id, source_id, revision, scope_level, scope_id,
           author, source_kind, content, content_hash,
           predecessor_revision, redacted_at, redaction_reason, recorded_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, ?)`,
        [
          revisionId,
          resolvedSourceId,
          revision,
          scopeLevel,
          scopeId,
          author,
          sourceKind,
          content,
          contentHash,
          now,
        ]
      );

      if (injectFailureAfterRevision) {
        throw new InjectedFailureError("Simulated failure after source_revisions insert");
      }

      await exec(
        `INSERT INTO outbox_events (
           event_id, event_type, event_version, scope_level, scope_id,
           source_id, revision, payload_json, created_at, dispatched_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
        [
          eventId,
          "source.captured",
          1,
          scopeLevel,
          scopeId,
          resolvedSourceId,
          revision,
          JSON.stringify({ revisionId, contentHash }),
          now,
        ]
      );

      await exec(
        `INSERT INTO capture_idempotency (
           request_key, payload_hash, source_id, revision, revision_id, outbox_event_id, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
        [requestKey, payloadHash, resolvedSourceId, revision, revisionId, eventId, now]
      );

      return {
        sourceId: resolvedSourceId,
        revision,
        revisionId,
        outboxEventId: eventId,
        contentHash,
        deduplicated: false,
      };
    });
  }

  async correct({
    sourceId,
    expectedRevision,
    scopeLevel = "project",
    scopeId = "proj-default",
    author = "agent:test",
    sourceKind = "correction",
    content,
    injectFailureAfterRevision = false,
  }) {
    const contentHash = sha256Hex(content);

    return this.withWriteTx(async (exec) => {
      const now = new Date().toISOString();
      const nextRevision = expectedRevision + 1;

      const updateRes = await exec(
        `UPDATE source_heads
         SET current_revision = ?, updated_at = ?
         WHERE source_id = ? AND current_revision = ?`,
        [nextRevision, now, sourceId, expectedRevision]
      );

      if (updateRes.rowsAffected === 0) {
        const headRes = await exec(
          `SELECT current_revision FROM source_heads WHERE source_id = ?`,
          [sourceId]
        );
        const actual = headRes.rows.length > 0 ? Number(headRes.rows[0].current_revision) : null;
        throw new RevisionConflictError(sourceId, expectedRevision, actual);
      }

      const revisionId = randomUUID();
      const eventId = randomUUID();

      await exec(
        `INSERT INTO source_revisions (
           revision_id, source_id, revision, scope_level, scope_id,
           author, source_kind, content, content_hash,
           predecessor_revision, redacted_at, redaction_reason, recorded_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?)`,
        [
          revisionId,
          sourceId,
          nextRevision,
          scopeLevel,
          scopeId,
          author,
          sourceKind,
          content,
          contentHash,
          expectedRevision,
          now,
        ]
      );

      if (injectFailureAfterRevision) {
        throw new InjectedFailureError("Simulated failure during correct before outbox insert");
      }

      await exec(
        `INSERT INTO outbox_events (
           event_id, event_type, event_version, scope_level, scope_id,
           source_id, revision, payload_json, created_at, dispatched_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
        [
          eventId,
          "source.corrected",
          1,
          scopeLevel,
          scopeId,
          sourceId,
          nextRevision,
          JSON.stringify({
            revisionId,
            predecessorRevision: expectedRevision,
            contentHash,
          }),
          now,
        ]
      );

      return {
        sourceId,
        revision: nextRevision,
        revisionId,
        outboxEventId: eventId,
        contentHash,
      };
    });
  }

  async getSourceHistory(sourceId) {
    const res = await this.#client.execute({
      sql: `SELECT revision_id, source_id, revision, scope_level, scope_id, author, source_kind,
                   content, content_hash, predecessor_revision, recorded_at
            FROM source_revisions
            WHERE source_id = ?
            ORDER BY revision ASC`,
      args: [sourceId],
    });
    return res.rows;
  }

  async listOutboxEvents(sourceId = null) {
    if (sourceId) {
      const res = await this.#client.execute({
        sql: `SELECT event_id, event_type, event_version, scope_level, scope_id, source_id, revision, payload_json, created_at
              FROM outbox_events
              WHERE source_id = ?
              ORDER BY revision ASC, created_at ASC`,
        args: [sourceId],
      });
      return res.rows;
    }
    const res = await this.#client.execute(
      `SELECT event_id, event_type, event_version, scope_level, scope_id, source_id, revision, payload_json, created_at
       FROM outbox_events
       ORDER BY created_at ASC, event_id ASC`
    );
    return res.rows;
  }

  async backupTo(backupPath) {
    const absBackup = path.resolve(backupPath);
    fs.mkdirSync(path.dirname(absBackup), { recursive: true });
    if (fs.existsSync(absBackup)) {
      fs.rmSync(absBackup, { force: true });
    }
    await this.#client.execute({
      sql: "VACUUM INTO ?",
      args: [absBackup],
    });
    return absBackup;
  }

  async computeIntegrityDigest() {
    const heads = await this.#client.execute(
      `SELECT source_id, current_revision FROM source_heads ORDER BY source_id ASC`
    );
    const revisions = await this.#client.execute(
      `SELECT revision_id, source_id, revision, content_hash FROM source_revisions ORDER BY source_id ASC, revision ASC`
    );
    const outbox = await this.#client.execute(
      `SELECT event_id, event_type, source_id, revision, payload_json FROM outbox_events ORDER BY event_id ASC`
    );
    const idemp = await this.#client.execute(
      `SELECT request_key, payload_hash, source_id, revision FROM capture_idempotency ORDER BY request_key ASC`
    );

    const revisionHashes = revisions.rows.map((r) => ({
      revisionId: r.revision_id,
      sourceId: r.source_id,
      revision: Number(r.revision),
      contentHash: r.content_hash,
    }));

    const digest = sha256Hex(
      JSON.stringify({
        heads: heads.rows.map((r) => [r.source_id, Number(r.current_revision)]),
        revisions: revisionHashes,
        outbox: outbox.rows.map((r) => [r.event_id, r.event_type, r.source_id, Number(r.revision), r.payload_json]),
        idempotency: idemp.rows.map((r) => [r.request_key, r.payload_hash, r.source_id, Number(r.revision)]),
      })
    );

    return {
      digest,
      counts: {
        heads: heads.rows.length,
        revisions: revisions.rows.length,
        outbox: outbox.rows.length,
        idempotency: idemp.rows.length,
      },
      revisionHashes,
    };
  }

  close() {
    if (!this.#closed) {
      this.#closed = true;
      this.#client.close();
    }
  }
}

async function withBusyRetry(fn, maxAttempts = 20) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await fn();
    } catch (err) {
      if (isSqliteBusyError(err) && attempt < maxAttempts) {
        await sleep(Math.min(5 * attempt, 50));
        continue;
      }
      throw err;
    }
  }
}
