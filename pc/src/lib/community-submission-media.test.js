/**
 * [Input] `community-submission-media.js` resolver and real community/list item shapes.
 * [Output] Regression coverage for the owner's pending submission media: shared-media
 *          hashes stay strictly validated, Chinese-named appearance records are matched
 *          to their uploaded clips by content hash (not by name), unpublished cards get
 *          local blob URLs while published ones keep the shared endpoint, and a missing
 *          cover cache falls back to the pet's own picture instead of a broken image.
 * [Pos] test node in pc/src/lib
 * [Sync] If this file changes, update this header.
 */

import test from "node:test";
import assert from "node:assert/strict";
import { webcrypto } from "node:crypto";
import { resolveSubmissionMedia, isSharedMediaHash, sha256Hex } from "./community-submission-media.js";

if (!globalThis.crypto?.subtle) {
  Object.defineProperty(globalThis, "crypto", { value: webcrypto, configurable: true });
}

const CHINESE_NAME = "阿野 · Aye";
const coverHash = async (name) => sha256Hex(new TextEncoder().encode(name));

function recordWith(name, videos, extra = {}) {
  return {
    id: "pet-local-" + name.length,
    name,
    source_image: `custom-appearances/pet-local-${name.length}/source.png`,
    source_mime: "image/png",
    families: Object.entries(videos).map(([family, videoPath]) => ({ family, ok: true, videoPath })),
    ...extra,
  };
}

function reader(files) {
  return async (path) => {
    if (!(path in files)) throw new Error("ENOENT " + path);
    return files[path];
  };
}

test("shared media hashes stay strict and sha256Hex matches known vectors", async () => {
  assert.equal(isSharedMediaHash("a".repeat(64)), true);
  for (const bad of ["", "A".repeat(64), "a".repeat(63), undefined, null, 42]) {
    assert.equal(isSharedMediaHash(bad), false);
  }
  // Known vector: SHA-256("abc").
  assert.equal(await sha256Hex(new TextEncoder().encode("abc")),
    "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
});

test("Chinese-named pending submission matches its clips by content hash, not by name", async () => {
  const welcome = new TextEncoder().encode("welcome-bytes");
  const working = new TextEncoder().encode("working-bytes");
  const coverBytes = new TextEncoder().encode("cover-bytes");
  const hashes = {
    welcome: await sha256Hex(welcome),
    working: await sha256Hex(working),
    cover: await sha256Hex(coverBytes),
  };
  // An unrelated record is listed first so name-ordering alone cannot win the match.
  const other = recordWith("Dobby", { welcome: "custom-appearances/other/videos/welcome.mp4" });
  const aye = recordWith(CHINESE_NAME, {
    welcome: "custom-appearances/aye/videos/welcome.mp4",
    working: "custom-appearances/aye/videos/working.mp4",
  });
  const files = {
    "custom-appearances/other/videos/welcome.mp4": welcome,
    "custom-appearances/aye/videos/welcome.mp4": welcome,
    "custom-appearances/aye/videos/working.mp4": working,
    [`custom-appearances/${aye.id}/cover.jpg`]: coverBytes,
  };
  const item = {
    id: "pet-59ef38f50c3dd342f25cf60e563aba65",
    version: 1,
    name: CHINESE_NAME,
    status: "pending",
    cover: hashes.cover,
    families: [
      { family: "welcome", video: hashes.welcome },
      { family: "working", video: hashes.working },
      { family: "idle.default", video: "f".repeat(64) }, // not uploaded locally
    ],
  };
  const media = await resolveSubmissionMedia(item, [other, aye], reader(files));
  assert.ok(media, "pending submission must resolve local media");
  assert.equal(media.recordId, aye.id);
  assert.match(media.cover, /^blob:/);
  assert.equal(media.coverPath, `custom-appearances/${aye.id}/cover.jpg`);
  assert.match(media.clips[hashes.welcome], /^blob:/);
  assert.match(media.clips[hashes.working], /^blob:/);
  assert.equal(media.clipPaths[hashes.welcome], "custom-appearances/aye/videos/welcome.mp4");
  assert.equal(media.clips["f".repeat(64)], undefined);
});

test("published submissions keep the shared endpoint and unmatched covers fall back to the pet picture", async () => {
  const sourceImage = new TextEncoder().encode("source-image-bytes");
  const aye = recordWith(CHINESE_NAME, {});
  const files = { [`custom-appearances/${aye.id}/source.png`]: sourceImage };
  const item = {
    id: "pet-1",
    version: 2,
    name: CHINESE_NAME,
    status: "published",
    cover: "e".repeat(64),
    families: [{ family: "welcome", video: "d".repeat(64) }],
  };
  // Published rows must return null so the card keeps using mediaUrl().
  assert.equal(await resolveSubmissionMedia(item, [aye], reader(files)), null);
  // Pending rows whose uploaded cover is absent (older submissions) still show the pet.
  const pending = { ...item, status: "pending" };
  const media = await resolveSubmissionMedia(pending, [aye], reader(files));
  assert.match(media.cover, /^blob:/);
  assert.equal(media.coverPath, `custom-appearances/${aye.id}/source.png`);
});

test("resolution is inert without a reader and for items without shared hashes", async () => {
  assert.equal(await resolveSubmissionMedia({ status: "pending", cover: "a".repeat(64) }, [], undefined), null);
  assert.equal(await resolveSubmissionMedia({ status: "pending", cover: "not-a-hash", families: [] }, [], reader({})), null);
});
