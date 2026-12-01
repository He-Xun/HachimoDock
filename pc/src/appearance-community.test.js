/**
 * [Input] AppearanceCommunity source.
 * [Output] Regression coverage for pending community submissions: their cover and
 *          clips resolve from hash-matched local files while the shared media
 *          endpoint is not public yet, with the shared/owner URLs kept as fallback.
 * [Pos] test node in pc/src
 * [Sync] If this file changes, update this header.
 */

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const srcDir = dirname(fileURLToPath(import.meta.url));
const source = readFileSync(join(srcDir, "AppearanceCommunity.jsx"), "utf8");

test("pending submissions render media from hash-matched local files", () => {
  assert.match(source, /import \{ resolveSubmissionMedia \} from "\.\/lib\/community-submission-media\.js";/);
  assert.match(source, /readLocalBytes/);
  // Shared-media URLs only serve published submissions; pending cards must prefer
  // the resolved local blob URLs with the shared endpoint kept as fallback.
  assert.match(source, /localMedia\?\.clips\?\.\[preview\.hash\]/);
  assert.match(source, /localMedia\?\.cover/);
  assert.match(source, /const src = localSrc \|\| \(ownerPreview \? privateMedia\?\.url : mediaUrl\(hash\)\)/);
  assert.match(source, /item\.status !== "published" && \(item\.cover \|\| item\.families\?\.length\)/);
  assert.match(source, /\(published \|\| ownerPreview \|\| localMedia\)/);
});
