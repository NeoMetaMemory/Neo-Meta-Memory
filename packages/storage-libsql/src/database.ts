import { createClient } from '@libsql/client';
import type { Client, InValue, Row } from '@libsql/client';
import { createHash, createHmac, randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { basename, dirname, join, resolve } from 'node:path';
import { closeSync, existsSync, fsyncSync, openSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { MemoryError } from '@nmm/contracts';

export const tables = ['source_heads', 'source_revisions', 'claims', 'decisions', 'conditions',
  'reviews', 'review_entries', 'work_log', 'outbox_events', 'consumer_checkpoints', 'capture_idempotency', 'revision_order', 'erasure_pending', 'redaction_lineage'] as const;
export type Table = typeof tables[number] | 'audit_events';
export const schemaVersion = 2 as const;

// A failed native BEGIN can retain a statement until GC. Coordinate local
// connections to the same file; other processes still use bounded busy retry.
const fileQueues = new Map<string, Promise<unknown>>();

export function canonical(value: unknown): string {
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  if (value !== null && typeof value === 'object') {
    return '{' + Object.entries(value).filter(([, item]) => item !== undefined)
      .sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
      .map(([key, item]) => JSON.stringify(key) + ':' + canonical(item)).join(',') + '}';
  }
  return JSON.stringify(value);
}
export const sha256 = (value: string | Buffer): string => createHash('sha256').update(value).digest('hex');

function tableSql(table: Table): string {
  const extra = table === 'review_entries' ? ', decision_id TEXT NOT NULL, condition_key TEXT NOT NULL'
    : table === 'reviews' ? ', superseded_by TEXT, superseded_reason TEXT' : '';
  return 'CREATE TABLE ' + table + ' (scope TEXT NOT NULL, id TEXT NOT NULL, rev INTEGER NOT NULL, body TEXT NOT NULL, content_hash TEXT NOT NULL' + extra + ', PRIMARY KEY(scope,id,rev))';
}

const indexes = {
  one_open_review: "CREATE UNIQUE INDEX one_open_review ON reviews(scope,json_extract(body,'$.decisionId'),json_extract(body,'$.conditionKey')) WHERE json_extract(body,'$.review.state') IN ('open','acknowledged')",
  claim_lookup: "CREATE INDEX claim_lookup ON claims(scope,json_extract(body,'$.metric'),json_extract(body,'$.subject'),json_extract(body,'$.validPeriod.start'),json_extract(body,'$.validPeriod.end'))",
  unique_review_trigger: "CREATE UNIQUE INDEX unique_review_trigger ON review_entries(scope,decision_id,condition_key,json_extract(body,'$.entry.triggeringRevision.id'),rev)",
};

const outboxIndex = "CREATE INDEX processed_checkpoint ON consumer_checkpoints(scope,json_extract(body,'$.consumer'),json_extract(body,'$.eventId')) WHERE json_extract(body,'$.state')='processed'";

function unavailable(): MemoryError {
  return new MemoryError('PROVIDER_UNAVAILABLE', 'Encrypted database operation failed or integrity check failed');
}
function busy(error: unknown): boolean {
  const code = (error as { code?: string })?.code;
  return code === 'SQLITE_BUSY' || code === 'SQLITE_LOCKED';
}
async function retry<T>(operation: () => Promise<T>): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try { return await operation(); }
    catch (error) {
      if (!busy(error) || attempt >= 10) throw error;
      await delay(10 + attempt * 15);
    }
  }
}

export class Database {
  private queue: Promise<unknown> = Promise.resolve();
  private closed = false;
  private ready = false;
  readonly #key: Buffer;
  private constructor(private readonly client: Client, key: Buffer, readonly audit: boolean, private readonly path: string) {
    this.#key = key;
  }

