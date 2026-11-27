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
