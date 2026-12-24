#!/usr/bin/env node
// Refreshes the vendored price source of truth from mk-kilo/tokenhubsAi and rebuilds data/pricing.json.
// Usage: node scripts/sync-upstream.mjs [--from <file>]   (default: fetch from GitHub main)
import { readFileSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const URL_ = "https://raw.githubusercontent.com/mk-kilo/tokenhubsAi/main/data/prices.json";
const i = process.argv.indexOf("--from");
let text;
if (i >= 0) text = readFileSync(process.argv[i + 1], "utf8");
else {
  const res = await fetch(URL_);
  if (!res.ok) { console.error(`fetch failed: HTTP ${res.status} ${URL_}`); process.exit(2); }
  text = await res.text();
}
const d = JSON.parse(text);
if (d.schema_version !== 1 || !Array.isArray(d.models)) { console.error("unexpected upstream schema"); process.exit(2); }
writeFileSync(join(root, "data/upstream/prices.json"), text); // verbatim copy
execFileSync(process.execPath, [join(root, "scripts/build-pricing.mjs")], { stdio: "inherit" });
