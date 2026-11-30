# Encrypted libSQL storage

## Trust boundary

The system capture capability protects against forged caller input and public API misuse within one composed host. A process holding the company key and filesystem access can already write arbitrary records. Hostile in-process code isolation is M4 work under [ADR 0002](../../docs/adr/0002-in-process-provider-trust.md).

## Claim queries

By default, queryClaims returns claims belonging to each source's current revision (as of recordedAt when supplied). Set history: true to include every non-redacted claim revision matching the filters. Historical citations use this option to retain access to exact evidence.

## Closing on Windows

libSQL retains file handles until native prepared statements are garbage-collected. Closing storage closes its
clients and, on Windows, collects only when the embedding process already exposes GC (for example, when started
with `--expose-gc`). Otherwise remaining handles are released at process exit or when the embedder runs garbage
collection itself. Storage never changes process-wide V8 flags.

## Migration rollback

Before upgrading, stop all writers and retain the company key. The v1-to-v2
migration records its encrypted rollback snapshot in the adjacent
`*.v1-manifest.json`. To roll back, stop all processes, preserve the current
database separately, remove its WAL/SHM sidecars, and restore the listed
snapshot to the original database path. Use the matching v1 software and key.
Any writes committed after migration will be absent from that snapshot.

Migration snapshots retain pre-redaction content. After accepting the upgrade,
call the trusted storage admin operation `deleteMigrationSnapshots` with a
company-scoped admin context. Redaction reports pending physical erasure until
the snapshots and pending WAL erasure are cleared. Do not restore a snapshot
containing data that has subsequently been redacted.

The shared audit store is migrated with its own snapshot (`audit.db.v1-*.backup`
and `audit.db.v1-manifest.json`). It holds record references and actors, not
company content, and it spans companies, so `deleteMigrationSnapshots` does not
touch it. After accepting the upgrade, an operator deletes those two files with
all processes stopped.

Migration discards v1 consumer checkpoints (v1 recorded a claim as completion),
so subscribers receive every historical event once more after upgrading. This is
safe because delivery is idempotent on `event.id`.

## Durable delivery

Each company file holds an outbox of committed events and one checkpoint per
consumer and event. The host's `DurableEventDispatcher` drains it:

- A consumer claims the oldest unprocessed event in commit order with a lease
  (owner and token). `renew` extends only the caller's own live lease and never
  shortens it. `markProcessed` and `release` are fenced by owner, token and
  exact scope, so a stale owner can't complete or release another's claim.
- Delivery is at least once and may overlap after a lease expires. Subscribers
  must be idempotent on `event.id`; `packages/host/test/helpers/subscriber-conformance.ts`
  checks this.
- Each claim increments `attempts` on the checkpoint. A failure stores only an
  upper-case error code (`HANDLER_ERROR`, `STORAGE_ERROR` or a `MemoryError`
  code), never message text. Failed events retry at a capped backoff and are
  never skipped. `DurableEventDispatcher.status()` lists deliveries stuck past
  `stuckAttempts` (default 10). The server doesn't expose it yet.
- An empty poll is a read-only indexed query and takes no write lock.