  static async open(path: string, key: Buffer, audit = false, initialize = true): Promise<Database> {
    if (key.length !== 32) throw unavailable();
    const existed = existsSync(path);
    if (!initialize && !existed) throw unavailable();
    let client: Client | undefined;
    try {
      client = createClient({ url: pathToFileURL(path).href, encryptionKey: key.toString('hex') });
      const db = new Database(client, Buffer.from(key), audit, process.platform === 'win32' ? resolve(path).toLowerCase() : resolve(path));
      await client.execute('PRAGMA busy_timeout = 50');
      await retry(() => client!.execute('SELECT count(*) FROM sqlite_master'));
      const version = Number((await db.sql('PRAGMA user_version'))[0]?.user_version);
      // Refuse unsupported existing files before changing their journal mode or schema.
      if (version !== schemaVersion && !(initialize && (version === 1 || (!existed && version === 0)))) throw unavailable();
      if (initialize) {
        if (version === schemaVersion) await db.validateSchema();
        await retry(() => client!.execute('PRAGMA journal_mode = WAL'));
        await client.execute('PRAGMA synchronous = FULL');
        await client.execute('PRAGMA secure_delete = ON');
        if (version === 1) await db.migrateV1(path);
        if (version === 0) await db.transaction(async () => {
          const current = Number((await db.sql('PRAGMA user_version'))[0]?.user_version);
          if (current === schemaVersion) return;
          if (current !== 0) throw unavailable();
          for (const table of audit ? ['audit_events'] as const : tables) await db.sql(tableSql(table));
          if (!audit) {
            for (const sql of Object.values(indexes)) await db.sql(sql);
            await db.sql(outboxIndex);
          }
          await db.sql('PRAGMA user_version = ' + schemaVersion);
        });
      }

      await db.validateSchema();
      db.ready = true;
      return db;
    } catch {
      client?.close();
      await releaseNativeHandles();
      throw unavailable();
    }
  }

