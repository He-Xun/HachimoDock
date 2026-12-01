"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { rowToState, startKiroCliMonitor } = require("../agents/kirocli-monitor");

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const row = (value) => `${JSON.stringify(value)}\n`;

test("rows map to thinking, tool and done", () => {
  assert.equal(rowToState({ kind: "Prompt", data: { content: [{ kind: "text", data: "hi" }] } }).content, "正在思考");
  const tool = rowToState({
    kind: "AssistantMessage",
    data: { content: [{ kind: "toolUse", data: { name: "shell", input: {} } }] },
  });
  assert.deepEqual([tool.state, tool.content], ["working", "正在执行 shell"]);
  assert.equal(rowToState({ kind: "ToolResults", data: { content: [{ kind: "toolResult", data: {} }] } }).content, "正在思考");
  const done = rowToState({ kind: "AssistantMessage", data: { content: [{ kind: "text", data: "all set" }] } });
  assert.deepEqual([done.state, done.content], ["done", "已完成"]);
  assert.equal(rowToState({ version: "v1", kind: "SessionNote", data: {} }), null);
});

test("follows a turn and never replays old turns", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kirocli-monitor-"));
  const file = path.join(dir, "aaaa-bbbb.jsonl");
  fs.writeFileSync(file, row({
    kind: "AssistantMessage",
    data: { content: [{ kind: "text", data: "old reply" }] },
  }));
  const seen = [];
  const monitor = startKiroCliMonitor({ dir, onState: (payload) => seen.push(payload) });
  try {
    await sleep(1000);
    assert.equal(seen.length, 0, "a turn finished before start is not replayed");

    fs.appendFileSync(file, row({ kind: "Prompt", data: { content: [{ kind: "text", data: "hi" }] } }));
    await sleep(1000);
    fs.appendFileSync(file, row({
      kind: "AssistantMessage",
      data: { content: [{ kind: "toolUse", data: { name: "list_directory", input: {} } }] },
    }));
    await sleep(1000);
    fs.appendFileSync(file, row({ kind: "ToolResults", data: { content: [{ kind: "toolResult", data: {} }] } }));
    await sleep(1000);
    fs.appendFileSync(file, row({
      kind: "AssistantMessage",
      data: { content: [{ kind: "text", data: "done here" }] },
    }));
    await sleep(1000);
  } finally {
    monitor.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
  assert.deepEqual(seen.map((p) => `${p.state}:${p.display_content}`), [
    "working:正在思考",
    "working:正在执行 list_directory",
    "working:正在思考",
    "done:已完成",
  ]);
  assert.ok(seen.every((p) => p.agent_id === "kiro-cli" && p.session_id === "aaaa-bbbb"));
  assert.ok(seen.every((p) => p.display_title === "Kiro CLI"));
});

test("a Prompt turn completes exactly once even across a rewrite, and the next Prompt re-arms", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kirocli-monitor-"));
  const file = path.join(dir, "cccc-dddd.jsonl");
  fs.writeFileSync(file, row({ kind: "Prompt", data: { content: [{ kind: "text", data: "hi" }] } }));
  const seen = [];
  const monitor = startKiroCliMonitor({ dir, onState: (payload) => seen.push(payload) });
  try {
    await sleep(1000);
    fs.appendFileSync(file, row({
      kind: "AssistantMessage",
      data: { content: [{ kind: "toolUse", data: { name: "shell", input: {} } }] },
    }));
    await sleep(1000);
    fs.appendFileSync(file, row({
      kind: "AssistantMessage",
      data: { content: [{ kind: "text", data: "done here" }] },
    }));
    await sleep(1000);
    // A rewrite re-serving the same rows is a duplicate delivery of the
    // completion signal, not a new completion.
    const same = fs.readFileSync(file, "utf8");
    fs.writeFileSync(`${file}.tmp`, same);
    fs.renameSync(`${file}.tmp`, file);
    await sleep(1000);
    await sleep(1000);
    // The next Prompt re-arms the round and gets its own completion.
    fs.appendFileSync(file, row({ kind: "Prompt", data: { content: [{ kind: "text", data: "again" }] } }));
    await sleep(1000);
    fs.appendFileSync(file, row({
      kind: "AssistantMessage",
      data: { content: [{ kind: "text", data: "second" }] },
    }));
    await sleep(1000);
  } finally {
    monitor.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
  const terminals = seen.filter((p) => p.state === "done");
  assert.equal(terminals.length, 2, "exactly one completion cue per Prompt turn");
  assert.deepEqual(seen.map((p) => `${p.state}:${p.display_content}`), [
    "working:正在思考",
    "working:正在执行 shell",
    "done:已完成",
    "working:正在思考",
    "done:已完成",
  ]);
});
