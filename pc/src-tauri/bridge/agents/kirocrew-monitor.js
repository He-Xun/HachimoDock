"use strict";

// Follows Kiro Crew chats without any hook or setting: Kiro Crew writes every
// turn to ~/.kiro/crew/sessions/<session>.jsonl as it runs. A user row starts a
// turn, tool rows mark progress, and the assistant row carrying meta.turn_stats
// ends one reply segment. Kiro Crew may rewrite the whole file (at a turn's
// end, for one), so the monitor does not track appended bytes: whenever a
// recent file changes it reads the file's last row and derives the state from
// that row alone. Only the file tail is read, and only a short preview of a
// tool label is passed on.
//
// Completion semantics (aligned with the official follow implementations):
// one user turn is one round and the completion cue fires exactly once, at the
// round's own end. `meta.turn_stats` marks a reply segment — a multi-step turn
// writes several — so intermediate segments keep the in-progress state and the
// repeat deliveries of the terminal collapse into one cue. Subagent
// continuations after the round's completion never re-ring.

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const POLL_INTERVAL_MS = 900;
const RECENT_FILE_MS = 10 * 60 * 1000;
const MAX_FILES = 8;
const TAIL_BYTES = 64 * 1024;
const REPORT_REFRESH_MS = 25 * 1000;

function sessionsDir(env = process.env) {
  const home = env.KIROCREW_HOME || path.join(env.USERPROFILE || env.HOME || os.homedir(), ".kiro", "crew");
  return path.join(home, "sessions");
}

function preview(value, max = 120) {
  const text = typeof value === "string" ? value.replace(/\s+/g, " ").trim() : "";
  if (!text) return "";
  return text.length > max ? `${text.slice(0, max - 3)}...` : text;
}

// Map one transcript row to a pet state, or null for rows that carry none.
function rowToState(row) {
  if (!row || typeof row !== "object") return null;
  if (row.role === "user") {
    return { state: "working", event: "kirocrew_user", content: "正在思考" };
  }
  if (row.role === "tool") {
    const label = preview(String(row.content || "").replace(/^🔧\s*/u, ""), 80);
    return { state: "working", event: "kirocrew_tool", content: label ? `正在执行 ${label}` : "正在执行工具" };
  }
  if (row.role === "assistant") {
    if (row.meta && row.meta.turn_stats) {
      // The bubble is small: a turn's end reads "已完成", not the reply's first
      // words, which looked like an unfinished turn on the device. A reply that
      // asks the user something ("[OPTIONS: ...]" is Kiro Crew's ask-user
      // trailer, a plain question ends with one) is not done: the agent is
      // waiting for the user's answer.
      const content = String(row.content || "");
      const asking = /\[OPTIONS:/.test(content) || /[?？]$/.test(content.trim());
      return asking
        ? { state: "waiting_user", event: "kirocrew_asking", content: "等你回复" }
        : { state: "done", event: "kirocrew_turn_done", content: "已完成" };
    }
    return { state: "working", event: "kirocrew_assistant", content: "正在回复" };
  }
  return null;
}

function isTerminal(next) {
  return Boolean(next) && (next.state === "done" || next.state === "error");
}

// The state carried by the last row that has one, read from the file tail.
function lastRowState(filePath, size) {
  const start = Math.max(0, size - TAIL_BYTES);
  const fd = fs.openSync(filePath, "r");
  let text;
  try {
    const buffer = Buffer.alloc(size - start);
    fs.readSync(fd, buffer, 0, buffer.length, start);
    text = buffer.toString("utf8");
  } finally {
    fs.closeSync(fd);
  }
  const lines = text.split("\n");
  if (start > 0) lines.shift(); // first line may be cut
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i].trim();
    if (!line) continue;
    try {
      const state = rowToState(JSON.parse(line));
      if (state) return state;
    } catch {
      // A row still being written; look at the one before it.
    }
  }
  return null;
}

