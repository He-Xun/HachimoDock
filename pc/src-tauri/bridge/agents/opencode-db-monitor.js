"use strict";

// Follows OpenChamber (and any OpenCode using the same data directory) without
// a plugin or setting. OpenCode records every step of a turn in the
// `session_message` table of ~/.local/share/opencode/opencode.db: a `user` row
// starts the turn, `assistant` rows stream the reply, and an `idle` row with an
// `outcome` ends it. The database is opened read-only and only the newest row's
// type, timestamps and outcome are read; message text is never read.

const { existsSync, statSync } = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const POLL_INTERVAL_MS = 900;
const RECENT_ROW_MS = 10 * 60 * 1000;
const REPORT_REFRESH_MS = 25 * 1000;

function databasePath(env = process.env) {
  const dataHome = env.XDG_DATA_HOME
    || path.join(env.USERPROFILE || env.HOME || os.homedir(), ".local", "share");
  return path.join(dataHome, "opencode", "opencode.db");
}

function rowToState(row) {
  if (!row) return null;
  let data = {};
  try { data = JSON.parse(row.data || "{}"); } catch {}
  switch (row.type) {
    case "user":
      return { state: "working", event: "opencode_user", content: "正在思考" };
    case "assistant":
      if (data.error) return { state: "error", event: "opencode_error", content: "出错了" };
      return data.time && data.time.completed
        ? { state: "working", event: "opencode_step_done", content: "正在处理" }
        : { state: "working", event: "opencode_assistant", content: "正在回复" };
    case "idle": {
      const outcome = typeof data.outcome === "string" ? data.outcome : "";
      if (outcome === "interrupted") return { state: "done", event: "opencode_interrupted", content: "已中断" };
      if (/error|fail/i.test(outcome)) return { state: "error", event: "opencode_error", content: "出错了" };
      return { state: "done", event: "opencode_turn_done", content: "已完成" };
    }
    default:
      // compaction, synthetic, system and switch rows are part of a running turn.
      return { state: "working", event: `opencode_${row.type}`, content: "正在处理" };
  }
}

function startOpenCodeDbMonitor({
  onState,
  filename = databasePath(),
  agentId = "openchamber",
  title = "OpenChamber",
  now = () => Date.now(),
  onUnavailable = () => {},
}) {
  const { DatabaseSync } = require("node:sqlite");
  let db = null;
  let identity = "";
  let lastRowKey = "";
  let last = null;
  let warned = false;

  function emit(sessionId, next, t) {
    last = { sessionId, ...next, sentAt: t };
    onState({
      agent_id: agentId,
      state: next.state,
      event: next.event,
      session_id: sessionId,
      session_title: title,
      session_title_explicit: false,
      display_title: title,
      display_content: next.content,
      headless: true,
    });
  }

  function poll() {
    const t = now();
    try {
      if (!existsSync(filename)) {
        db?.close();
        db = null;
        return;
      }
      const file = statSync(filename);
      const currentIdentity = `${file.dev}:${file.ino}`;
      if (db && identity !== currentIdentity) {
        db.close();
        db = null;
      }
      if (!db) {
        db = new DatabaseSync(filename, { readOnly: true, timeout: 500 });
        db.exec("PRAGMA busy_timeout=500");
        identity = currentIdentity;
      }
      const row = db.prepare(
        "SELECT id, session_id, type, time_updated, data FROM session_message ORDER BY time_updated DESC LIMIT 1",
      ).get();
      warned = false;
      const rowKey = row ? `${row.id}:${row.time_updated}` : "";
      if (!lastRowKey) {
        // First read: remember where the table is, never replay an old turn.
        lastRowKey = rowKey || "empty";
        return;
      }
      if (row && rowKey !== lastRowKey && t - row.time_updated <= RECENT_ROW_MS) {
        lastRowKey = rowKey;
        const next = rowToState(row);
        const same = last && last.sessionId === row.session_id
          && last.state === next.state && last.content === next.content;
        if (!same) emit(row.session_id, next, t);
      }
      if (last && last.state === "working" && t - last.sentAt >= REPORT_REFRESH_MS) {
        emit(last.sessionId, { state: "working", event: "opencode_heartbeat", content: last.content }, t);
      }
    } catch {
      // Locked, mid-migration or an older schema without session_message.
      if (!warned) onUnavailable();
      warned = true;
      db?.close();
      db = null;
    }
  }

  poll();
  const timer = setInterval(poll, POLL_INTERVAL_MS);
  timer.unref?.();
  return { stop() { clearInterval(timer); db?.close(); db = null; } };
}

module.exports = { databasePath, rowToState, startOpenCodeDbMonitor };
