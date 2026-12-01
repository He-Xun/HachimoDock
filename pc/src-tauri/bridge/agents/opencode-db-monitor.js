"use strict";

// Follows OpenChamber (and any OpenCode using the same data directory) without
// a plugin or setting. OpenCode records every step of a turn in the
// `session_message` table of ~/.local/share/opencode/opencode.db: a `user` row
// starts the turn, `assistant` rows stream the reply, and an `idle` row with an
// `outcome` ends a reply segment. The database is opened read-only and only
// row types, timestamps, outcomes and tool names are read; message text is
// never read.
//
// Completion semantics (aligned with the official follow implementations —
// Claude's terminal assistant message, Codex' single task_complete, DSH's
// "a terminal is delivered only after observed activity"): one user request is
// one round and the completion cue fires exactly once, at the round's own
// answer finishing — never for intermediate steps:
//   - Background subagent (child) session rows — every subagent step and
//     completion — are in-progress text on the root conversation, never a
//     completion of the user's request.
//   - Tool steps, assistant segments and background result (`synthetic`) rows
//     keep the in-progress state.
//   - Repeat deliveries of the round's completion signal (several `idle` rows,
//     event + snapshot channels) collapse into the one cue.
//   - A new `user` row re-arms the round.

const { existsSync, statSync } = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const POLL_INTERVAL_MS = 900;
const RECENT_ROW_MS = 10 * 60 * 1000;
const REPORT_REFRESH_MS = 25 * 1000;
const MAX_TRACKED_ROOTS = 16;
const MAX_PARENT_DEPTH = 8;
const SUBTASK_CONTENT = "正在执行子任务";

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

