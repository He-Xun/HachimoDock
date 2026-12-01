/** Durable generation checkpoint, private to this app origin. No credentials.
 * IDB transactions atomically commit source/reference images, prompts and cloud IDs.
 * A submission intent without an ID is deliberately not replayable. */
import { CUSTOM_GENERATION_FAMILIES } from "./families.js";
import { buildImagePayload } from "./image.js";
import { QUALITY_REVIEW_VERSION } from "./quality.js";
import { DEFAULT_VOLCANO_IMAGE_MODEL } from "./providers/volcano-image.js";

// Whether an action still carries a generated video. `videoArchived` marks a
// finished action whose bytes were dropped from the journal to stay within the
// browser storage quota; the result existed, so it counts as produced.
function hasVideo(action) {
  return Boolean(action && (action.videoBytes?.byteLength > 0 || action.videoArchived === true));
}

// Finished sessions keep their journal entry for history, but their video bytes
// only consume quota after the appearance is already saved elsewhere. An
// unfinished session keeps every byte: those bytes are the evidence of paid
// results and the only way to resume without re-billing.
function stripFinishedMedia(session) {
  if (!session || !session.finished || session.phase === "converting" || session.phase === "conversion_failed") return null;
  const heavy = Object.values(session.actions || {}).some((a) => a && (a.videoBytes?.byteLength > 0 || a.videoUrl));
  if (!heavy) return null;
  const stripped = structuredClone(session);
  for (const action of Object.values(stripped.actions || {})) {
    if (action && (action.videoBytes?.byteLength > 0 || action.videoUrl)) {
      delete action.videoBytes;
      delete action.videoUrl;
      action.videoArchived = true;
    }
  }
  return stripped;
}

// Reconstruct display state from durable evidence, never from an absent UI progress object.
// No raw provider errors, titles, URLs or media are exposed by this summary.
export function localVideoInspectionNotice(session) {
  const failed=Object.values(session?.actions||{}).some(action=>hasVideo(action) && (
    action.inspectionFailure || (action.failed && !action.inspection && !action.validated && !action.qualityIntent)));
  return failed ? "视频已生成并保存，本地视频检查未通过。恢复将复用已有视频，不会重新生成该片段。" : "";
}

export function rejectedStartFrames(session) {
  if (!session?.distinctStartFrames || !session.appearanceId || !session.trialApproved ||
      !session.referenceApproved || session.config?.provider !== "volcengine") return [];
  return (session.manifest?.entries || []).map(entry => entry.family).filter(id => {
    const action = session.actions?.[id];
    return action?.startFrameQuality?.pass === false && !action.startFrameApproved &&
      !hasVideo(action) && !action.taskId && !action.intent;
  });
}

// Mirror the replay rules for paid first-frame requests and completed reviews.
function manualActionNotice(session, ids, actions) {
  if (session.phase !== "partial" || !session.appearanceId || !session.distinctStartFrames) return "";
  let rejected = 0, unknown = 0;
  for (const id of ids) {
    const action = actions[id];
    if (hasVideo(action) && !action.failed) continue;
    if (!action?.failed || action.deferred || hasVideo(action) || action.taskId) return "";
    if (!action.startFrameApproved && action.startFrameQuality?.pass === false &&
        action.startFrameQualityVersion === QUALITY_REVIEW_VERSION) rejected++;
    else if (action.startFrameIntent && !action.startFrameResult && !action.startFrameRaw && !action.startFrame) unknown++;
    else return "";
  }
  return [
    rejected && `${rejected} 个动作的首帧未通过检查，可在形象详情中单独重做。`,
    unknown && `${unknown} 个动作的首帧请求结果未知，请先在服务商处核对，再决定是否重做。`,
  ].filter(Boolean).join(" ");
}

