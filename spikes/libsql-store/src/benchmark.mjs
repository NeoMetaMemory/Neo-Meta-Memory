import { createClient } from "@libsql/client";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

function percentile(sorted, p) {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return sorted[idx];
}

async function benchMode({ label, journalMode, synchronous, iterations = 1000 }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nmm-libsql-bench-"));
  const dbPath = path.join(dir, "bench.db");
  const backupPath = path.join(dir, "bench-backup.db");
  const key = "bench-company-key-0123456789abcdef";

  const client = createClient({
    url: pathToFileURL(dbPath).href,
    encryptionKey: key,
  });

  await client.execute(`PRAGMA journal_mode = ${journalMode}`);
  await client.execute(`PRAGMA synchronous = ${synchronous}`);
  await client.execute(
    `CREATE TABLE bench_rows (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      payload TEXT NOT NULL,
      created_at TEXT NOT NULL
    )`
  );

  const emptySize = fs.statSync(dbPath).size;
  const latenciesMs = [];
  const tStartAll = performance.now();

  for (let i = 0; i < iterations; i++) {
    const t0 = performance.now();
    await client.batch(
      [
        {
          sql: `INSERT INTO bench_rows (payload, created_at) VALUES (?, ?)`,
          args: [`row-payload-${i}-0123456789abcdef`, new Date().toISOString()],
        },
      ],
      "write"
    );
    latenciesMs.push(performance.now() - t0);
  }

  const totalMs = performance.now() - tStartAll;
  const sorted = [...latenciesMs].sort((a, b) => a - b);

  const dbSizeBeforeCheckpoint = fs.statSync(dbPath).size;
  const walSizeBeforeCheckpoint = fs.existsSync(dbPath + "-wal")
    ? fs.statSync(dbPath + "-wal").size
    : 0;

  if (journalMode === "WAL") {
    await client.execute("PRAGMA wal_checkpoint(TRUNCATE)");
  }

  const dbSizeAfterCheckpoint = fs.statSync(dbPath).size;
  const walSizeAfterCheckpoint = fs.existsSync(dbPath + "-wal")
    ? fs.statSync(dbPath + "-wal").size
    : 0;

  await client.execute({ sql: "VACUUM INTO ?", args: [backupPath] });
  const backupSize = fs.statSync(backupPath).size;

  client.close();

  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    // On Windows, native handles may remain until GC/process exit.
  }

  return {
    label,
    journalMode,
    synchronous,
    iterations,
    totalMs: Number(totalMs.toFixed(2)),
    p50Ms: Number(percentile(sorted, 50).toFixed(3)),
    p95Ms: Number(percentile(sorted, 95).toFixed(3)),
    p99Ms: Number(percentile(sorted, 99).toFixed(3)),
    maxMs: Number(sorted[sorted.length - 1].toFixed(3)),
    emptySizeBytes: emptySize,
    dbSizeBeforeCheckpointBytes: dbSizeBeforeCheckpoint,
    walSizeBeforeCheckpointBytes: walSizeBeforeCheckpoint,
    dbSizeAfterCheckpointBytes: dbSizeAfterCheckpoint,
    walSizeAfterCheckpointBytes: walSizeAfterCheckpoint,
    backupSizeBytes: backupSize,
  };
}

const results = [];
results.push(await benchMode({ label: "WAL + NORMAL (batch write)", journalMode: "WAL", synchronous: "NORMAL" }));
results.push(await benchMode({ label: "WAL + FULL (batch write)", journalMode: "WAL", synchronous: "FULL" }));
results.push(await benchMode({ label: "DELETE + FULL (batch write)", journalMode: "DELETE", synchronous: "FULL" }));

console.log(JSON.stringify({ node: process.version, platform: process.platform, arch: process.arch, results }, null, 2));
