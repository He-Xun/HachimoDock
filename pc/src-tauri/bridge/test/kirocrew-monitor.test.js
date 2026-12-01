"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { rowToState, startKiroCrewMonitor } = require("../agents/kirocrew-monitor");

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const row = (value) => `${JSON.stringify(value)}\n`;

test("rows map to thinking, tool, replying and done", () => {
  assert.equal(rowToState({ role: "user", content: "hi" }).content, "正在思考");
  assert.equal(rowToState({ role: "tool", content: "🔧 Fetch URL" }).content, "正在执行 Fetch URL");
  assert.equal(rowToState({ role: "assistant", content: "partial" }).state, "working");
  const done = rowToState({ role: "assistant", content: "reply", meta: { turn_stats: { elapsed_ms: 1 } } });
  assert.deepEqual([done.state, done.content], ["done", "已完成"]);
  assert.equal(rowToState({ role: "system" }), null);
});

test("a turn that asks the user waits for the reply", () => {
  const options = rowToState({
    role: "assistant",
    content: "哪个都行\n\n[OPTIONS: 两个都验证通过了 | Kiro Crew 有问题]",
    meta: { turn_stats: {} },
  });
  assert.deepEqual([options.state, options.content], ["waiting_user", "等你回复"]);
  const question = rowToState({ role: "assistant", content: "要我继续吗？", meta: { turn_stats: {} } });
  assert.deepEqual([question.state, question.content], ["waiting_user", "等你回复"]);
  const plain = rowToState({ role: "assistant", content: "弄好了。", meta: { turn_stats: {} } });
  assert.deepEqual([plain.state, plain.content], ["done", "已完成"]);
  // Asking only counts at a turn's end: mid-turn rows are still being written.
  assert.equal(rowToState({ role: "assistant", content: "[OPTIONS: A | B]" }).state, "working");
});

test("follows a turn, including a full-file rewrite at its end, and never replays old turns", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kirocrew-monitor-"));
  const file = path.join(dir, "dashboard_chat-1.jsonl");
  fs.writeFileSync(file, row({ role: "assistant", content: "old", meta: { turn_stats: {} } }));
  const seen = [];
  const monitor = startKiroCrewMonitor({ dir, onState: (payload) => seen.push(payload) });
  try {
    await sleep(1000);
    assert.equal(seen.length, 0, "a turn finished before start is not replayed");

    fs.appendFileSync(file, row({ role: "user", content: "hi" }));
    await sleep(1000);
    fs.appendFileSync(file, row({ role: "tool", content: "🔧 git status" }));
    await sleep(1000);
    const rewritten = fs.readFileSync(file, "utf8")
      + row({ role: "assistant", content: "reply", meta: { turn_stats: { elapsed_ms: 1 } } });
    fs.writeFileSync(`${file}.tmp`, rewritten);
    fs.renameSync(`${file}.tmp`, file);
    await sleep(1000);
  } finally {
    monitor.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
  assert.deepEqual(seen.map((p) => `${p.state}:${p.display_content}`), [
    "working:正在思考",
    "working:正在执行 git status",
    "done:已完成",
  ]);
  assert.ok(seen.every((p) => p.agent_id === "kiro-cli" && p.session_id === "dashboard_chat-1"));
  assert.ok(seen.every((p) => p.display_title === "Kiro Crew"));
});

test("a round completes exactly once even across a full-file rewrite, and a new turn re-arms", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kirocrew-monitor-"));
  const file = path.join(dir, "latch_chat-1.jsonl");
  fs.writeFileSync(file, row({ role: "user", content: "hi" }));
  const seen = [];
  const monitor = startKiroCrewMonitor({ dir, onState: (payload) => seen.push(payload) });
  try {
    await sleep(1000);
    fs.appendFileSync(file, row({ role: "tool", content: "🔧 git status" }));
    await sleep(1000);
    fs.appendFileSync(file, row({ role: "assistant", content: "reply", meta: { turn_stats: { elapsed_ms: 1 } } }));
    await sleep(1000);
    // A full-file rewrite re-serving the same rows is a duplicate delivery of
    // the completion signal, not a new completion.
    const same = fs.readFileSync(file, "utf8");
    fs.writeFileSync(`${file}.tmp`, same);
    fs.renameSync(`${file}.tmp`, file);
    await sleep(1000);
    await sleep(1000);
    // The next user turn re-arms the round and gets its own completion.
    fs.appendFileSync(file, row({ role: "user", content: "again" }));
    await sleep(1000);
    fs.appendFileSync(file, row({ role: "assistant", content: "second", meta: { turn_stats: { elapsed_ms: 1 } } }));
    await sleep(1000);
  } finally {
    monitor.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
  const terminals = seen.filter((p) => p.state === "done");
  assert.equal(terminals.length, 2, "exactly one completion cue per user turn");
  assert.deepEqual(seen.map((p) => `${p.state}:${p.display_content}`), [
    "working:正在思考",
    "working:正在执行 git status",
    "done:已完成",
    "working:正在思考",
    "done:已完成",
  ]);
});