  private async migrateV1(path: string): Promise<void> {
    await this.transaction(async () => {
      const current = Number((await this.sql('PRAGMA user_version'))[0]?.user_version);
      if (current === schemaVersion) return;
      if (current !== 1) throw unavailable();
      const expected = await this.digest(1);
      // BEGIN IMMEDIATE excludes competing writers. A separate WAL reader can
      // vacuum the committed v1 snapshot while the migration holds that lock.
      const backup = path + '.v1-' + randomUUID() + '.backup';
      // A prior interrupted migration left the original v1 intact. Remove its
      // incomplete snapshot before creating a replacement under the writer lock.
      await this.removeMigrationSnapshots();
      writeFileSync(path + '.v1-manifest.json', JSON.stringify({ snapshots: [basename(backup)] }), { mode: 0o600, flush: true });
      const reader = createClient({ url: pathToFileURL(path).href, encryptionKey: this.#key.toString('hex') });
      try {
        await reader.execute('PRAGMA busy_timeout = 50');
        await reader.execute('PRAGMA synchronous = FULL');
        await reader.execute({ sql: 'VACUUM INTO ?', args: [backup] });
      } finally { reader.close(); }
      const snapshotClient = createClient({ url: pathToFileURL(backup).href, encryptionKey: this.#key.toString('hex') });
      const snapshot = new Database(snapshotClient, Buffer.from(this.#key), this.audit, backup);
      try {
        if (await snapshot.digest(1) !== expected) throw unavailable();
      } finally { await snapshot.close(false); }
      const fd = openSync(backup, 'r+');
      try { fsyncSync(fd); } finally { closeSync(fd); }
      if (process.platform !== 'win32') {
        const directory = openSync(resolve(backup, '..'), 'r');
        try { fsyncSync(directory); } finally { closeSync(directory); }
      }
      // V1 recorded a claim as completion. It cannot distinguish success from
      // a crashed claimant. Replay these events using the idempotency contract.
      if (!this.audit) { 
        await this.sql('DELETE FROM consumer_checkpoints');
        await this.sql(outboxIndex);
      }
      await this.sql('PRAGMA user_version = ' + schemaVersion);
    });
  }

  async sql(sql: string, args: InValue[] = []): Promise<Row[]> {
    return (await this.client.execute({ sql, args })).rows;
  }

  /** Serialize reads and writes on this connection. Other connections retry a busy BEGIN. */
  async run<T>(operation: () => Promise<T>): Promise<T> {
    const previous = fileQueues.get(this.path) ?? Promise.resolve();
    const result = previous.then(async () => {
      if (this.closed) throw unavailable();
      try { return await operation(); }
      catch (error) {
        if (error instanceof MemoryError) throw error;
        if ((error as { code?: string })?.code?.startsWith('SQLITE_CONSTRAINT')) throw new MemoryError('CONFLICT');
        throw unavailable();
      }
    });
    const tail = result.catch(() => undefined);
    this.queue = tail;
    fileQueues.set(this.path, tail);
    void tail.then(() => { if (fileQueues.get(this.path) === tail) fileQueues.delete(this.path); });
    return result;
  }

  async transaction<T>(operation: () => Promise<T>): Promise<T> {
    return this.run(async () => {
      await retry(() => this.sql('BEGIN IMMEDIATE'));
      let result: T;
      try {
        result = await operation();
        await retry(() => this.sql('COMMIT'));
      } catch (error) {
        await this.sql('ROLLBACK');
        throw error;
      }
      if (this.ready && !this.audit) await this.retryErasure();
      return result;
    });
  }

  private mac(table: Table, scope: string, id: string, rev: number, body: string): string {
    return createHmac('sha256', this.#key).update(canonical([table, scope, id, rev, body])).digest('hex');
  }

  decode<T>(table: Table, row: Row): T {
    const { scope, id, rev, body, content_hash } = row;
    if (typeof scope !== 'string' || typeof id !== 'string' || typeof body !== 'string'
      || this.mac(table, scope, id, Number(rev), body) !== content_hash) throw unavailable();
    const value = JSON.parse(body);
    if (table === 'review_entries' && ('decisionId' in value || 'conditionKey' in value)
      && (value.decisionId !== row.decision_id || value.conditionKey !== row.condition_key)) throw unavailable();
    if (table === 'reviews' && (value.supersededReason ?? null) !== row.superseded_reason) throw unavailable();
    return value as T;
  }

  async get<T>(table: Table, scope: string, id: string, rev: number): Promise<T | undefined> {
    const [row] = await this.sql('SELECT * FROM ' + table + ' WHERE scope=? AND id=? AND rev=?', [scope,id,rev]);
    return row ? this.decode<T>(table,row) : undefined;
  }

  async list<T>(table: Table, scope: string, id?: string): Promise<T[]> {
    const rows = await this.sql('SELECT * FROM ' + table + ' WHERE scope=?' + (id === undefined ? '' : ' AND id=?') + ' ORDER BY rowid',
      id === undefined ? [scope] : [scope,id]);
    return rows.map(row => this.decode<T>(table,row));
  }

  async put(table: Table, scope: string, id: string, rev: number, value: unknown, replace = false): Promise<void> {
    // Preserve the original JSON property order so source payload hashes remain reproducible.
    const body = JSON.stringify(value);
    const args = [scope,id,rev,body,this.mac(table,scope,id,rev,body)];
    if (replace) {
      // Verify old content before replacing it.
      if (await this.get(table,scope,id,rev) === undefined) throw new MemoryError('NOT_FOUND');
      if (table === 'reviews') {
        const review = value as { supersededReason?: string };
        await this.sql('UPDATE reviews SET body=?,content_hash=?,superseded_reason=? WHERE scope=? AND id=? AND rev=?',
          [body,args[4]!,review.supersededReason ?? null,scope,id,rev]);
      } else await this.sql('UPDATE ' + table + ' SET body=?,content_hash=? WHERE scope=? AND id=? AND rev=?',
        [body,args[4]!,scope,id,rev]);
    } else if (table === 'review_entries') {
      const entry = value as { decisionId: string; conditionKey: string };
      await this.sql('INSERT INTO review_entries(scope,id,rev,body,content_hash,decision_id,condition_key) VALUES(?,?,?,?,?,?,?)', [...args,entry.decisionId,entry.conditionKey]);
    } else await this.sql('INSERT INTO ' + table + '(scope,id,rev,body,content_hash) VALUES(?,?,?,?,?)',args);
  }

  async validateSchema(version: 1 | 2 = schemaVersion): Promise<void> {
    if (Number((await this.sql('PRAGMA user_version'))[0]?.user_version) !== version) throw unavailable();
    const objects = await this.sql("SELECT name,type,sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%'");
    for (const table of this.audit ? ['audit_events'] as const : tables) {
      if (!objects.some(row => row.name === table && row.type === 'table')) throw unavailable();
      const actual = await this.sql('PRAGMA table_info(' + table + ')');
      const expected = [
        ['scope','TEXT',1,1], ['id','TEXT',1,2], ['rev','INTEGER',1,3],
        ['body','TEXT',1,0], ['content_hash','TEXT',1,0],
        ...(table === 'review_entries' ? [['decision_id','TEXT',1,0], ['condition_key','TEXT',1,0]] : []),
        ...(table === 'reviews' ? [['superseded_by','TEXT',0,0], ['superseded_reason','TEXT',0,0]] : []),
      ];
      if (canonical(actual.map(row => [row.name,row.type,Number(row.notnull),Number(row.pk)])) !== canonical(expected)) throw unavailable();
    }
    if (!this.audit) {
      for (const [name, sql] of Object.entries(indexes)) {
        if (!objects.some(row => row.name === name && row.type === 'index' && row.sql === sql)) throw unavailable();
      }
    }
    if (!this.audit && version === 2 && !objects.some(row => row.name === 'processed_checkpoint' && row.type === 'index' && row.sql === outboxIndex)) throw unavailable();
    const expectedCount = this.audit ? 1 : tables.length + Object.keys(indexes).length + (version === 2 ? 1 : 0);
    if (objects.length !== expectedCount) throw unavailable();
  }

  private migrationSnapshots(): string[] {
    // Scan as well as recording a manifest so an interrupted manifest write
    // or a snapshot produced by an older build cannot hide retained data.
    const prefix = basename(this.path) + '.v1-';
    return readdirSync(dirname(this.path))
      .filter(name => name.toLowerCase().startsWith(prefix.toLowerCase()) &&
        /\.backup(?:-wal|-shm|-journal)?$/.test(name))
      .map(name => join(dirname(this.path), name));
  }

  hasMigrationSnapshots(): boolean {
    return this.migrationSnapshots().length > 0;
  }

  async removeMigrationSnapshots(): Promise<void> {
    await releaseNativeHandles();
    for (const path of this.migrationSnapshots()) rmSync(path);
    rmSync(this.path + '.v1-manifest.json', { force: true });
  }

  async retryErasure(): Promise<boolean> {
    try {
      const pending = await this.sql('SELECT * FROM erasure_pending');
      if (!pending.length) return true;
      for (const row of pending) this.decode('erasure_pending', row);
      const [result] = await this.sql('PRAGMA wal_checkpoint(TRUNCATE)');
      if (!result || Number(result.busy) !== 0 || Number(result.log) !== 0 || Number(result.checkpointed) !== 0) return false;
      // Only clear entries observed before the checkpoint. Another process may
      // have committed a new redaction after the checkpoint returned.
      for (const row of pending) {
        await retry(() => this.sql('DELETE FROM erasure_pending WHERE scope=? AND id=? AND rev=? AND content_hash=?',
          [String(row.scope),String(row.id),Number(row.rev),String(row.content_hash)]));
      }
      return !(await this.sql('SELECT 1 FROM erasure_pending LIMIT 1')).length;
    } catch (error) {
      if (busy(error)) return false;
      throw error;
    }
  }

  async digest(version: 1 | 2 = schemaVersion): Promise<string> {
    await this.validateSchema(version);
    const contents: unknown[] = [];
    for (const table of this.audit ? ['audit_events'] as const : tables) {
      const rows = await this.sql('SELECT * FROM ' + table + ' ORDER BY scope,id,rev');
      for (const row of rows) this.decode(table,row);
      contents.push([table, rows.map(row => [row.scope,row.id,row.rev,row.content_hash])]);
    }
    return createHmac('sha256', this.#key).update(canonical(contents)).digest('hex');
  }

  /**
   * Close the connection. libsql releases the database file only when every prepared statement is
   * garbage-collected, and its API has no way to finalize them. On Windows this also collects them
   * if the process already exposes gc. Pass `false` to batch several closes and call
   * `releaseNativeHandles()` once afterwards.
   */
  async close(release = true): Promise<void> {
    await this.queue;
    if (this.closed) return;
    this.closed = true;
    try { this.client.close(); } finally { this.#key.fill(0); }
    if (release) await releaseNativeHandles();
  }
}

/**
 * Finalize the native statement and connection objects of closed libsql clients so the operating system
 * releases their files. Finalizers run after a collection, so collect, let them run, and collect again.
 */
export async function releaseNativeHandles(): Promise<void> {
  // Only Windows refuses to delete a file that a leaked handle still holds open.
  if (process.platform !== 'win32') return;
  const collect = globalThis.gc;
  if (typeof collect !== 'function') return;
  for (let pass = 0; pass < 3; pass++) {
    collect();
    await new Promise<void>(resolve => setImmediate(resolve));
  }
}

