#!/usr/bin/env node
/**
 * Generates patch_index.json from the Patches/ folder set.
 *
 * The folder set is the single source of truth: add a folder to publish a
 * patch, `git rm` it to retire one. The manifest and the release assets are
 * both derived from it by CI (.github/workflows/publish-patches.yml).
 *
 *   node scripts/generate-patch-index.mjs [--assets-file <f>]
 *       Rewrite patch_index.json and stage into .release-staging/ only the
 *       .vcdiff pairs that are new or changed.
 *
 *   node scripts/generate-patch-index.mjs --check
 *       Verify the committed manifest against the folders. Read-only.
 *
 *   node scripts/generate-patch-index.mjs --list-orphans --assets-file <f>
 *       Print release-asset names no longer referenced by the manifest.
 *
 * --assets-file takes a file of release asset names, one per line, which CI
 * produces from the existing release. Without it the script cannot know what
 * is already uploaded, so it stages purely on manifest differences.
 */
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const REPO = process.env.PATCH_LIBRARY_REPO || "Felix-Chaos/AS-RTX-Patch-Library";
const TAG = process.env.PATCH_LIBRARY_TAG || "patch-library";
const ASSET_BASE = `https://github.com/${REPO}/releases/download/${TAG}`;

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PATCHES_DIR = path.join(ROOT, "Patches");
const MANIFEST = path.join(ROOT, "patch_index.json");
const STAGING = path.join(ROOT, ".release-staging");
const VARIANTS = ["encrypted", "decrypted"];
const SCHEMA_VERSION = 1;
// Pack variants: one A&S revision can reach players in more than one on-disk
// shape (e.g. the optimised __brarchive layout vs. loose files), and xdelta
// needs the exact source. Every key of marketplace_pack_stats is a variant;
// "v1" (or the first key) is the default and uses encrypted.vcdiff, any other
// key <id> ships its own encrypted.<id>.vcdiff. Decrypted (zip) mode is not
// affected: it normalises the pack first, so decrypted.vcdiff is shared.
const VARIANT_ID = /^[a-z0-9][a-z0-9-]{0,31}$/;
const DEFAULT_VARIANT = "v1";

const argv = process.argv.slice(2);
const has = (f) => argv.includes(f);
const opt = (f) => {
  const i = argv.indexOf(f);
  return i >= 0 ? argv[i + 1] : null;
};

const die = (msg) => {
  console.error(`error: ${msg}`);
  process.exit(1);
};

/** Stable, ASCII-safe id: asset filename stem and local cache dir name. */
function makeSlug(packVersion, patchVersion) {
  const pack = String(packVersion).replace(/^v/i, "").replace(/[^a-z0-9]+/gi, "-").toLowerCase();
  const patch = String(patchVersion).replace(/[^a-z0-9]+/gi, "-").toLowerCase();
  return `as-${pack}-p${patch}`;
}

/**
 * Mirrors the flattening get_patch_configs does in Rust (commands.rs:224-233).
 * resolvePatchConfig matches Auto-mode packs on the flattened `stats`, so a
 * remote entry without it would never match.
 */
function flattenStats(mp) {
  if (!mp || typeof mp !== "object") return null;
  if (mp.v1) return mp.v1;
  if (mp.stats) return mp.stats;
  const keys = Object.keys(mp);
  if (keys.length && keys.every((k) => mp[k] && typeof mp[k] === "object")) return mp[keys[0]];
  return mp;
}

/**
 * The variants named in marketplace_pack_stats, default first.
 * Legacy shapes ({files, dirs} directly, or {stats: {...}}) are one default variant.
 */