export function summarizeGenerationSession(session) {
  const ids = session.manifest?.entries?.map(e => e.family) || CUSTOM_GENERATION_FAMILIES.map(e => e.family);
  const actions = session.actions || {};
  const completed = ids.filter(id => hasVideo(actions[id])).length;
  const failed = ids.filter(id => actions[id]?.failed && !hasVideo(actions[id])).length;
  const total = ids.length;
  let status = "paused", label = "任务尚未完成";
  if (session.finished && completed === total) { status = "completed"; label = "生成完成"; }
  else if (session.dismissed) label = "已停止继续";
  else if (session.phase === "converting" || session.phase === "conversion_failed") label = "动画已保存，设备格式待完成";
  else if (session.phase === "waiting_network") label = "等待网络恢复，已提交任务不会重复生成";
  else if (session.terminalFailure || session.phase === "failed") { status = "failed"; label = completed ? "部分已保存，后续生成失败" : "生成失败"; }
  else if (completed > 0 && !session.trialApproved) label = "试片已保存，等待确认";
  else if (session.reference && !session.referenceApproved) label = "参考图已准备，等待确认";
  else if (completed > 0) label = "部分已保存，可继续";
  const families = Object.fromEntries(ids.map(id => [id, { status: hasVideo(actions[id]) ? "done" : actions[id]?.failed ? "failed" : actions[id]?.taskId ? "polling" : "pending" }]));
  const localInspectionNotice=localVideoInspectionNotice(session);
  if(status==="failed" && localInspectionNotice)label="视频已保存，本地检查未通过";
  const manualNotice = manualActionNotice(session, ids, actions);
  if (manualNotice) label = "部分已保存，剩余动作需单独处理";
  return { sessionId: session.id, status, label, completed, total, failed, families, localInspectionNotice, manualNotice, rejectedFrames: rejectedStartFrames(session) };
}

export function canAutoResume(session) {
  if(!session?.automatic || session.finished || session.dismissed || session.pausedByUser || (session.autoResumes||0)>=3)return false;
  if(['failed','conversion_failed'].includes(session.phase))return false;
  if(session.imageIntent&&!session.reference&&!session.imageResult || session.thinkingIntent&&!session.manifest || session.referenceQualityIntent&&!session.referenceQuality)return false;
  if(session.referenceQuality?.pass===false)return false;
  return !Object.values(session.actions||{}).some(a=>a.failed || a.quality?.pass===false || a.qualityIntent&&!a.quality || a.intent&&!a.taskId&&!hasVideo(a)
    || a.startFrameIntent&&!a.startFrameRaw&&!a.startFrameResult || a.startFrameQuality?.pass===false || a.startFrameQualityIntent&&!a.startFrameQuality);
}
export function serialQueue() {
  let tail = Promise.resolve();
  return (operation) => {
    const result = tail.then(operation);
    tail = result.catch(() => {});
    return result;
  };
}

export function publicGenerationConfig(config = {}) {
  const saved = Object.fromEntries(["provider", "model", "thinkingModel", "fastGeneration", "duration", "resolution", "ratio", "generateAudio", "cameraFixed", "watermark", "seed", "endFrame"]
    .filter(key => config[key] !== undefined).map(key => [key, config[key]]));
  // Pin the effective non-secret model, using the same precedence as the runner.
  // Credentials and URL overrides never enter the durable task journal.
  const imageModel = config.imageEdit?.model || config.imageModel || DEFAULT_VOLCANO_IMAGE_MODEL;
  return { ...saved, imageModel: String(imageModel).trim() || DEFAULT_VOLCANO_IMAGE_MODEL };
}

export function resumeGenerationImageEdit(session, current = {}) {
  const model = typeof session?.config?.imageModel === "string" ? session.config.imageModel.trim() : "";
  if (model) return { ...current, model };
  // Legacy journals cannot identify which model produced cached paid results.
  // Conversion-only and explicit original-image tasks make no new image calls.
  const conversionOnly = session?.appearanceId && ["converting", "conversion_failed"].includes(session.phase);
  const originalOnly = session?.skipProcessing === true && session.distinctStartFrames !== true;
  if (conversionOnly || originalOnly) return { ...current };
  throw new Error("旧任务未记录图片模型，已有结果已保留；不会使用当前模型继续生成。请先核对已有结果，再单独重做未完成动作。");
}

export function assertResumableAction(action, provider) {
  if (hasVideo(action)) return;
  if (action?.taskId && provider === "volcengine") return;
  if (action?.intent) throw new Error("此动作曾提交，但无法确认云端结果；不会自动重复收费。请先在服务控制台核对，再决定单独重做。");
}

// A new, explicit user request may replace pre-video work. Never discard an
// accepted/unknown video submission or a partially saved appearance implicitly.
export function generationSessionNeedsProtection(session) {
  if (!session || session.finished || session.dismissed) return false;
  if (session.appearanceId || session.reference || session.imageResult) return true;
  return Object.values(session.actions || {}).some(action =>
    action && (action.intent || action.taskId || hasVideo(action) || action.videoUrl || action.startFrameResult));
}

