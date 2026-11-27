"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { rowToState, startOpenCodeDbMonitor } = require("../agents/opencode-db-monitor");

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test("session_message rows map to pet states without reading message text", () => {
  const map = (type, data) => rowToState({ type, data: JSON.stringify(data) });
  assert.equal(map("user", { text: "secret" }).content, "正在思考");
  assert.equal(map("assistant", { time: { created: 1 } }).content, "正在回复");
  assert.equal(map("assistant", { error: { type: "aborted" } }).state, "error");
  assert.deepEqual([map("idle", { outcome: "completed" }).state, map("idle", { outcome: "completed" }).content], ["done", "已完成"]);
  assert.equal(map("idle", { outcome: "interrupted" }).content, "已中断");
  for (const value of Object.values(map("user", { text: "secret" }))) {
    assert.ok(!String(value).includes("secret"));
  }
});

test("follows a turn from the database and ignores rows written before start", async (t) => {
  let DatabaseSync;
  try {
    ({ DatabaseSync } = require("node:sqlite"));
  } catch {
    t.skip("node:sqlite is not available in this Node runtime");
    return;
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "opencode-db-monitor-"));
  const filename = path.join(dir, "opencode.db");
  const db = new DatabaseSync(filename);
  db.exec(`CREATE TABLE session_message (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, type TEXT NOT NULL,
    seq INTEGER NOT NULL, time_created INTEGER NOT NULL, time_updated INTEGER NOT NULL, data TEXT NOT NULL)`);
  let seq = 0;
  const insert = (type, data) => {
    seq += 1;
    const now = Date.now();
    db.prepare("INSERT INTO session_message VALUES (?, 'ses_1', ?, ?, ?, ?, ?)")
      .run(`msg_${seq}`, type, seq, now, now, JSON.stringify(data));
  };
  insert("idle", { outcome: "completed", time: { created: 1 } });

  const seen = [];
  const monitor = startOpenCodeDbMonitor({ filename, onState: (payload) => seen.push(payload) });
  try {
    await sleep(1000);
    assert.equal(seen.length, 0, "a turn finished before start is not replayed");
    insert("user", { text: "hello" });
    await sleep(1000);
    insert("assistant", { time: { created: 2 } });
    await sleep(1000);
    insert("idle", { outcome: "completed" });
    await sleep(1000);
  } finally {
    monitor.stop();
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
  assert.deepEqual(seen.map((p) => `${p.state}:${p.display_content}`), [
    "working:正在思考",
    "working:正在回复",
    "done:已完成",
  ]);
  assert.ok(seen.every((p) => p.agent_id === "openchamber" && p.session_id === "ses_1"));
});
