"use strict";

// Follows plain kiro-cli terminal chats without any hook or setting: kiro-cli
// writes each chat to ~/.kiro/sessions/cli/<session>.jsonl as it runs. A Prompt
// row starts a turn, an AssistantMessage row carrying toolUse blocks marks the
// tool it is running, a ToolResults row marks the tool's return, and an
// AssistantMessage row without toolUse ends the turn. Like the Kiro Crew
// monitor, a recently changed file is judged by its last row alone (the file
// may be rewritten), only the tail is read, and turns finished before the
// monitor started are never replayed.
//
// Completion semantics (aligned with the official follow implementations):
// one user Prompt is one round and the completion cue fires exactly once, at
// the round's own end. Intermediate tool steps keep the in-progress state, and
// repeat deliveries of the terminal row (a file rewrite, a second text row)
// collapse into the one cue.

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const POLL_INTERVAL_MS = 900;
const RECENT_FILE_MS = 10 * 60 * 1000;
const MAX_FILES = 8;
const TAIL_BYTES = 64 * 1024;
const REPORT_REFRESH_MS = 25 * 1000;

function sessionsDir(env = process.env) {
  const home = env.KIRO_CLI_HOME || path.join(env.USERPROFILE || env.HOME || os.homedir(), ".kiro");
  return path.join(home, "sessions", "cli");
}

function preview(value, max = 120) {
  const text = typeof value === "string" ? value.replace(/\s+/g, " ").trim() : "";
  if (!text) return "";
  return text.length > max ? `${text.slice(0, max - 3)}...` : text;
}

// The name of the first toolUse block in an AssistantMessage row, or "".
function toolUseName(row) {
  for (const block of (row.data && row.data.content) || []) {
    if (block.kind === "toolUse" && block.data && typeof block.data.name === "string") {
      return preview(block.data.name, 40);
    }
  }
  return "";
}

// Map one transcript row to a pet state, or null for rows that carry none.
function rowToState(row) {
  if (!row || typeof row !== "object") return null;
  switch (row.kind) {
    case "Prompt":
      return { state: "working", event: "kirocli_user", content: "正在思考" };
    case "AssistantMessage": {
      const tool = toolUseName(row);
      if (tool) return { state: "working", event: "kirocli_tool", content: `正在执行 ${tool}` };
      // A message without a tool call ends the turn.
      return { state: "done", event: "kirocli_turn_done", content: "已完成" };
    }
    case "ToolResults":
      // The tool returned; the model reads its result before the next move.
      return { state: "working", event: "kirocli_tool_result", content: "正在思考" };
    default:
      return null;
  }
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

function startKiroCliMonitor({ onState, dir = sessionsDir(), now = () => Date.now() }) {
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
      session_title: "Kiro CLI",
      session_title_explicit: false,
      display_title: "Kiro CLI",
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
          emit(file.sessionId, next, t);
        }
        continue;
      }
      if (!next) continue;
      if (next.event === "kirocli_user") {
        // A new user Prompt re-arms the round.
        track.roundDone = false;
      } else if (track.roundDone) {
        // One completion cue per round: continuation rows and repeat terminal
        // rows stay silent until the next user turn.
        continue;
      }
      if (next.state !== track.state || next.content !== track.content) {
        emit(file.sessionId, next, t);
      }
      if (isTerminal(next)) {
        track.roundDone = true;
      }
    }
    // Keep a long tool call fresh so the device does not age the turn out.
    for (const [sessionId, track] of tracks) {
      if (track.roundDone) continue;
      if (track.state === "working" && t - track.sentAt >= REPORT_REFRESH_MS) {
        emit(sessionId, { state: track.state, event: "kirocli_heartbeat", content: track.content }, t);
      }
    }
  }

  poll();
  const timer = setInterval(poll, POLL_INTERVAL_MS);
  timer.unref?.();
  return { stop() { clearInterval(timer); } };
}

module.exports = { isTerminal, lastRowState, rowToState, sessionsDir, startKiroCliMonitor };