function variantsOf(name, mp) {
  if (!mp || typeof mp !== "object") return [];
  if (typeof mp.files === "number" || typeof mp.dirs === "number") return [{ id: DEFAULT_VARIANT, ...mp }];
  if (mp.stats && typeof mp.stats === "object" && Object.keys(mp).length === 1) {
    return [{ id: DEFAULT_VARIANT, ...mp.stats }];
  }
  const ids = Object.keys(mp);
  const def = ids.includes(DEFAULT_VARIANT) ? DEFAULT_VARIANT : ids[0];
  const out = [];
  for (const id of [def, ...ids.filter((k) => k !== def)]) {
    const v = mp[id];
    if (!VARIANT_ID.test(id)) die(`"${name}": pack variant id "${id}" must match ${VARIANT_ID}`);
    if (!v || typeof v !== "object" || !Number.isInteger(v.files) || !Number.isInteger(v.dirs) || v.files <= 0 || v.dirs <= 0) {
      die(`"${name}": pack variant "${id}" needs positive integer "files" and "dirs"`);
    }
    out.push({ id, files: v.files, dirs: v.dirs, label: text(v.label) });
  }
  // The patchers pick a variant by file count (+-5) and exact dir count, so two
  // variants that both fit the same pack would make the choice a coin toss.
  for (let i = 0; i < out.length; i++) {
    for (let j = i + 1; j < out.length; j++) {
      if (out[i].dirs === out[j].dirs && Math.abs(out[i].files - out[j].files) <= 5) {
        die(`"${name}": pack variants "${out[i].id}" and "${out[j].id}" cannot be told apart (same dirs, files within 5)`);
      }
    }
  }
  return out;
}

const variantFile = (id, isDefault) => (isDefault ? "encrypted.vcdiff" : `encrypted.${id}.vcdiff`);
const variantAsset = (slug, id, isDefault) => (isDefault ? `${slug}-encrypted.vcdiff` : `${slug}-${id}-encrypted.vcdiff`);

/**
 * A patch is beta when its patch_config.json says `"beta": true`. Without the
 * flag, a 0.x patch version counts as beta and 1.0 and up as a release, so set
 * `"beta": false` to release a 0.x patch or `"beta": true` to hold back a 1.x one.
 */
/** "alpha", "beta" or "stable". An explicit channel wins, then the beta flag, then 0.x = beta. */
function channelOf(cfg) {
  if (["alpha", "beta", "stable"].includes(cfg.channel)) return cfg.channel;
  if (typeof cfg.beta === "boolean") return cfg.beta ? "beta" : "stable";
  return /^v?0(\.|$)/i.test(String(cfg.patchVersion)) ? "beta" : "stable";
}

// An alpha is not a release either, so older readers of `beta` hold it back too.
function isBeta(cfg) {
  return channelOf(cfg) !== "stable";
}

const text = (v) => (typeof v === "string" && v.trim() ? v.trim() : null);

function sha256File(file) {
  return new Promise((resolve, reject) => {
    const h = createHash("sha256");
    createReadStream(file, { highWaterMark: 1 << 16 })
      .on("error", reject)
      .on("data", (c) => h.update(c))
      .on("end", () => resolve(h.digest("hex")));
  });
}

async function readJson(file) {
  return JSON.parse(await fs.readFile(file, "utf8"));
}

async function exists(p) {
  try {
    await fs.access(p);
    return true;
  } catch {
    return false;
  }
}

