/**
 * [Input] Community appearance list items (own submissions) plus the local appearance records.
 * [Output] Content-hash media resolution for submissions whose shared media endpoint is not public
 *          yet: blob URLs for hash-matched local clips and cover, the matched record's picture as the
 *          cover fallback, and the matched paths for diagnostics. Published items return null because
 *          their shared media URLs always serve.
 * [Pos] lib node in pc/src/lib
 * [Sync] If this file changes, update this header and `pc/src/lib/community-submission-media.test.js`.
 */

const hashPattern = /^[a-f0-9]{64}$/;

export function isSharedMediaHash(value) {
  return typeof value === "string" && hashPattern.test(value);
}

export async function sha256Hex(bytes) {
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

function blobUrl(bytes, mime) {
  return URL.createObjectURL(new Blob([bytes], { type: mime }));
}

async function readHashed(read, path, mime) {
  try {
    const bytes = await read(path);
    return { path, mime, bytes, hash: await sha256Hex(bytes) };
  } catch {
    return null;
  }
}

function coverCandidates(record) {
  const out = [];
  const seen = new Set();
  const push = (path, mime) => {
    if (path && !seen.has(path)) {
      seen.add(path);
      out.push({ path, mime });
    }
  };
  // `cover.jpg` is the publish-time cover cache; the source preview/image is the
  // display fallback for submissions that predate it.
  if (record?.id) push(`custom-appearances/${record.id}/cover.jpg`, "image/jpeg");
  push(record?.source_preview, record?.source_preview_mime || "image/png");
  push(record?.source_image, record?.source_mime || "image/png");
  return out;
}

/**
 * Shared media URLs (/appearances/media/<sha256>) only serve published submissions,
 * so an owner's pending list must render its cover and clips from the local appearance
 * files instead of pointing <img>/<video> at a URL that 404s. The uploaded clips are
 * byte-identical to the local videos, so content-hash matching is the only reliable
 * link back to the right pet: names repeat and the server never returns the source
 * appearance id.
 */
export async function resolveSubmissionMedia(item, localRecords, read) {
  if (!item || item.status === "published" || typeof read !== "function") return null;
  const wanted = (item.families || []).filter((family) => isSharedMediaHash(family?.video));
  const wantedCover = isSharedMediaHash(item.cover) ? item.cover : "";
  if (!wanted.length && !wantedCover) return null;

  // Try the same-name record first to keep the hash scan short.
  const ordered = [...(localRecords || [])].sort(
    (a, b) => Number(b?.name === item.name) - Number(a?.name === item.name),
  );
  const clips = {};
  const clipPaths = {};
  const missing = new Map(wanted.map((family) => [family.video, family]));
  let matched = null;
  for (const record of ordered) {
    if (!missing.size) break;
    for (const family of record?.families || []) {
      if (!missing.size) break;
      if (!family?.videoPath) continue;
      const file = await readHashed(read, family.videoPath, "video/mp4");
      const entry = file && missing.get(file.hash);
      if (!entry) continue;
      clips[entry.video] = blobUrl(file.bytes, file.mime);
      clipPaths[entry.video] = file.path;
      missing.delete(entry.video);
      matched = matched || record;
    }
  }

  const owner = matched || ordered.find((record) => record?.name === item.name) || null;
  let cover = "";
  let coverPath = "";
  if (wantedCover) {
    const chain = owner ? coverCandidates(owner) : ordered.flatMap(coverCandidates);
    let fallback = null;
    for (const candidate of chain) {
      const file = await readHashed(read, candidate.path, candidate.mime);
      if (!file) continue;
      if (file.hash === wantedCover) {
        cover = blobUrl(file.bytes, file.mime);
        coverPath = file.path;
        break;
      }
      fallback = fallback || file;
    }
    // The pet's own picture beats the shared endpoint's broken-image icon.
    if (!cover && fallback) {
      cover = blobUrl(fallback.bytes, fallback.mime);
      coverPath = fallback.path;
    }
  }
  return { cover, coverPath, clips, clipPaths, recordId: owner?.id || "" };
}