async function database() {
  if (!globalThis.indexedDB) throw new Error("本地任务存储不可用，已停止生成，避免无法恢复的付费请求。");
  return new Promise((resolve, reject) => {
    const request = indexedDB.open("pet-avatar-generation", 1);
    request.onupgradeneeded = () => request.result.createObjectStore("jobs");
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(new Error("无法打开本地生成任务存储"));
  });
}

export async function loadGenerationSession(key = "current") {
  const db = await database();
  try {
    return await new Promise((resolve, reject) => {
      const tx = db.transaction("jobs", "readonly");
      const request = tx.objectStore("jobs").get(key);
      tx.oncomplete = () => resolve(request.result || null);
      tx.onabort = () => reject(new Error("读取生成任务失败"));
    });
  } finally { db.close(); }
}

export async function listGenerationHistory() {
  const db = await database();
  try {
    return await new Promise((resolve, reject) => {
      const tx = db.transaction("jobs", "readonly");
      const store = tx.objectStore("jobs");
      let currentId;
      const rows = [];
      const cursor = store.openCursor();
      cursor.onsuccess = () => {
        const entry = cursor.result;
        if (!entry) return;
        if (entry.key === "current" || String(entry.key).startsWith("archive:")) {
          const s = entry.value;
          const summary = summarizeGenerationSession(s);
          if (entry.key === "current") currentId = s.id;
          if (entry.key !== "current" || summary.manualNotice) rows.push({ appearanceId: s.appearanceId, key: entry.key, id: s.id, appearanceName: s.appearanceName,
            createdAt: s.createdAt, finished: !!s.finished, dismissed: !!s.dismissed,
            ...summary });
        }
        entry.continue();
      };
      tx.oncomplete = () => resolve(rows.filter(s => s.key === "current" || s.id !== currentId)
        .sort((a,b) => (b.createdAt || 0) - (a.createdAt || 0)));
      tx.onabort = () => reject(new Error("读取生成历史失败"));
    });
  } finally { db.close(); }
}

// IndexedDB stores a Blob/File as a reference to the file on disk and copies
// the bytes only when the write commits. If the source file is edited, moved
// or deleted in between, the transaction aborts with DataError ("Failed to
// write blobs") and every later write of the same value fails identically.
// The journal must therefore never hold a live Blob: at the write boundary
// each Blob is read into plain bytes first, and a Blob whose backing file is
// already gone is dropped with a marker so the rest of the record survives.
async function blobSnapshot(value) {
  try {
    return { bytes: new Uint8Array(await value.arrayBuffer()), filename: value.name || "reference.png", mime: value.type || "image/png" };
  } catch {
    return null;
  }
}

async function journalSafe(value) {
  if (typeof Blob !== "undefined" && value instanceof Blob) return (await blobSnapshot(value)) || { dropped: true };
  if (Array.isArray(value)) return Promise.all(value.map(journalSafe));
  if (value && typeof value === "object"
      && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null)) {
    const out = {};
    for (const [key, item] of Object.entries(value)) {
      if (key === "imageFile" && typeof Blob !== "undefined" && item instanceof Blob) {
        // The recovery path rebuilds the picker File from `original` bytes and
        // the pipeline reads `session.original` as a full image payload; keep
        // exactly that shape, and only when the session has none yet.
        if (value.original?.bytes?.byteLength) continue;
        try { out.original = await buildImagePayload(item); }
        catch { out.imageFileLost = true; }
        continue;
      }
      out[key] = await journalSafe(item);
    }
    return out;
  }
  return value;
}

function containsBlob(value) {
  if (typeof Blob !== "undefined" && value instanceof Blob) return true;
  if (Array.isArray(value)) return value.some(containsBlob);
  if (value && typeof value === "object"
      && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null)) {
    return Object.values(value).some(containsBlob);
  }
  return false;
}

