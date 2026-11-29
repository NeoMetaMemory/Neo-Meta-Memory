import { EncryptedCompanyStore, RevisionConflictError } from "./store.mjs";

const [, , dbPath, encryptionKey, sourceId, expectedRevStr, content, delayMsStr] = process.argv;

if (!dbPath || !encryptionKey || !sourceId || !expectedRevStr || !content) {
  console.error("Usage: worker-correct.mjs <dbPath> <key> <sourceId> <expectedRevision> <content> [delayMs]");
  process.exit(2);
}

const expectedRevision = Number(expectedRevStr);
const delayMs = Number(delayMsStr ?? "0");

const store = await EncryptedCompanyStore.open({
  dbPath,
  encryptionKey,
  journalMode: "WAL",
  busyTimeoutMs: 50,
  initSchema: false,
});

try {
  if (delayMs > 0) {
    await new Promise((r) => setTimeout(r, delayMs));
  }
  const result = await store.correct({
    sourceId,
    expectedRevision,
    content,
    author: `process:${process.pid}`,
  });
  process.stdout.write(JSON.stringify({ status: "ok", pid: process.pid, result }) + "\n");
} catch (err) {
  if (err instanceof RevisionConflictError) {
    process.stdout.write(
      JSON.stringify({
        status: "conflict",
        pid: process.pid,
        expectedRevision: err.expectedRevision,
        actualRevision: err.actualRevision,
      }) + "\n"
    );
  } else {
    process.stdout.write(
      JSON.stringify({
        status: "error",
        pid: process.pid,
        name: err?.name,
        code: err?.code,
        message: err?.message,
      }) + "\n"
    );
    process.exitCode = 1;
  }
} finally {
  store.close();
}
