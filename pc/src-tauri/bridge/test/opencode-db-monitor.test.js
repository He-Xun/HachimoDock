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

// Regression fixture for the over-firing "done" cue: a faked OpenChamber event
// stream with a multi-step round and background subagent work must ring the
// completion exactly once, at the round's own end — never for intermediate
// steps, subagent completions or duplicate delivery of the completion signal.
test("a multi-step round with background subagent work rings done exactly once at the round end", async (t) => {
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
  db.exec(`CREATE TABLE session_v2 (id TEXT PRIMARY KEY, parent_id TEXT)`);
  db.exec(`CREATE TABLE session_part (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, type TEXT NOT NULL, data TEXT NOT NULL)`);
  db.prepare("INSERT INTO session_v2 VALUES ('ses_root', NULL)").run();
  db.prepare("INSERT INTO session_v2 VALUES ('ses_child', 'ses_root')").run();
  let seq = 0;
  const insert = (sessionId, type, data) => {
    seq += 1;
    const ts = Date.now();
    db.prepare("INSERT INTO session_message VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run(`msg_${seq}`, sessionId, type, seq, ts, ts, JSON.stringify(data));
  };

  const seen = [];
  const monitor = startOpenCodeDbMonitor({ filename, onState: (payload) => seen.push(payload) });
  const terminals = () => seen.filter((p) => p.state === "done" || p.state === "error");
  try {
    await sleep(1000);
    // Multi-step round: tool steps, a background subagent round-trip and a
    // background result before the answer settles.
    insert("ses_root", "user", { text: "start" });
    await sleep(1000);
    insert("ses_root", "assistant", { time: { created: 1, completed: 1 }, finish: "tool-calls" });
    await sleep(1000);
    insert("ses_child", "user", { text: "subtask" });
    await sleep(1000);
    insert("ses_child", "assistant", { time: { created: 2, completed: 2 }, finish: "tool-calls" });
    await sleep(1000);
    // The subagent's own turn end: a background sub-session completion must
    // never complete the user's request.
    insert("ses_child", "idle", { outcome: "succeeded" });
    await sleep(1000);
    insert("ses_root", "synthetic", { metadata: { source: "subagent", state: "completed", childID: "ses_child" } });
    await sleep(1000);
    insert("ses_root", "assistant", { time: { created: 3, completed: 3 }, finish: "tool-calls" });
    await sleep(1000);
    assert.equal(terminals().length, 0, "no completion cue before the round ends");
    insert("ses_root", "idle", { outcome: "succeeded" });
    await sleep(1000);
    assert.equal(terminals().length, 1, "exactly one completion cue at the round end");
    assert.equal(terminals()[0].state, "done");
    assert.equal(terminals()[0].display_content, "已完成");
    // Duplicate completion signals (a repeated idle row, re-read snapshots)
    // collapse into the one cue.
    insert("ses_root", "idle", { outcome: "succeeded" });
    await sleep(1000);
    await sleep(1000);
  } finally {
    monitor.stop();
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
  assert.equal(terminals().length, 1, "duplicate completion deliveries are deduped");
  assert.ok(seen.every((p) => p.agent_id === "openchamber" && p.session_id === "ses_root"));
  assert.ok(seen.some((p) => p.display_content === "正在执行子任务"), "subagent steps show as in-progress text");
});

test("a new user request re-arms the round and gets its own completion", async (t) => {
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
    const ts = Date.now();
    db.prepare("INSERT INTO session_message VALUES (?, 'ses_1', ?, ?, ?, ?, ?)")
      .run(`msg_${seq}`, type, seq, ts, ts, JSON.stringify(data));
  };
  insert("user", { text: "one" });

  const seen = [];
  const monitor = startOpenCodeDbMonitor({ filename, onState: (payload) => seen.push(payload) });
  const terminals = () => seen.filter((p) => p.state === "done" || p.state === "error");
  try {
    await sleep(1000);
    insert("idle", { outcome: "succeeded" });
    await sleep(1000);
    assert.equal(terminals().length, 1);
    insert("user", { text: "two" });
    await sleep(1000);
    insert("assistant", { time: { created: 1, completed: 1 } });
    await sleep(1000);
    insert("idle", { outcome: "succeeded" });
    await sleep(1000);
  } finally {
    monitor.stop();
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
  assert.equal(terminals().length, 2, "each user round gets exactly one completion cue");
  assert.ok(seen.some((p) => p.event === "opencode_user"));
});

test("an open question tool part parks the pet at 等你回复 until answered", async (t) => {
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
  db.exec(`CREATE TABLE session_part (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, type TEXT NOT NULL, data TEXT NOT NULL)`);
  let seq = 0;
  const insert = (type, data) => {
    seq += 1;
    const ts = Date.now();
    db.prepare("INSERT INTO session_message VALUES (?, 'ses_1', ?, ?, ?, ?, ?)")
      .run(`msg_${seq}`, type, seq, ts, ts, JSON.stringify(data));
  };
  insert("user", { text: "pick one" });

  const seen = [];
  const monitor = startOpenCodeDbMonitor({ filename, onState: (payload) => seen.push(payload) });
  try {
    await sleep(1000);
    insert("assistant", { time: { created: 1, completed: 1 }, finish: "tool-calls" });
    await sleep(1000);
    db.prepare("INSERT INTO session_part VALUES ('part_1', 'ses_1', 'tool', ?)")
      .run(JSON.stringify({ name: "question", state: { status: "running" } }));
    await sleep(1000);
    const waiting = seen.filter((p) => p.state === "waiting_user");
    assert.equal(waiting.length, 1, "the open question is one ask-wait state");
    assert.equal(waiting[0].display_content, "等你回复");
    // The answer arrives: the question closes and the round completes.
    db.prepare("UPDATE session_part SET data = ? WHERE id = 'part_1'")
      .run(JSON.stringify({ name: "question", state: { status: "completed" } }));
    insert("user", { text: "the second option" });
    await sleep(1000);
    insert("idle", { outcome: "succeeded" });
    await sleep(1000);
  } finally {
    monitor.stop();
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
  const terminals = seen.filter((p) => p.state === "done" || p.state === "error");
  assert.equal(terminals.length, 1, "the answered round completes exactly once");
  assert.equal(terminals[0].display_content, "已完成");
});