// One recovery pass over the journal: older versions archived finished
// sessions with every video byte attached, which eventually exhausts the
// origin storage quota and then permanently fails every later save. Drop the
// bytes of finished archives (the appearance is already saved) and keep their
// metadata so history and summaries stay intact. Legacy archives may also
// carry a live Blob (the picker File); rewriting them through `journalSafe`
// heals a dangling blob reference that would otherwise abort every write.
async function pruneJournal(db) {
  const entries = await new Promise((resolve, reject) => {
    const tx = db.transaction("jobs", "readonly");
    const collected = [];
    const cursor = tx.objectStore("jobs").openCursor();
    cursor.onsuccess = () => {
      const entry = cursor.result;
      if (!entry) return;
      collected.push({ key: entry.key, value: entry.value });
      entry.continue();
    };
    tx.oncomplete = () => resolve(collected);
    tx.onerror = () => reject(tx.error || new Error("清理旧任务记录失败"));
  });
  for (const entry of entries) {
    if (!String(entry.key).startsWith("archive:")) continue;
    const stripped = stripFinishedMedia(entry.value);
    if (!stripped && !containsBlob(entry.value)) continue;
    const safe = await journalSafe(stripped || entry.value);
    await new Promise((resolve, reject) => {
      const tx = db.transaction("jobs", "readwrite");
      tx.objectStore("jobs").put(safe, entry.key);
      tx.oncomplete = resolve;
      tx.onabort = () => reject(tx.error || new Error("清理旧任务记录失败"));
    });
  }
}

// Write the journal once, and once more after pruning old archives if the
// browser refused the write (typically a storage quota abort). A second
// failure names the real cause instead of guessing at disk space, and still
// stops before any further paid request.
async function journalWithRecovery(write, failureMessage) {
  try {
    return await write();
  } catch (error) {
    const db = await database().catch(() => null);
    if (db) {
      try { await pruneJournal(db); } catch { /* keep the original failure */ }
      finally { db.close(); }
    }
    try {
      return await write();
    } catch (retryError) {
      const cause = retryError?.cause || retryError || error?.cause || error;
      const name = cause?.name || "";
      const detail = String(cause?.message || "");
      // Only a storage quota is recoverable by pruning; anything else must
      // report its real cause instead of blaming disk space.
      if (name === "DataError" && /blob/i.test(detail)) {
        throw new Error("参考图文件已被移动或删除，无法保存任务记录；请重新选择图片后再试。", { cause });
      }
      if (name && name !== "QuotaExceededError") {
        throw new Error(`保存任务记录失败，后续付费请求已停止（${name}${detail ? "：" + detail : ""}）。`, { cause });
      }
      throw new Error(failureMessage + (name ? `（${name}）` : ""));
    }
  }
}

export async function saveGenerationSession(session) {
  // Convert outside any transaction: Blob reads must not span a live IDB tx.
  const safe = await journalSafe(session);
  const db = await database();
  try {
    await journalWithRecovery(() => new Promise((resolve, reject) => {
      const tx = db.transaction("jobs", "readwrite");
      tx.objectStore("jobs").put(safe, "current");
      tx.oncomplete = resolve;
      tx.onabort = () => reject(Object.assign(new Error("tx"), { cause: tx.error }));
    }), "保存生成任务失败，后续付费请求已停止：本地存储空间不足，自动清理旧任务记录后仍无法保存；请重启应用后重试。");
  } finally { db.close(); }
}

// A user-created task is a distinct request, not a retry of the previous one.
// Retain old checkpoints atomically instead of imposing a global failed-job lock.
export async function beginGenerationSession(session) {
  // Convert outside any transaction: Blob reads must not span a live IDB tx.
  // The previous record may be a legacy entry holding a picker File; reading
  // it first and rewriting it through `journalSafe` keeps its archive write
  // from aborting on a dangling blob reference.
  const safe = await journalSafe(session);
  const db = await database();
  try {
    await journalWithRecovery(async () => {
      const previous = await new Promise((resolve, reject) => {
        const tx = db.transaction("jobs", "readonly");
        const request = tx.objectStore("jobs").get("current");
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      const archive = previous && previous.id !== session.id
        // A finished session is history from here on: its videos can go.
        ? { key: `archive:${previous.id || crypto.randomUUID()}`, value: await journalSafe(stripFinishedMedia(previous) || previous) }
        : null;
      return new Promise((resolve, reject) => {
        const tx = db.transaction("jobs", "readwrite");
        const store = tx.objectStore("jobs");
        if (archive) store.put(archive.value, archive.key);
        store.put(safe, "current");
        tx.oncomplete = resolve;
        tx.onabort = () => reject(Object.assign(new Error("tx"), { cause: tx.error }));
      });
    }, "无法保留上一任务记录，新任务尚未提交：本地存储空间不足，自动清理旧任务记录后仍无法保存；请重启应用后重试。");
  } finally { db.close(); }
}
