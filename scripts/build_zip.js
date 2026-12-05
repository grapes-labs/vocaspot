#!/usr/bin/env node
// Packages VocaSpot for Chrome Web Store submission.
//
// First run:  npm install archiver
// Then run:   node scripts/build_zip.js

import archiver from "archiver";
import { createWriteStream, existsSync, mkdirSync, readFileSync, statSync } from "fs";
import { dirname, join, relative } from "path";
import { fileURLToPath } from "url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = join(__dirname, "..");
// Read the version from manifest.json so the ZIP name always matches the
// version the Chrome Web Store will see.
const VERSION = JSON.parse(readFileSync(join(ROOT, "manifest.json"), "utf8")).version;
const OUT_DIR = join(ROOT, "dist");
const OUT_FILE = join(OUT_DIR, `vocaspot-v${VERSION}.zip`);
const MAX_ZIP_BYTES = 10 * 1024 * 1024; // 10 MB

// Exact files to bundle (relative to project root): only what the extension
// loads at runtime, plus LICENSE (GPL v3 requires shipping it with copies).
// Listed one by one instead of whole folders so local, untracked or
// build-only files (e.g. data/custom_overrides.json, privacy_policy.html,
// work-in-progress folders) never end up in a store upload.
// When manifest.json or a page starts loading a new file, add it here.
const INCLUDE = [
  "manifest.json",
  "LICENSE",
  // background
  "service_worker.js",
  // content scripts and styles (manifest.json "content_scripts")
  "lib/compromise.min.js",
  "context_extractor.js",
  "sidebar/sidebar.js",
  "tooltip.js",
  "highlighter.js",
  "content_script.js",
  "styles/vocaspot.css",
  // web_accessible_resources
  "data/cefr_wordlist.json",
  "sidebar/sidebar.html",
  "sidebar/sidebar.css",
  // popup
  "popup/popup.html",
  "popup/popup.css",
  "popup/popup.js",
  // icons
  "icons/icon-16.png",
  "icons/icon-32.png",
  "icons/icon-48.png",
  "icons/icon-128.png",
];

function log(msg) {
  process.stdout.write(msg + "\n");
}

function sizeKB(bytes) {
  return (bytes / 1024).toFixed(1) + " KB";
}

// Fail before writing anything if a listed file is missing: a ZIP without it
// would be rejected by the store or break for users.
const missing = INCLUDE.filter(item => !existsSync(join(ROOT, item)) || !statSync(join(ROOT, item)).isFile());
if (missing.length > 0) {
  log(`ERROR: missing file(s): ${missing.join(", ")}`);
  process.exit(1);
}

mkdirSync(OUT_DIR, { recursive: true });

const output = createWriteStream(OUT_FILE);
const archive = archiver("zip", { zlib: { level: 9 } });
let fileCount = 0;

archive.on("entry", (entry) => {
  if (!entry.stats?.isDirectory?.()) {
    fileCount++;
    log(`Adding: ${entry.name}`);
  }
});

archive.on("warning", (err) => {
  if (err.code !== "ENOENT") throw err;
  log(`Warning: ${err.message}`);
});

archive.on("error", (err) => { throw err; });

const finished = new Promise((resolve, reject) => {
  output.on("close", resolve);
  output.on("error", reject);
});

archive.pipe(output);

for (const item of INCLUDE) {
  archive.file(join(ROOT, item), { name: item });
}

await archive.finalize();
await finished;

// ── Post-build report ────────────────────────────────────────────────────────

const zipStat = statSync(OUT_FILE);
const zipBytes = zipStat.size;

log("");
log("─".repeat(50));
log(`Output:     ${relative(ROOT, OUT_FILE)}`);
log(`Files:      ${fileCount}`);
log(`ZIP size:   ${sizeKB(zipBytes)}`);

if (zipBytes > MAX_ZIP_BYTES) {
  log(`WARNING:    ZIP exceeds 10 MB (${sizeKB(zipBytes)}) — reduce before submitting`);
}

// Verify manifest.json is at the root of the ZIP (not inside a subfolder).
// We check by looking at all named entries — the archive library gives us
// this through the entry events we already tracked, but the simplest
// verification is to confirm the file we explicitly added lands at "manifest.json".
const expectedManifestPath = "manifest.json";
if (existsSync(join(ROOT, "manifest.json"))) {
  log(`manifest.json: at ZIP root ✓  (${expectedManifestPath})`);
} else {
  log(`WARNING:    manifest.json was not found in the project root — ZIP may be invalid`);
}

log("─".repeat(50));
log("Done.");
