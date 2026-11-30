// Frozen v1 schema and row authentication format. Keep independent of v2.
import { createClient } from '@libsql/client';
import { createHmac } from 'node:crypto';
import { pathToFileURL } from 'node:url';

const tables = ['source_heads', 'source_revisions', 'claims', 'decisions', 'conditions',
  'reviews', 'review_entries', 'work_log', 'outbox_events', 'consumer_checkpoints',
  'capture_idempotency', 'revision_order', 'erasure_pending', 'redaction_lineage'];
const indexes = [
  "CREATE UNIQUE INDEX one_open_review ON reviews(scope,json_extract(body,'$.decisionId'),json_extract(body,'$.conditionKey')) WHERE json_extract(body,'$.review.state') IN ('open','acknowledged')",
  "CREATE INDEX claim_lookup ON claims(scope,json_extract(body,'$.metric'),json_extract(body,'$.subject'),json_extract(body,'$.validPeriod.start'),json_extract(body,'$.validPeriod.end'))",
  "CREATE UNIQUE INDEX unique_review_trigger ON review_entries(scope,decision_id,condition_key,json_extract(body,'$.entry.triggeringRevision.id'),rev)",
];

function canonical(value) {
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  if (value !== null && typeof value === 'object') {
    return '{' + Object.keys(value).filter(key => value[key] !== undefined).sort()
      .map(key => JSON.stringify(key) + ':' + canonical(value[key])).join(',') + '}';
  }
  return JSON.stringify(value);
}

export async function openV1(path, key, { audit = false, initialize = true } = {}) {
  const client = createClient({ url: pathToFileURL(path).href, encryptionKey: key.toString('hex') });
  const names = audit ? ['audit_events'] : tables;
  const sql = async (statement, args = []) => (await client.execute({ sql: statement, args })).rows;
  const mac = (table, scope, id, rev, body) => createHmac('sha256', key)
    .update(canonical([table, scope, id, rev, body])).digest('hex');
  try {
    if (initialize) {
      await sql('PRAGMA journal_mode = WAL');
      await sql('PRAGMA synchronous = FULL');
      await sql('BEGIN IMMEDIATE');
      for (const table of names) {
        const extra = table === 'review_entries' ? ', decision_id TEXT NOT NULL, condition_key TEXT NOT NULL'
          : table === 'reviews' ? ', superseded_by TEXT, superseded_reason TEXT' : '';
        await sql('CREATE TABLE ' + table + ' (scope TEXT NOT NULL, id TEXT NOT NULL, rev INTEGER NOT NULL, body TEXT NOT NULL, content_hash TEXT NOT NULL' + extra + ', PRIMARY KEY(scope,id,rev))');
      }
      if (!audit) for (const index of indexes) await sql(index);
      await sql('PRAGMA user_version = 1');
      await sql('COMMIT');
    }
    if (Number((await sql('PRAGMA user_version'))[0].user_version) !== 1) throw new Error('Expected v1');
    return {
      sql,
      async put(table, scope, id, rev, value) {
        const body = JSON.stringify(value);
        await sql('INSERT INTO ' + table + '(scope,id,rev,body,content_hash) VALUES(?,?,?,?,?)',
          [scope, id, rev, body, mac(table, scope, id, rev, body)]);
      },
      async get(table, scope, id, rev) {
        const [row] = await sql('SELECT * FROM ' + table + ' WHERE scope=? AND id=? AND rev=?', [scope, id, rev]);
        if (!row) return undefined;
        if (mac(table, scope, id, rev, row.body) !== row.content_hash) throw new Error('Invalid v1 row');
        return JSON.parse(row.body);
      },
      async digest() {
        const contents = [];
        for (const table of names) {
          const rows = await sql('SELECT * FROM ' + table + ' ORDER BY scope,id,rev');
          for (const row of rows) {
            if (mac(table, row.scope, row.id, Number(row.rev), row.body) !== row.content_hash) throw new Error('Invalid v1 row');
          }
          contents.push([table, rows.map(row => [row.scope, row.id, row.rev, row.content_hash])]);
        }
        return createHmac('sha256', key).update(canonical(contents)).digest('hex');
      },
      close() { client.close(); },
    };
  } catch (error) {
    client.close();
    throw error;
  }
}