/** Scan Patches/ and build one manifest entry per folder. */
async function buildEntries() {
  if (!(await exists(PATCHES_DIR))) die(`no Patches/ directory at ${PATCHES_DIR}`);
  const dirents = await fs.readdir(PATCHES_DIR, { withFileTypes: true });
  const entries = [];
  const seen = new Map();

  const dirs = dirents.filter((d) => d.isDirectory()).sort((a, b) => a.name.localeCompare(b.name));
  for (const d of dirs) {
    const folder = path.join(PATCHES_DIR, d.name);
    const configPath = path.join(folder, "patch_config.json");
    if (!(await exists(configPath))) {
      console.warn(`warn: skipping "${d.name}" - no patch_config.json`);
      continue;
    }

    const cfg = await readJson(configPath);
    if (!cfg.packVersion || !cfg.patchVersion) {
      die(`"${d.name}": patch_config.json is missing packVersion or patchVersion`);
    }

    const slug = makeSlug(cfg.packVersion, cfg.patchVersion);
    if (seen.has(slug)) {
      die(`slug collision "${slug}": "${d.name}" and "${seen.get(slug)}" resolve to the same id`);
    }
    seen.set(slug, d.name);

    const patches = {};
    for (const variant of VARIANTS) {
      const file = path.join(folder, `${variant}.vcdiff`);
      if (!(await exists(file))) die(`"${d.name}": missing ${variant}.vcdiff`);
      const { size } = await fs.stat(file);
      if (size === 0) die(`"${d.name}": ${variant}.vcdiff is empty`);
      patches[variant] = {
        url: `${ASSET_BASE}/${slug}-${variant}.vcdiff`,
        sha256: await sha256File(file),
        size,
      };
    }

    const variants = variantsOf(d.name, cfg.marketplace_pack_stats);
    const pack_variants = [];
    for (const [i, v] of variants.entries()) {
      const isDefault = i === 0;
      const file = variantFile(v.id, isDefault);
      let asset;
      if (isDefault) {
        asset = { url: patches.encrypted.url, sha256: patches.encrypted.sha256, size: patches.encrypted.size };
      } else {
        const abs = path.join(folder, file);
        if (!(await exists(abs))) die(`"${d.name}": pack variant "${v.id}" has no ${file}`);
        const { size } = await fs.stat(abs);
        if (size === 0) die(`"${d.name}": ${file} is empty`);
        asset = { url: `${ASSET_BASE}/${variantAsset(slug, v.id, false)}`, sha256: await sha256File(abs), size };
      }
      pack_variants.push({ id: v.id, label: v.label, default: isDefault, files: v.files, dirs: v.dirs, file, encrypted: asset });
    }
    // A stray encrypted.<id>.vcdiff with no stats entry would never be used.
    const known = new Set(pack_variants.map((v) => v.file));
    for (const f of await fs.readdir(folder)) {
      if (/^encrypted\..+\.vcdiff$/.test(f) && !known.has(f)) {
        die(`"${d.name}": ${f} has no matching key in marketplace_pack_stats`);
      }
    }

    entries.push({
      slug,
      folder_name: d.name,
      packVersion: cfg.packVersion,
      patchVersion: cfg.patchVersion,
      beta: isBeta(cfg),
      channel: channelOf(cfg),
      // What changed and known issues, from the Patch Library pull request.
      notes: text(cfg.notes),
      creator: text(cfg.creator),
      // A hotpatch carries the RTX work of an older A&S version (basedOn) over to this one.
      hotpatch: cfg.hotpatch === true,
      basedOn: cfg.hotpatch === true && cfg.basedOn ? String(cfg.basedOn) : null,
      marketplace_pack_stats: cfg.marketplace_pack_stats ?? null,
      stats: flattenStats(cfg.marketplace_pack_stats),
      validation: cfg.validation ?? null,
      patches,
      // Every entry lists its variants, a single-variant patch too. patches.encrypted
      // is always the default variant, so older readers keep working unchanged.
      pack_variants,
    });
  }

  entries.sort((a, b) => a.slug.localeCompare(b.slug));
  return entries;
}

/** Every release asset an entry needs: [assetName, file in its folder, sha256, size]. */
function assetsOf(e) {
  const out = VARIANTS.map((v) => [`${e.slug}-${v}.vcdiff`, `${v}.vcdiff`, e.patches[v].sha256, e.patches[v].size]);
  for (const pv of e.pack_variants ?? []) {
    if (pv.default) continue;
    out.push([variantAsset(e.slug, pv.id, false), pv.file, pv.encrypted.sha256, pv.encrypted.size]);
  }
  return out;
}

function prevSha(prevEntry, assetName) {
  if (!prevEntry) return null;
  for (const [name, , sha] of assetsOf({ ...prevEntry, pack_variants: prevEntry.pack_variants ?? [] })) {
    if (name === assetName) return sha;
  }
  return null;
}

async function loadExisting() {
  if (!(await exists(MANIFEST))) return null;
  try {
    return await readJson(MANIFEST);
  } catch {
    return null;
  }
}

async function loadAssetNames() {
  const f = opt("--assets-file");
  if (!f) return null;
  if (!(await exists(f))) return new Set();
  const raw = await fs.readFile(f, "utf8");
  return new Set(raw.split(/\r?\n/).map((s) => s.trim()).filter(Boolean));
}