function recentFiles(dir, now) {
  let names = [];
  try {
    names = fs.readdirSync(dir).filter((name) => name.endsWith(".jsonl"));
  } catch {
    return [];
  }
  const files = [];
  for (const name of names) {
    const filePath = path.join(dir, name);
    try {
      const stat = fs.statSync(filePath);
      if (stat.isFile() && stat.size > 0 && now - stat.mtimeMs <= RECENT_FILE_MS) {
        files.push({ filePath, sessionId: name.slice(0, -".jsonl".length), size: stat.size, mtimeMs: stat.mtimeMs });
      }
    } catch {}
  }
  files.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return files.slice(0, MAX_FILES);
}

function startKiroCrewMonitor({ onState, dir = sessionsDir(), now = () => Date.now() }) {
  // Per file: the size/mtime last looked at, so an unchanged file costs a stat.
  // Files present at start are only recorded: old turns must not replay. Each
  // session keeps its own round state so concurrent chats do not flap between
  // one another and each round completes exactly once.
  const seen = new Map();
  const tracks = new Map(); // sessionId -> { state, content, event, sentAt, roundDone }

  function trackFor(sessionId) {
    let track = tracks.get(sessionId);
    if (!track) {
      if (tracks.size >= MAX_FILES) {
        tracks.delete(tracks.keys().next().value);
      }
      track = { state: "", content: "", event: "", sentAt: 0, roundDone: true };
      tracks.set(sessionId, track);
    }
    return track;
  }

  function emit(sessionId, next, t) {
    const track = trackFor(sessionId);
    track.state = next.state;
    track.content = next.content;
    track.event = next.event;
    track.sentAt = t;
    onState({
      agent_id: "kiro-cli",
      state: next.state,
      event: next.event,
      session_id: sessionId,
      session_title: "Kiro Crew",
      session_title_explicit: false,
      display_title: "Kiro Crew",
      display_content: next.content,
      headless: true,
    });
  }

  function poll() {
    const t = now();
    for (const file of recentFiles(dir, t)) {
      const stamp = `${file.size}:${file.mtimeMs}`;
      if (seen.get(file.filePath) === stamp) continue;
      seen.set(file.filePath, stamp);
      let next;
      try {
        next = lastRowState(file.filePath, file.size);
      } catch {
        continue;
      }
      const track = trackFor(file.sessionId);
      if (!seen.get(`${file.filePath}:primed`)) {
        seen.set(`${file.filePath}:primed`, true);
        // First look at this file: a turn that finished before start is not
        // replayed; a turn still running keeps going and completes once.
        track.roundDone = isTerminal(next);
        if (next && !isTerminal(next)) {
          // Restore the in-flight turn so a mid-turn restart keeps the pet
          // honest instead of sleeping through the rest of the answer.
          emit(file.sessionId, next, t);
        }
        continue;
      }
      if (!next) continue;
      if (next.event === "kirocrew_user") {
        // A new user turn re-arms the round.
        track.roundDone = false;
      } else if (track.roundDone) {
        // One completion cue per round: continuation segments and repeat
        // terminal rows stay silent until the next user turn.
        continue;
      }
      if (next.state !== track.state || next.content !== track.content) {
        emit(file.sessionId, next, t);
      }
      if (isTerminal(next)) {
        track.roundDone = true;
      }
    }
    // Keep a long tool call or a pending question fresh so the device does not
    // age the turn out.
    for (const [sessionId, track] of tracks) {
      if (track.roundDone) continue;
      if ((track.state === "working" || track.state === "waiting_user")
          && t - track.sentAt >= REPORT_REFRESH_MS) {
        emit(sessionId, { state: track.state, event: "kirocrew_heartbeat", content: track.content }, t);
      }
    }
  }

  poll();
  const timer = setInterval(poll, POLL_INTERVAL_MS);
  timer.unref?.();
  return { stop() { clearInterval(timer); } };
}

module.exports = { isTerminal, lastRowState, rowToState, sessionsDir, startKiroCrewMonitor };
