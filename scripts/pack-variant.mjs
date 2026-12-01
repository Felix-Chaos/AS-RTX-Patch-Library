#!/usr/bin/env node
/**
 * Adds, replaces or removes a pack variant of a published patch.
 *
 * A pack variant is a second encrypted patch for the same A&S version and
 * Marketplace revision, for players whose premium_cache holds the pack in a
 * different on-disk shape (e.g. loose files instead of the optimised
 * __brarchive layout). The patchers pick the variant whose file/dir counts fit
 * the scanned pack. See "Pack variants" in README.md.
 *
 *   node scripts/pack-variant.mjs add --folder "<patch folder>" --id unoptimized \
 *        --files 20579 --dirs 180 --vcdiff path/to/encrypted.vcdiff [--label "..."] [--replace]
 *
 *   node scripts/pack-variant.mjs remove --folder "<patch folder>" --id unoptimized
 *
 * Writes Patches/<folder>/encrypted.<id>.vcdiff and the stats into
 * patch_config.json. Commit and push: publish-patches.yml does the rest.
 * The Actions workflow "Pack variant" runs this same script.
 */
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PATCHES_DIR = path.join(ROOT, "Patches");
const VARIANT_ID = /^[a-z0-9][a-z0-9-]{0,31}$/;
const DEFAULT_VARIANT = "v1";
// GitHub refuses files over 100 MB in a normal push.
const MAX_BYTES = 100 * 1000 * 1000;

const [cmd, ...rest] = process.argv.slice(2);
const opt = (f) => {
  const i = rest.indexOf(f);
  return i >= 0 ? rest[i + 1] : null;
};
const has = (f) => rest.includes(f);
const die = (msg) => {
  console.error(`error: ${msg}`);
  process.exit(1);
};

if (!["add", "remove"].includes(cmd)) {
  die('usage: pack-variant.mjs add|remove --folder "<patch folder>" --id <id> [--files N --dirs N --vcdiff <file> --label "..." --replace]');
}

const folderName = (opt("--folder") || "").trim();
const id = (opt("--id") || "").trim().toLowerCase();
if (!folderName) die("--folder is required");
if (folderName.includes("..") || /[\\/]/.test(folderName)) die("--folder must be a folder name inside Patches/, not a path");
if (!VARIANT_ID.test(id)) die(`--id must match ${VARIANT_ID} (e.g. "unoptimized")`);
if (id === DEFAULT_VARIANT) die(`"${DEFAULT_VARIANT}" is the default variant (encrypted.vcdiff); pick another id`);

const folder = path.join(PATCHES_DIR, folderName);
const configPath = path.join(folder, "patch_config.json");
const variantFile = path.join(folder, `encrypted.${id}.vcdiff`);

let raw;
try {
  raw = await fs.readFile(configPath, "utf8");
} catch {
  die(`no patch_config.json in Patches/${folderName}`);
}
const cfg = JSON.parse(raw.replace(/^﻿/, ""));
const stats = cfg.marketplace_pack_stats;

// Older configs store the stats flat ({files, dirs}); variants need the keyed shape.
function keyed(mp) {
  if (!mp || typeof mp !== "object") return {};
  if (typeof mp.files === "number" || typeof mp.dirs === "number") return { [DEFAULT_VARIANT]: { files: mp.files, dirs: mp.dirs } };
  if (mp.stats && Object.keys(mp).length === 1) return { [DEFAULT_VARIANT]: mp.stats };
  return { ...mp };
}

const mp = keyed(stats);

if (cmd === "remove") {
  if (!mp[id]) die(`Patches/${folderName} has no variant "${id}"`);
  delete mp[id];
  cfg.marketplace_pack_stats = mp;
  await fs.rm(variantFile, { force: true });
  await fs.writeFile(configPath, JSON.stringify(cfg, null, 4) + "\n");
  console.log(`Removed variant "${id}" from Patches/${folderName}.`);
  process.exit(0);
}

const files = Number(opt("--files"));
const dirs = Number(opt("--dirs"));
const src = opt("--vcdiff");
const label = (opt("--label") || "").trim();
if (!Number.isInteger(files) || files <= 0) die("--files must be a positive integer (the pack's file count from the patcher log)");
if (!Number.isInteger(dirs) || dirs <= 0) die("--dirs must be a positive integer (the pack's folder count from the patcher log)");
if (!src) die("--vcdiff is required");
if (!Object.keys(mp).length) die(`Patches/${folderName} has no marketplace_pack_stats for its default variant; add those first`);
if (mp[id] && !has("--replace")) die(`variant "${id}" already exists; pass --replace to overwrite it`);

for (const [other, s] of Object.entries(mp)) {
  if (other === id) continue;
  if (s && s.dirs === dirs && Math.abs((s.files || 0) - files) <= 5) {
    die(`variant "${other}" (${s.files} files, ${s.dirs} dirs) already covers this pack shape`);
  }
}

const buf = await fs.readFile(src).catch(() => die(`cannot read ${src}`));
if (buf.length === 0) die(`${src} is empty`);
if (buf.length > MAX_BYTES) die(`${src} is ${(buf.length / 1e6).toFixed(1)} MB; GitHub refuses files over 100 MB`);
// RFC 3284: every VCDIFF starts with 0xD6 0xC3 0xC4 ("VCD" with the high bits set).
if (!(buf[0] === 0xd6 && buf[1] === 0xc3 && buf[2] === 0xc4)) die(`${src} is not a VCDIFF/xdelta3 patch`);
const expected = (opt("--sha256") || "").trim().toLowerCase();
const sha = createHash("sha256").update(buf).digest("hex");
if (expected && expected !== sha) die(`SHA-256 mismatch: expected ${expected}, got ${sha}`);

mp[id] = { files, dirs, ...(label ? { label } : {}) };
cfg.marketplace_pack_stats = mp;
await fs.writeFile(variantFile, buf);
await fs.writeFile(configPath, JSON.stringify(cfg, null, 4) + "\n");

console.log(`Variant "${id}" written to Patches/${folderName}:`);
console.log(`  encrypted.${id}.vcdiff  ${buf.length} bytes  sha256 ${sha}`);
console.log(`  stats: ${files} files, ${dirs} dirs${label ? `, label "${label}"` : ""}`);