function isTerminal(next) {
  return Boolean(next) && (next.state === "done" || next.state === "error");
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
  let primed = false;
  let warned = false;
  // session_id -> parent session id ("" for root sessions / older schemas).
  const parentIds = new Map();
  // root session id -> per-round state machine.
  const tracks = new Map();

  function parentOf(sessionId) {
    let parent = parentIds.get(sessionId);
    if (parent === undefined) {
      try {
        const row = db.prepare("SELECT parent_id FROM session_v2 WHERE id = ?").get(sessionId);
        parent = row && typeof row.parent_id === "string" && row.parent_id ? row.parent_id : "";
      } catch {
        // Older schema without session_v2: every session is its own root.
        parent = "";
      }
      parentIds.set(sessionId, parent);
    }
    return parent;
  }

  function rootIdOf(sessionId) {
    let id = sessionId;
    for (let depth = 0; depth < MAX_PARENT_DEPTH; depth += 1) {
      const parent = parentOf(id);
      if (!parent) return id;
      id = parent;
    }
    return id;
  }

  function trackFor(rootId) {
    let track = tracks.get(rootId);
    if (!track) {
      if (tracks.size >= MAX_TRACKED_ROOTS) {
        tracks.delete(tracks.keys().next().value);
      }
      track = {
        state: "",
        content: "",
        event: "",
        sentAt: 0,
        roundStart: 0,
        roundDone: true,
      };
      tracks.set(rootId, track);
    }
    return track;
  }

  function emit(rootId, next, t) {
    const track = trackFor(rootId);
    track.state = next.state;
    track.content = next.content;
    track.event = next.event;
    track.sentAt = t;
    onState({
      agent_id: agentId,
      state: next.state,
      event: next.event,
      session_id: rootId,
      session_title: title,
      session_title_explicit: false,
      display_title: title,
      display_content: next.content,
      headless: true,
    });
  }

  // An open `question` tool part means the model asked the user and is
  // waiting for the answer — OpenChamber's ask-user wait, the role the
  // [OPTIONS:] trailer plays for Kiro Crew and PermissionRequest for Claude.
  // One grouped query per poll keeps this to a single scan.
  function waitingSessions() {
    const waiting = new Set();
    try {
      const rows = db.prepare(
        `SELECT session_id FROM session_part
          WHERE type = 'tool'
            AND json_extract(data, '$.name') = 'question'
            AND json_extract(data, '$.state.status') NOT IN ('completed', 'error')`,
      ).all();
      for (const row of rows) waiting.add(row.session_id);
    } catch {
      // Older schema without session_part: no ask-wait detection.
    }
    return waiting;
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
      warned = false;

      // One bounded read: the newest row and the newest `user` row per session.
      const rows = db.prepare(
        "SELECT id, session_id, type, time_updated, data FROM session_message \
         WHERE time_updated > ? ORDER BY time_updated DESC LIMIT 512",
      ).all(t - RECENT_ROW_MS);
      const bySession = new Map();
      for (const row of rows) {
        let info = bySession.get(row.session_id);
        if (!info) {
          info = { newest: null, userRow: null };
          bySession.set(row.session_id, info);
        }
        if (!info.newest) info.newest = row;
        if (row.type === "user" && !info.userRow) info.userRow = row;
      }

      // Fold child (subagent) sessions into the root conversation they serve:
      // the pet follows the chat the user asked about, not the workers.
      const byRoot = new Map();
      for (const [sessionId, info] of bySession) {
        const rootId = rootIdOf(sessionId);
        let slot = byRoot.get(rootId);
        if (!slot) {
          slot = { root: null, child: null };
          byRoot.set(rootId, slot);
        }
        if (sessionId === rootId) {
          slot.root = info;
        } else if (!slot.child || info.newest.time_updated > slot.child.newest.time_updated) {
          slot.child = info;
        }
      }

      const waiting = waitingSessions();

      if (!primed) {
        // First read: remember where every conversation is; never replay a
        // turn that finished before the monitor started. A turn still running
        // keeps going and its completion fires normally.
        for (const [rootId, slot] of byRoot) {
          const newest = (slot.root && slot.root.newest)
            || (slot.child && slot.child.newest);
          const track = trackFor(rootId);
          track.roundStart = (slot.root && slot.root.userRow && slot.root.userRow.time_updated) || 0;
          track.roundDone = isTerminal(rowToState(newest));
        }
        primed = true;
        return;
      }

      for (const [rootId, slot] of byRoot) {
        const track = trackFor(rootId);
        const rootInfo = slot.root || { newest: null, userRow: null };
        const rootUserTime = (rootInfo.userRow && rootInfo.userRow.time_updated) || 0;
        if (rootUserTime > track.roundStart) {
          // A new user request: the round re-arms. Clear the last shown state
          // so a turn that starts and finishes between two polls still emits
          // its completion even when it matches the previous round's.
          track.roundStart = rootUserTime;
          track.roundDone = false;
          track.state = "";
          track.content = "";
        }
        if (track.roundDone) {
          // One completion cue per round: later `idle` rows of background
          // result continuations and duplicate completion deliveries stay
          // silent until the next user request.
          continue;
        }

        const rootRow = rootInfo.newest;
        const childRow = slot.child && slot.child.newest;
        let next;
        if (rootRow) {
          // The root's own reply decides the round lifecycle; subagent rows
          // never complete the user's request.
          next = rowToState(rootRow);
          if (next && !isTerminal(next) && childRow
              && childRow.time_updated > rootRow.time_updated) {
            next = { state: "working", event: "opencode_subtask", content: SUBTASK_CONTENT };
          }
        } else if (childRow) {
          // Subagent work with the root quiet: in-progress text only.
          next = { state: "working", event: "opencode_subtask", content: SUBTASK_CONTENT };
        } else {
          continue;
        }
        if (!next) continue;

        if (waiting.has(rootId) && !isTerminal(next)) {
          // Open ask-user wait: the turn is not over, it needs the user.
          next = { state: "waiting_user", event: "opencode_asking", content: "等你回复" };
        }

        if (next.state !== track.state || next.content !== track.content) {
          emit(rootId, next, t);
        }
        if (isTerminal(next)) {
          track.roundDone = true;
        }
      }

      // Keep a long turn or a pending question fresh so the device does not
      // age the turn out.
      for (const [rootId, track] of tracks) {
        if (track.roundDone) continue;
        if ((track.state === "working" || track.state === "waiting_user")
            && t - track.sentAt >= REPORT_REFRESH_MS) {
          emit(rootId, { state: track.state, event: "opencode_heartbeat", content: track.content }, t);
        }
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

module.exports = { databasePath, rowToState, isTerminal, startOpenCodeDbMonitor };
