// Run with node tests/community-media-fallback.mjs from pc. All requests are intercepted.
// Reproduces the pending-submission bug condition (shared /appearances/media/ URLs 404)
// and verifies the community card still shows the cover and plays the action preview
// from hash-matched local files.
import assert from "node:assert/strict";
import { createHash, webcrypto } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { chromium } from "playwright";

if (!globalThis.crypto?.subtle) Object.defineProperty(globalThis, "crypto", { value: webcrypto, configurable: true });
const project = fileURLToPath(new URL("../", import.meta.url));
const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");

const clipBytes = readFileSync(project + "public/terrier-clips/welcome.mp4");
const coverBytes = readFileSync(project + "public/community-help/codex-play-01.png");
const files = {
  "custom-appearances/pet-local-aye/source.png": coverBytes,
  "custom-appearances/pet-local-aye/videos/welcome.mp4": clipBytes,
};
const clipHash = sha(clipBytes);
const coverHash = sha(coverBytes);
const pendingItem = {
  id: "pet-59ef38f50c3dd342f25cf60e563aba65", version: 1, name: "阿野 · Aye", author: "tester", voice: { mode: "local", speed: 1 },
  status: "pending", cover: coverHash,
  families: [{ family: "welcome", video: clipHash }],
};
const localRecord = {
  id: "pet-local-aye", name: "阿野 · Aye", type: "custom",
  source_image: "custom-appearances/pet-local-aye/source.png", source_mime: "image/png",
  families: [{ family: "welcome", ok: true, videoPath: "custom-appearances/pet-local-aye/videos/welcome.mp4" }],
};

const bundle = await build({
  absWorkingDir: project, entryPoints: ["tests/fixtures/community-media.jsx"],
  bundle: true, write: false, define: { "process.env.NODE_ENV": '"production"' },
  plugins: [{ name: "isolated-community-media", setup(builder) {
    builder.onResolve({ filter: /^\.\/lib\/community-appearance\.js$/ }, args =>
      args.importer.endsWith("AppearanceCommunity.jsx") ? { path: "community", namespace: "fixture" } : undefined);
    builder.onLoad({ filter: /^community$/, namespace: "fixture" }, () => ({
      resolveDir: project, contents: `
        const files = ${JSON.stringify(Object.fromEntries(Object.entries(files).map(([k, v]) => [k, [...v]])))};
        export const mediaUrl = (hash) => /^[a-f0-9]{64}$/.test(hash || "") ? "https://115.191.67.48/api/v1/appearances/media/" + hash : undefined;
        export const readLocalBytes = async (path) => new Uint8Array(files[path] || []);
        export const appearanceRequest = async () => ({ items: [window.__pendingItem], nextOffset: null });
        const noDownloads = [];
        export const getAppearanceDownloads = () => noDownloads;
        export const subscribeAppearanceDownloads = () => () => {};
        export const coverBytes = async () => new Uint8Array();
        export const installAppearance = async () => {};
        export const publishAppearance = async () => {};
      `,
    }));
  }}],
});

const browser = await chromium.launch({ executablePath: process.env.PET_TEST_BROWSER_EXECUTABLE || undefined });
try {
  const page = await browser.newPage({ viewport: { width: 1024, height: 600 } });
  const errors = [];
  page.on("pageerror", e => errors.push(e.message));
  let sharedMediaHits = 0;
  await page.route("**/*", route => {
    const url = route.request().url();
    if (url === "http://localhost/fixture") return route.fulfill({ contentType: "text/html",
      body: `<style>.pet-community-grid{display:grid;grid-template-columns:repeat(2,1fr)}</style><div id="root"></div>` });
    if (url.includes("/api/v1/appearances/media/")) { sharedMediaHits++; return route.fulfill({ status: 404, body: "" }); }
    return route.abort();
  });
  await page.route("**/fixture-bundle.js", route => route.fulfill({ contentType: "text/javascript", body: bundle.outputFiles[0].text }));
  await page.goto("http://localhost/fixture");
  await page.evaluate(([record, item]) => { window.localFixture = [record]; window.__pendingItem = item; }, [localRecord, pendingItem]);
  await page.addScriptTag({ url: "http://localhost/fixture-bundle.js", type: "module" });
  await page.waitForSelector(".pet-community-card img", { timeout: 15000 });
  const imgState = await page.evaluate(() => {
    const img = document.querySelector(".pet-community-card img");
    return img ? { src: img.src, naturalWidth: img.naturalWidth, alt: img.alt } : null;
  });
  console.log("cover img:", JSON.stringify(imgState), "| shared media 404s:", sharedMediaHits);
  assert.ok(imgState, "cover <img> must render");
  assert.match(imgState.src, /^blob:/, "pending cover must come from local bytes, not the shared endpoint");
  assert.ok(imgState.naturalWidth > 0, "cover must actually decode (no broken-image icon)");
  assert.equal(imgState.alt, "阿野 · Aye封面");

  await page.click(".pet-media-preview");
  await page.waitForFunction(() => {
    const v = document.querySelector(".pet-media-frame video");
    return v && v.readyState >= 2;
  }, { timeout: 5000 });
  const videoState = await page.evaluate(() => {
    const v = document.querySelector(".pet-media-frame video");
    return { src: v.src, readyState: v.readyState, duration: v.duration };
  });
  console.log("preview video:", JSON.stringify(videoState));
  assert.match(videoState.src, /^blob:/, "pending preview must come from local bytes");
  assert.ok(videoState.readyState >= 2, "preview must be playable");
  assert.ok(videoState.duration > 0, "preview must have real duration");
  assert.equal(errors.length, 0, "no page errors: " + errors.join("; "));
  console.log("PASS: pending card shows cover and plays preview while shared media 404s");
} finally {
  await browser.close();
}

