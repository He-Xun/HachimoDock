/**
 * [Input] Avatar generation journal persistence contract (session.js) and a
 * minimal in-memory IndexedDB double.
 * [Output] Regression coverage for archive media stripping, quota recovery
 * on save, accurate failure reporting, and the preserved no-rebill semantics.
 * [Pos] test node in pc/src/lib/avatar-pipeline
 */
import test from "node:test";
import assert from "node:assert/strict";

// A tiny IndexedDB stand-in: one database, one "jobs" key/value store, FIFO
// request processing, and a storage quota that aborts writes past a budget.
function installFakeIndexedDB({ quotaBytes = Infinity } = {}) {
  const records = new Map();
  const sizeOf = (value) => {
    if (!value || typeof value !== "object") return 8;
    if (value instanceof ArrayBuffer) return value.byteLength;
    if (ArrayBuffer.isView(value)) return value.byteLength;
    let total = 8;
    for (const [k, v] of Object.entries(value)) total += k.length + sizeOf(v);
    return total;
  };
  const usage = () => [...records.values()].reduce((n, v) => n + sizeOf(v), 0);

  const makeTx = () => {
    const queue = [];
    let processing = false;
    let aborted = false;
    const tx = {
      error: null, oncomplete: null, onabort: null,
      objectStore: () => ({
        put(value, key) {
          queue.push(() => {
            const size = sizeOf(value);
            if (usage() - sizeOf(records.get(key)) + size > quotaBytes) {
              aborted = true;
              tx.error = Object.assign(new Error("quota exceeded"), { name: "QuotaExceededError" });
              return;
            }
            records.set(key, structuredClone(value));
          });
          schedule();
        },
        get(key) {
          const request = { result: undefined, onsuccess: null };
          queue.push(() => {
            request.result = records.has(key) ? structuredClone(records.get(key)) : undefined;
            if (request.onsuccess) request.onsuccess();
          });
          schedule();
          return request;
        },
        openCursor() {
          const request = { onsuccess: null };
          const keys = () => [...records.keys()];
          let index = 0;
          const step = () => {
            queue.push(() => {
              if (index >= keys().length) {
                request.result = null;
                if (request.onsuccess) request.onsuccess(null);
                return;
              }
              const key = keys()[index++];
              const cursor = { key, value: structuredClone(records.get(key)), continue: () => schedule(step) };
              request.result = cursor;
              if (request.onsuccess) request.onsuccess(cursor);
            });
            schedule();
          };
          step();
          return request;
        },
        delete(key) {
          queue.push(() => records.delete(key));
          schedule();
        },
      }),
    };
    const schedule = (task) => {
      if (task) queue.push(task);
      if (processing) return;
      processing = true;
      queueMicrotask(function drain() {
        while (queue.length && !aborted) queue.shift()();
        if (aborted) {
          aborted = false;
          queue.length = 0;
          processing = false;
          if (tx.onabort) tx.onabort();
          return;
        }
        processing = false;
        if (tx.oncomplete) tx.oncomplete();
      });
    };
    return tx;
  };

  globalThis.indexedDB = {
    open() {
      const request = { onupgradeneeded: null, onsuccess: null, onerror: null, result: null };
      queueMicrotask(() => {
        request.result = { transaction: () => makeTx(), close() {}, createObjectStore: () => ({}) };
        if (request.onupgradeneeded) request.onupgradeneeded();
        if (request.onsuccess) request.onsuccess();
      });
      return request;
    },
  };
  return { records };
}

const { beginGenerationSession, saveGenerationSession, loadGenerationSession, listGenerationHistory,
  summarizeGenerationSession, assertResumableAction, generationSessionNeedsProtection } =
  await import("./session.js");

function makeSession(id, { finished = false, phase = "failed", actions = 2, bytes = 1024 } = {}) {
  const entries = [];
  const map = {};
  for (let i = 0; i < actions; i++) {
    const family = `f${i}`;
    entries.push({ family });
    map[family] = { intent: true, taskId: "t", videoBytes: new ArrayBuffer(bytes) };
  }
  return { id, finished, phase, createdAt: 1, appearanceId: `appearance-${id}`,
    appearanceName: id, manifest: { entries }, actions: map };
}

test("archiving a finished session drops its video bytes but keeps the evidence", async () => {
  installFakeIndexedDB();
  const done = makeSession("done", { finished: true });
  await beginGenerationSession(done);
  await beginGenerationSession(makeSession("next"));

  const archived = await loadGenerationSession("archive:done");
  assert.ok(archived, "the finished session is still archived for history");
  for (const action of Object.values(archived.actions)) {
    assert.equal(action.videoBytes, undefined);
    assert.equal(action.videoArchived, true);
    assert.equal(action.intent, true, "paid-result evidence stays");
  }
  // Summaries still count archived results as generated.
  assert.equal(summarizeGenerationSession(archived).completed, 2);
  assert.deepEqual(summarizeGenerationSession(archived).families.f0, { status: "done" });
});

test("archiving an unfinished session keeps every byte for resume", async () => {
  installFakeIndexedDB();
  await beginGenerationSession(makeSession("open", { finished: false, phase: "partial" }));
  await beginGenerationSession(makeSession("next"));
  const archived = await loadGenerationSession("archive:open");
  assert.ok(archived.actions.f0.videoBytes, "unfinished videos are the no-rebill evidence");
  assert.equal(archived.actions.f0.videoArchived, undefined);
});

test("a save that hits the quota prunes legacy archives and succeeds on retry", async () => {
  const { records } = installFakeIndexedDB({ quotaBytes: 300_000 });
  // Legacy journal: a finished archive that still carries all its video bytes.
  records.set("archive:legacy", makeSession("legacy", { finished: true, actions: 2, bytes: 120_000 }));
  const current = makeSession("current", { finished: false, actions: 1, bytes: 120_000 });

  await saveGenerationSession(current);
  const stored = await loadGenerationSession("current");
  assert.equal(stored.id, "current");
  const legacy = await loadGenerationSession("archive:legacy");
  assert.equal(legacy.actions.f0.videoBytes, undefined, "recovery strips the heavy archive");
  assert.equal(legacy.actions.f0.videoArchived, true);
});

test("a persistent save failure names the storage cause and keeps the paid-stop warning", async () => {
  installFakeIndexedDB({ quotaBytes: 1_000 });
  await assert.rejects(
    saveGenerationSession(makeSession("big", { actions: 1, bytes: 5_000 })),
    (error) => {
      assert.match(error.message, /存储空间不足/);
      assert.match(error.message, /后续付费请求已停止/);
      assert.doesNotMatch(error.message, /请检查磁盘空间/);
      return true;
    },
  );
});

test("archived videos still count as produced results and protect against rebilling", () => {
  const archivedAction = { intent: true, videoArchived: true };
  assert.doesNotThrow(() => assertResumableAction(archivedAction, "volcengine"));
  assert.equal(generationSessionNeedsProtection({
    finished: false, actions: { f0: archivedAction },
  }), true);
});

test("history lists keep stripped archives without mislabeling them", async () => {
  installFakeIndexedDB();
  await beginGenerationSession(makeSession("old", { finished: true }));
  await beginGenerationSession(makeSession("next", { finished: true }));
  const rows = await listGenerationHistory();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].id, "old");
  assert.equal(rows[0].status, "completed");
  assert.equal(rows[0].completed, 2);
});
