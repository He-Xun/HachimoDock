/**
 * [Input] AppearanceCommunity source and its stylesheet.
 * [Output] Regression coverage for the community gallery cards: unpublished own
 *          submissions keep their media block, and grid rows stay aligned with
 *          action footers pinned to the card bottom.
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
const css = readFileSync(join(srcDir, "appearance-community.css"), "utf8");

test("unpublished submissions still render cover and action preview", () => {
  assert.match(source, /const hasMedia = Boolean\(item\.cover\) \|\| Boolean\(item\.families\?\.length\)/);
  assert.match(source, /\{hasMedia && <div className="pet-media-frame">/);
  assert.doesNotMatch(source, /\{published && <div className="pet-media-frame">/);
});

test("community rows stretch to equal height with footers pinned to the bottom", () => {
  assert.match(css, /\.pet-community-grid \{[^}]*align-items: stretch/);
  assert.match(css, /\.pet-community-card \{[^}]*flex-direction: column/);
  assert.match(css, /\.pet-community-body \{[^}]*flex: 1/);
  assert.match(css, /\.pet-community-actions \{ margin-top: auto/);
});