async function cmdCheck(entries, existing) {
  if (!existing) die("no patch_index.json to check");
  const byId = new Map(entries.map((e) => [e.slug, e]));
  const listed = existing.entries ?? [];
  let bad = 0;

  for (const want of listed) {
    const got = byId.get(want.slug);
    if (!got) {
      console.error(`MISSING  ${want.slug} - in manifest but no folder`);
      bad++;
      continue;
    }
    for (const v of VARIANTS) {
      const a = want.patches?.[v];
      const b = got.patches?.[v];
      if (!a || !b) {
        console.error(`MISSING  ${want.slug}/${v}`);
        bad++;
      } else if (a.sha256 !== b.sha256) {
        console.error(`SHA      ${want.slug}/${v}\n  manifest ${a.sha256}\n  file     ${b.sha256}`);
        bad++;
      } else if (a.size !== b.size) {
        console.error(`SIZE     ${want.slug}/${v} manifest ${a.size} file ${b.size}`);
        bad++;
      } else {
        console.log(`ok       ${want.slug}/${v}  ${b.sha256.slice(0, 12)}...  ${b.size}`);
      }
    }
    const wantPv = new Map((want.pack_variants ?? []).map((p) => [p.id, p]));
    for (const pv of got.pack_variants) {
      const w = wantPv.get(pv.id);
      if (!w) {
        console.error(`MISSING  ${want.slug}/variant ${pv.id}`);
        bad++;
      } else if (w.encrypted?.sha256 !== pv.encrypted.sha256 || w.files !== pv.files || w.dirs !== pv.dirs) {
        console.error(`VARIANT  ${want.slug}/${pv.id} differs from its folder`);
        bad++;
      } else if (!pv.default) {
        console.log(`ok       ${want.slug}/${pv.id}  ${pv.encrypted.sha256.slice(0, 12)}...  ${pv.encrypted.size}`);
      }
    }
    if (wantPv.size > got.pack_variants.length) {
      console.error(`EXTRA    ${want.slug} - manifest lists variants the folder does not have`);
      bad++;
    }
  }

  for (const e of entries) {
    if (!listed.some((x) => x.slug === e.slug)) {
      console.error(`UNLISTED ${e.slug} - folder present but not in manifest`);
      bad++;
    }
  }

  if (bad) die(`${bad} problem(s) found`);
  console.log(`\nAll ${entries.length} entries verified against their folders.`);
}

async function cmdListOrphans(entries) {
  const assets = await loadAssetNames();
  if (assets === null) die("--list-orphans requires --assets-file");
  const wanted = new Set(entries.flatMap((e) => assetsOf(e).map(([name]) => name)));
  for (const name of assets) {
    if (name.endsWith(".vcdiff") && !wanted.has(name)) console.log(name);
  }
}

async function cmdGenerate(entries, existing) {
  const assets = await loadAssetNames();
  const prev = new Map((existing?.entries ?? []).map((e) => [e.slug, e]));

  // Stage only what is new or changed: a normal push uploads two files, not 254 MB.
  await fs.rm(STAGING, { recursive: true, force: true });
  await fs.mkdir(STAGING, { recursive: true });

  let staged = 0;
  for (const e of entries) {
    for (const [assetName, file, sha, size] of assetsOf(e)) {
      const unchanged = prevSha(prev.get(e.slug), assetName) === sha;
      const uploaded = assets === null ? unchanged : assets.has(assetName);
      if (unchanged && uploaded) continue;
      await fs.copyFile(path.join(PATCHES_DIR, e.folder_name, file), path.join(STAGING, assetName));
      staged++;
      console.log(`staged   ${assetName}  (${size} bytes)`);
    }
  }

  // Keep `updated` stable when nothing changed, so CI does not make empty commits.
  const body = { schemaVersion: SCHEMA_VERSION, entries };
  const same =
    existing &&
    JSON.stringify({ schemaVersion: existing.schemaVersion, entries: existing.entries }) ===
      JSON.stringify(body);
  const manifest = {
    schemaVersion: SCHEMA_VERSION,
    updated: same ? existing.updated : new Date().toISOString(),
    entries,
  };

  await fs.writeFile(MANIFEST, JSON.stringify(manifest, null, 2) + "\n");
  console.log(`\n${entries.length} entries, ${staged} asset(s) staged, manifest ${same ? "unchanged" : "updated"}.`);
}

const entries = await buildEntries();
const existing = await loadExisting();
if (has("--check")) await cmdCheck(entries, existing);
else if (has("--list-orphans")) await cmdListOrphans(entries);
else await cmdGenerate(entries, existing);
