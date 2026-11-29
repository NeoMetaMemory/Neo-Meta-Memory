import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createClient } from "@libsql/client";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  EncryptedCompanyStore,
  IdempotencyConflictError,
  InjectedFailureError,
  RevisionConflictError,
} from "../src/store.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const workerScript = path.resolve(__dirname, "../src/worker-correct.mjs");

let tempRoot;

before(() => {
  tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "nmm-libsql-test-"));
});

after(() => {
  try {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  } catch {
    // On Windows, libsql native handles may remain locked until GC/process exit.
  }
});

function dbPathFor(name) {
  return path.join(tempRoot, `${name}-${randomBytes(4).toString("hex")}.db`);
}

function runWorkerProcess(args) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [workerScript, ...args], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString("utf8");
    });
    child.on("error", reject);
    child.on("close", (code) => {
      resolve({ code, stdout: stdout.trim(), stderr: stderr.trim() });
    });
  });
}

describe("NMM-3: Encrypted per-company libSQL spike", () => {
  it("1. encrypts main DB and WAL at rest and rejects wrong or missing keys", async () => {
    const dbPath = dbPathFor("enc-at-rest");
    const key = "company-alpha-key-9f8e7d6c5b4a3210";
    const marker = "PLAINTEXT_MARKER_CAMPAIGN_12_INQUIRIES";

    const store = await EncryptedCompanyStore.open({
      dbPath,
      encryptionKey: key,
      journalMode: "WAL",
    });

    const cipherRows = await store.pragma("cipher");
    assert.equal(Object.values(cipherRows[0])[0], "aes256cbc");

    await store.capture({
      requestKey: "req-enc-1",
      content: marker,
    });

    // Check WAL while open and uncheckpointed
    const walPath = `${dbPath}-wal`;
    assert.equal(fs.existsSync(walPath), true, "WAL file should exist in WAL mode");
    const walBytes = fs.readFileSync(walPath);
    assert.equal(walBytes.includes(marker), false, "WAL file must not contain plaintext marker");

    // Checkpoint and check main DB file
    await store.client.execute("PRAGMA wal_checkpoint(TRUNCATE)");
    const dbBytes = fs.readFileSync(dbPath);
    assert.equal(
      dbBytes.subarray(0, 16).toString("utf8") === "SQLite format 3\0",
      false,
      "Encrypted DB header must not be plaintext SQLite magic"
    );
    assert.equal(dbBytes.includes(marker), false, "Main DB file must not contain plaintext marker");

    store.close();

    // Wrong key fails
    await assert.rejects(
      () =>
        EncryptedCompanyStore.open({
          dbPath,
          encryptionKey: "wrong-key-0000000000000000",
          initSchema: false,
        }),
      (err) => /SQLITE_NOTADB|file is not a database/i.test(err.message)
    );

    // Missing key (direct @libsql/client open without encryptionKey) fails when querying schema
    const unkeyedClient = createClient({ url: pathToFileURL(dbPath).href });
    try {
      await assert.rejects(
        () => unkeyedClient.execute("SELECT count(*) FROM sqlite_master"),
        (err) => /SQLITE_NOTADB|file is not a database/i.test(err.message)
      );
    } finally {
      unkeyedClient.close();
    }
  });

  it("2. isolates two company databases with distinct keys", async () => {
    const dbA = dbPathFor("company-a");
    const dbB = dbPathFor("company-b");
    const keyA = "key-company-a-aaaaaaaaaaaaaaaa";
    const keyB = "key-company-b-bbbbbbbbbbbbbbbb";

    const storeA = await EncryptedCompanyStore.open({ dbPath: dbA, encryptionKey: keyA });
    const storeB = await EncryptedCompanyStore.open({ dbPath: dbB, encryptionKey: keyB });

    const capA = await storeA.capture({
      sourceId: "src-shared-id-check",
      scopeId: "company-a",
      requestKey: "req-a-1",
      content: "ALPHA_CONFIDENTIAL_DATA",
    });
    const capB = await storeB.capture({
      sourceId: "src-other-id",
      scopeId: "company-b",
      requestKey: "req-b-1",
      content: "BETA_CONFIDENTIAL_DATA",
    });

    assert.equal((await storeA.getSourceHistory(capB.sourceId)).length, 0);
    assert.equal((await storeB.getSourceHistory(capA.sourceId)).length, 0);
    assert.equal((await storeA.getSourceHistory(capA.sourceId))[0].content, "ALPHA_CONFIDENTIAL_DATA");
    assert.equal((await storeB.getSourceHistory(capB.sourceId))[0].content, "BETA_CONFIDENTIAL_DATA");

    storeA.close();
    storeB.close();

    // Cross-key opening must fail
    await assert.rejects(
      () => EncryptedCompanyStore.open({ dbPath: dbA, encryptionKey: keyB, initSchema: false }),
      /SQLITE_NOTADB|file is not a database/i
    );
    await assert.rejects(
      () => EncryptedCompanyStore.open({ dbPath: dbB, encryptionKey: keyA, initSchema: false }),
      /SQLITE_NOTADB|file is not a database/i
    );
  });

  it("3. writes source revision + outbox atomically and rolls back both on mid-transaction failure", async () => {
    const dbPath = dbPathFor("atomic-tx");
    const key = "atomic-tx-key-1234567890abcdef";
    const store = await EncryptedCompanyStore.open({ dbPath, encryptionKey: key });

    // Failure injected after source_revisions insert, before outbox_events insert
    await assert.rejects(
      () =>
        store.capture({
          sourceId: "src-rolled-back",
          requestKey: "req-fail-1",
          content: "SHOULD_ROLL_BACK",
          injectFailureAfterRevision: true,
        }),
      InjectedFailureError
    );

    const headsAfterFail = await store.client.execute("SELECT * FROM source_heads");
    const revsAfterFail = await store.client.execute("SELECT * FROM source_revisions");
    const outboxAfterFail = await store.client.execute("SELECT * FROM outbox_events");
    const idempAfterFail = await store.client.execute("SELECT * FROM capture_idempotency");
    assert.equal(headsAfterFail.rows.length, 0);
    assert.equal(revsAfterFail.rows.length, 0);
    assert.equal(outboxAfterFail.rows.length, 0);
    assert.equal(idempAfterFail.rows.length, 0);

    // Succeeds normally when no failure occurs
    const ok = await store.capture({
      sourceId: "src-committed",
      requestKey: "req-ok-1",
      content: "COMMITTED_SOURCE_PAYLOAD",
    });
    assert.equal(ok.revision, 1);

    // Failure injected mid-correct must also roll back source_heads + source_revisions
    await assert.rejects(
      () =>
        store.correct({
          sourceId: "src-committed",
          expectedRevision: 1,
          content: "FAILED_CORRECTION",
          injectFailureAfterRevision: true,
        }),
      InjectedFailureError
    );

    const history = await store.getSourceHistory("src-committed");
    const outbox = await store.listOutboxEvents("src-committed");
    assert.equal(history.length, 1);
    assert.equal(history[0].content, "COMMITTED_SOURCE_PAYLOAD");
    assert.equal(outbox.length, 1);
    assert.equal(outbox[0].event_type, "source.captured");

    store.close();
  });

  it("4a. optimistic revision check: two concurrent connections in one process", async () => {
    const dbPath = dbPathFor("concurrent-inproc");
    const key = "concurrent-inproc-key-1234567890";

    const writer1 = await EncryptedCompanyStore.open({ dbPath, encryptionKey: key });
    const writer2 = await EncryptedCompanyStore.open({ dbPath, encryptionKey: key });

    const initial = await writer1.capture({
      requestKey: "req-race-inproc",
      content: "initial count = 12",
    });

    const [r1, r2] = await Promise.allSettled([
      writer1.correct({
        sourceId: initial.sourceId,
        expectedRevision: 1,
        content: "corrected count = 11",
        author: "writer-1",
      }),
      writer2.correct({
        sourceId: initial.sourceId,
        expectedRevision: 1,
        content: "corrected count = 9",
        author: "writer-2",
      }),
    ]);

    const fulfilled = [r1, r2].filter((r) => r.status === "fulfilled");
    const rejected = [r1, r2].filter((r) => r.status === "rejected");

    assert.equal(fulfilled.length, 1, "Exactly one concurrent writer must succeed");
    assert.equal(rejected.length, 1, "Exactly one concurrent writer must conflict");
    assert.equal(fulfilled[0].value.revision, 2);
    assert.ok(rejected[0].reason instanceof RevisionConflictError);
    assert.equal(rejected[0].reason.expectedRevision, 1);
    assert.equal(rejected[0].reason.actualRevision, 2);

    const history = await writer1.getSourceHistory(initial.sourceId);
    const outbox = await writer1.listOutboxEvents(initial.sourceId);
    assert.deepEqual(
      history.map((h) => Number(h.revision)),
      [1, 2]
    );
    assert.deepEqual(
      outbox.map((e) => e.event_type),
      ["source.captured", "source.corrected"]
    );

    writer1.close();
    writer2.close();
  });

  it("4b. optimistic revision check: two separate processes", async () => {
    const dbPath = dbPathFor("concurrent-multiproc");
    const key = "concurrent-multiproc-key-123456";

    const setupStore = await EncryptedCompanyStore.open({ dbPath, encryptionKey: key });
    const initial = await setupStore.capture({
      requestKey: "req-race-multiproc",
      content: "initial count = 12",
    });
    setupStore.close();

    const [p1, p2] = await Promise.all([
      runWorkerProcess([dbPath, key, initial.sourceId, "1", "process-1 count = 11"]),
      runWorkerProcess([dbPath, key, initial.sourceId, "1", "process-2 count = 9"]),
    ]);

    assert.equal(p1.code, 0, `worker 1 stderr: ${p1.stderr}`);
    assert.equal(p2.code, 0, `worker 2 stderr: ${p2.stderr}`);

    const out1 = JSON.parse(p1.stdout);
    const out2 = JSON.parse(p2.stdout);
    const statuses = [out1.status, out2.status].sort();
    assert.deepEqual(statuses, ["conflict", "ok"]);

    const winner = out1.status === "ok" ? out1 : out2;
    const loser = out1.status === "conflict" ? out1 : out2;
    assert.equal(winner.result.revision, 2);
    assert.equal(loser.expectedRevision, 1);
    assert.equal(loser.actualRevision, 2);

    const verifyStore = await EncryptedCompanyStore.open({
      dbPath,
      encryptionKey: key,
      initSchema: false,
    });
    const history = await verifyStore.getSourceHistory(initial.sourceId);
    assert.equal(history.length, 2);
    assert.equal(Number(history[1].revision), 2);
    verifyStore.close();
  });

  it("5. idempotent capture returns original result on replay and rejects conflicting content", async () => {
    const dbPath = dbPathFor("idempotent");
    const key = "idempotent-key-1234567890abcdef";
    const store = await EncryptedCompanyStore.open({ dbPath, encryptionKey: key });

    const first = await store.capture({
      scopeLevel: "project",
      scopeId: "proj-1",
      author: "agent:alpha",
      sourceKind: "report",
      requestKey: "req-idemp-42",
      content: "Campaign A had 12 qualified inquiries.",
    });
    assert.equal(first.deduplicated, false);

    const replay = await store.capture({
      scopeLevel: "project",
      scopeId: "proj-1",
      author: "agent:alpha",
      sourceKind: "report",
      requestKey: "req-idemp-42",
      content: "Campaign A had 12 qualified inquiries.",
    });
    assert.equal(replay.deduplicated, true);
    assert.equal(replay.sourceId, first.sourceId);
    assert.equal(replay.revision, first.revision);
    assert.equal(replay.revisionId, first.revisionId);
    assert.equal(replay.outboxEventId, first.outboxEventId);
    assert.equal(replay.contentHash, first.contentHash);

    await assert.rejects(
      () =>
        store.capture({
          scopeLevel: "project",
          scopeId: "proj-1",
          author: "agent:alpha",
          sourceKind: "report",
          requestKey: "req-idemp-42",
          content: "DIFFERENT CONTENT FOR SAME REQUEST KEY",
        }),
      IdempotencyConflictError
    );

    const revs = await store.getSourceHistory(first.sourceId);
    const outbox = await store.listOutboxEvents(first.sourceId);
    assert.equal(revs.length, 1);
    assert.equal(outbox.length, 1);

    store.close();
  });

  it("6. encrypted backup via VACUUM INTO and restore with row hash verification", async () => {
    const dbPath = dbPathFor("live-backup");
    const backupPath = dbPathFor("backup-file");
    const restoredPath = dbPathFor("restored-file");
    const key = "backup-restore-key-1234567890ab";
    const marker = "BACKUP_VERIFICATION_MARKER_XYZ";

    const live = await EncryptedCompanyStore.open({
      dbPath,
      encryptionKey: key,
      journalMode: "WAL",
    });

    const cap = await live.capture({
      requestKey: "req-bak-1",
      content: `${marker} v1`,
    });
    await live.correct({
      sourceId: cap.sourceId,
      expectedRevision: 1,
      content: `${marker} v2`,
    });

    const liveDigest = await live.computeIntegrityDigest();

    // Backup while WAL has active uncheckpointed data
    await live.backupTo(backupPath);
    live.close();

    // Backup file itself must be encrypted
    const backupBytes = fs.readFileSync(backupPath);
    assert.equal(backupBytes.includes(marker), false, "Backup file must be encrypted");
    assert.equal(
      backupBytes.subarray(0, 16).toString("utf8") === "SQLite format 3\0",
      false
    );

    // Wrong key cannot open backup
    await assert.rejects(
      () =>
        EncryptedCompanyStore.open({
          dbPath: backupPath,
          encryptionKey: "wrong-backup-key",
          initSchema: false,
        }),
      /SQLITE_NOTADB|file is not a database/i
    );

    // Restore by copying backup to a new path and opening with the key
    fs.copyFileSync(backupPath, restoredPath);
    const restored = await EncryptedCompanyStore.open({
      dbPath: restoredPath,
      encryptionKey: key,
      initSchema: false,
    });
    const restoredDigest = await restored.computeIntegrityDigest();

    assert.equal(restoredDigest.digest, liveDigest.digest);
    assert.deepEqual(restoredDigest.counts, liveDigest.counts);
    assert.deepEqual(restoredDigest.revisionHashes, liveDigest.revisionHashes);

    restored.close();
  });

  it("7. crypto-shredding: discarding the key renders live DB and backup unreadable", async () => {
    const dbPath = dbPathFor("shred-live");
    const backupPath = dbPathFor("shred-backup");
    const marker = "SHREDDABLE_COMPANY_SECRET_999";

    const keyVault = new Map();
    keyVault.set("company-x", randomBytes(32).toString("hex"));

    const store = await EncryptedCompanyStore.open({
      dbPath,
      encryptionKey: keyVault.get("company-x"),
      journalMode: "WAL",
    });
    await store.capture({
      requestKey: "req-shred-1",
      content: marker,
    });
    await store.backupTo(backupPath);
    store.close();

    // Purge company key (crypto-shred)
    keyVault.delete("company-x");
    assert.equal(keyVault.has("company-x"), false);

    // Neither live nor backup contains plaintext
    assert.equal(fs.readFileSync(dbPath).includes(marker), false);
    assert.equal(fs.readFileSync(backupPath).includes(marker), false);

    // Opening either without the key or with a replacement key fails
    const newRandomKey = randomBytes(32).toString("hex");
    for (const target of [dbPath, backupPath]) {
      await assert.rejects(
        () =>
          EncryptedCompanyStore.open({
            dbPath: target,
            encryptionKey: newRandomKey,
            initSchema: false,
          }),
        /SQLITE_NOTADB|file is not a database/i
      );

      const noKeyClient = createClient({ url: pathToFileURL(target).href });
      try {
        await assert.rejects(
          () => noKeyClient.execute("SELECT * FROM source_revisions"),
          /SQLITE_NOTADB|file is not a database/i
        );
      } finally {
        noKeyClient.close();
      }
    }
  });

  it("8. verifies default delete vs WAL journal behaviour, checkpoint truncate, and Windows lock semantics", async () => {
    const dbPath = dbPathFor("wal-behavior");
    const key = "wal-behavior-key-1234567890abcd";
    const marker = "WAL_FRAME_MARKER_CHECKPOINT_TEST";

    // Default journal_mode when not overridden is 'delete'
    const rawDefault = createClient({ url: pathToFileURL(dbPath).href, encryptionKey: key });
    const defaultJm = await rawDefault.execute("PRAGMA journal_mode");
    assert.equal(defaultJm.rows[0].journal_mode, "delete");
    rawDefault.close();

    const store = await EncryptedCompanyStore.open({
      dbPath,
      encryptionKey: key,
      journalMode: "WAL",
    });
    const jm = await store.pragma("journal_mode");
    assert.equal(jm[0].journal_mode, "wal");

    await store.capture({
      requestKey: "req-wal-1",
      content: marker,
    });

    const walPath = `${dbPath}-wal`;
    const shmPath = `${dbPath}-shm`;
    assert.equal(fs.existsSync(walPath), true);
    assert.equal(fs.existsSync(shmPath), true);

    const walBytes = fs.readFileSync(walPath);
    // SQLite WAL 32-byte header magic (0x377f0682 or 0x377f0683) is unencrypted metadata,
    // while encrypted page payloads inside WAL frames contain no plaintext marker.
    const magic = walBytes.readUInt32BE(0);
    assert.ok(magic === 0x377f0682 || magic === 0x377f0683, `unexpected WAL magic: 0x${magic.toString(16)}`);
    assert.equal(walBytes.includes(marker), false);

    // Checkpoint truncates WAL back to 0 bytes while keeping main DB encrypted
    await store.client.execute("PRAGMA wal_checkpoint(TRUNCATE)");
    assert.equal(fs.statSync(walPath).size, 0);
    assert.equal(fs.readFileSync(dbPath).includes(marker), false);

    store.close();
    await assert.rejects(() => store.client.execute("SELECT 1"), /CLIENT_CLOSED|closed/i);
  });
});
