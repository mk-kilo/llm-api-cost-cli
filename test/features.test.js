import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync, mkdtempSync, writeFileSync, mkdirSync, symlinkSync, chmodSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { estimateFileTokens } from "../src/files.js";
import { browserCommand } from "../src/cli.js";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const bin = join(root, "bin/llm-api-cost-cli.js");
const env = { ...process.env, LLM_API_COST_TODAY: "2026-12-24" };
const run = (args, extraEnv = {}) => spawnSync(process.execPath, [bin, ...args], { encoding: "utf8", env: { ...env, ...extraEnv } });
const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

// Fixture: a.txt 400 bytes, sub/b.txt 100 bytes, plus ignored .git and node_modules trees, a binary file and a symlink.
function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "lacc-files-"));
  writeFileSync(join(dir, "a.txt"), "a".repeat(400));
  mkdirSync(join(dir, "sub"));
  writeFileSync(join(dir, "sub", "b.txt"), "b".repeat(100));
  mkdirSync(join(dir, ".git"));
  writeFileSync(join(dir, ".git", "big"), "g".repeat(10000));
  mkdirSync(join(dir, "node_modules"));
  writeFileSync(join(dir, "node_modules", "dep.js"), "n".repeat(10000));
  writeFileSync(join(dir, "blob.bin"), Buffer.from([0x89, 0x50, 0x00, 0x01, 0x02]));
  symlinkSync(join(dir, "a.txt"), join(dir, "link.txt"));
  return dir;
}

// ---------- 1. local file / directory token estimation ----------

test("--file on a single file estimates input tokens at ~4 bytes/token and defaults --vol to 1", () => {
  const dir = fixture();
  const r = run(["--model", "gpt-6.2-sol", "--file", join(dir, "a.txt")]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /File estimate: .*a\.txt \(file\), 1 file\(s\), 400 bytes -> ~100 input tokens \(rough heuristic: ~4 bytes\/token\)/);
  assert.match(r.stdout, /100 in \+ 400 out tokens per request, 1 requests\/day/);
  assert.match(r.stdout, /rough estimate from file size/);
  // 1 request/day x 30 days x (100 x $2 + 400 x $10) / 1M = $0.126 -> $0.13
  assert.match(r.stdout, /Monthly cost: \$0\.13/);
  assert.match(r.stdout, /Web calculator: https:\/\/tokenhubs\.dev\/\?model=gpt-6\.2-sol&in=100&out=400&vol=1&unit=day&cache=0&utm_source=cli/);
});

test("--file on a directory sums files and skips .git, node_modules, binary files and symlinks", () => {
  const dir = fixture();
  const f = estimateFileTokens(dir);
  assert.equal(f.kind, "directory");
  assert.equal(f.files, 2);
  assert.equal(f.bytes, 500);
  assert.equal(f.estimated_input_tokens, 125);
  assert.equal(f.skipped_binary, 1);
  assert.equal(f.skipped_dirs, 2);
  assert.equal(f.skipped_other, 1);
  const j = JSON.parse(run(["--json", "--model", "gpt-6.2-sol", "--file", dir]).stdout);
  assert.equal(j.workload.input_tokens_per_request, 125);
  assert.equal(j.workload.volume, 1);
  assert.equal(j.file_estimate.bytes, 500);
  assert.match(j.file_estimate.note, /rough heuristic/);
});

test("positional path works with and without the estimate/calc command", () => {
  const dir = fixture();
  const file = join(dir, "a.txt");
  for (const args of [["--model", "gpt-6.2-sol", file], ["estimate", file, "--model", "gpt-6.2-sol"], ["calc", "--model", "gpt-6.2-sol", file]]) {
    const j = JSON.parse(run(["--json", ...args]).stdout);
    assert.equal(j.workload.input_tokens_per_request, 100, args.join(" "));
    assert.equal(j.file_estimate.path, file);
  }
});

test("--file keeps an explicit --vol and works with --all and pricing options", () => {
  const dir = fixture();
  const j = JSON.parse(run(["--json", "--model", "gpt-6.2-sol", "--file", join(dir, "a.txt"), "--vol", "10", "--batch", "--fee", "5"]).stdout);
  assert.equal(j.workload.volume, 10);
  assert.equal(j.batch, true);
  assert.equal(j.costs.fee_pct, 5);
  // 300 requests x (100 x $1 + 400 x $5) / 1M = $0.63 subtotal, +5% fee
  assert.ok(Math.abs(j.costs.subtotal - 0.63) < 1e-9);
  assert.ok(Math.abs(j.costs.monthly_total - 0.6615) < 1e-9);
  const all = JSON.parse(run(["--all", "--json", "--file", dir]).stdout);
  assert.equal(all.estimates.length, 33);
  assert.equal(all.file_estimate.estimated_input_tokens, 125);
  assert.ok(all.estimates.every((e) => e.workload.input_tokens_per_request === 125 && e.workload.volume === 1));
  const text = run(["--all", "--file", dir]).stdout;
  assert.match(text, /^File estimate: .*rough heuristic: ~4 bytes\/token/m);
});

test("file estimation errors: missing path, --in conflict, path given twice, symlink", () => {
  const dir = fixture();
  const missing = run(["--model", "gpt-6.2-sol", "--file", join(dir, "nope.txt")]);
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /path not found/);
  const conflict = run(["--model", "gpt-6.2-sol", "--file", join(dir, "a.txt"), "--in", "50"]);
  assert.equal(conflict.status, 1);
  assert.match(conflict.stderr, /--in cannot be combined/);
  const twice = run(["--model", "gpt-6.2-sol", "--file", join(dir, "a.txt"), dir]);
  assert.equal(twice.status, 1);
  assert.match(twice.stderr, /give the path once/);
  const link = run(["--model", "gpt-6.2-sol", "--file", join(dir, "link.txt")]);
  assert.equal(link.status, 1);
  assert.match(link.stderr, /symbolic link/);
});

test("empty file estimates 0 input tokens", () => {
  const dir = mkdtempSync(join(tmpdir(), "lacc-empty-"));
  writeFileSync(join(dir, "empty.txt"), "");
  assert.equal(estimateFileTokens(join(dir, "empty.txt")).estimated_input_tokens, 0);
  const r = run(["--model", "gpt-6.2-sol", "--file", join(dir, "empty.txt"), "--out", "0"]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /Monthly cost: \$0\.00/);
});

// ---------- 2. open subcommand ----------

test("open --print-only prints the pre-filled tokenhubs.dev link and does not launch a browser", () => {
  const fake = mkdtempSync(join(tmpdir(), "lacc-nobrowser-"));
  const marker = join(fake, "called");
  for (const name of ["xdg-open", "open"]) {
    writeFileSync(join(fake, name), `#!/bin/sh\necho "$@" >> "${marker}"\n`);
    chmodSync(join(fake, name), 0o755);
  }
  const pathEnv = { PATH: fake + ":" + process.env.PATH };
  for (const flag of ["--print-only", "--no-open"]) {
    const r = run(["open", "--model", "openai/gpt-6.2-sol", "--in", "2000", "--out", "500", "--vol", "1000", "--unit", "month", "--cache", "20", flag], pathEnv);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout.trim(), "https://tokenhubs.dev/?model=gpt-6.2-sol&in=2000&out=500&vol=1000&unit=month&cache=20&utm_source=cli");
  }
  sleep(300);
  assert.equal(existsSync(marker), false, "browser opener must not run with --print-only/--no-open");
});

test("open accepts a positional model id, --batch and --tier, and --json", () => {
  const r = run(["open", "gpt-6.2-sol", "--batch", "--tier", "long", "--print-only"]);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout.trim(), "https://tokenhubs.dev/?model=gpt-6.2-sol&in=1500&out=400&vol=500&unit=day&cache=0&batch=1&tier=long&utm_source=cli");
  const j = JSON.parse(run(["open", "--model", "deepseek-flash-offpeak", "--print-only", "--json"]).stdout);
  assert.equal(j.model, "deepseek-flash-offpeak");
  assert.equal(j.print_only, true);
  assert.equal(j.opened, false);
  assert.equal(j.url, "https://tokenhubs.dev/?model=deepseek-flash-offpeak&in=1500&out=400&vol=500&unit=day&cache=0&utm_source=cli");
});

test("open launches the platform browser opener with the link", { skip: process.platform === "win32" }, () => {
  const fake = mkdtempSync(join(tmpdir(), "lacc-browser-"));
  const marker = join(fake, "called");
  const name = process.platform === "darwin" ? "open" : "xdg-open";
  writeFileSync(join(fake, name), `#!/bin/sh\necho "$@" >> "${marker}"\n`);
  chmodSync(join(fake, name), 0o755);
  const r = run(["open", "--model", "gpt-6-luna"], { PATH: fake + ":" + process.env.PATH });
  assert.equal(r.status, 0, r.stderr);
  const url = "https://tokenhubs.dev/?model=gpt-6-luna&in=1500&out=400&vol=500&unit=day&cache=0&utm_source=cli";
  assert.equal(r.stdout.trim(), url);
  for (let i = 0; i < 40 && !existsSync(marker); i++) sleep(50);
  assert.equal(readFileSync(marker, "utf8").trim(), url);
});

test("browser command per platform", () => {
  assert.deepEqual(browserCommand("darwin"), ["open"]);
  assert.deepEqual(browserCommand("win32"), ["cmd", "/c", "start", ""]);
  assert.deepEqual(browserCommand("linux"), ["xdg-open"]);
});

test("open errors: no model, unknown model, bad numbers, --file", () => {
  assert.equal(run(["open", "--print-only"]).status, 1);
  assert.match(run(["open", "--print-only"]).stderr, /open needs a model/);
  assert.equal(run(["open", "nope", "--print-only"]).status, 1);
  assert.equal(run(["open", "--model", "gpt-6-luna", "--in", "abc", "--print-only"]).status, 1);
  assert.equal(run(["open", "--model", "gpt-6-luna", "gpt-6-luna", "--print-only"]).status, 1);
  const f = run(["open", "--model", "gpt-6-luna", "--file", ".", "--print-only"]);
  assert.equal(f.status, 1);
  assert.match(f.stderr, /--file is not supported with open/);
});

// ---------- 3. pre-filled tokenhubs.dev link ----------

// Replays the parameter handling of the tokenhubs.dev homepage (applyModelParam) for the keys it reads.
function siteParses(url) {
  const p = new URL(url).searchParams;
  const num = (raw) => (raw != null && /^\d+(?:\.\d+)?$/.test(raw.trim()) ? Number(raw.trim()) : null);
  const out = {};
  if (p.get("model")) out.model = p.get("model").trim().toLowerCase();
  for (const k of ["in", "out", "vol"]) if (num(p.get(k)) != null) out[k] = num(p.get(k));
  const unit = (p.get("unit") || "").trim().toLowerCase();
  if (unit === "day" || unit === "month") out.unit = unit;
  const cache = num(p.get("cache"));
  if (cache != null && cache <= 90) out.cache = Math.min(90, Math.round(cache / 5) * 5);
  if (p.get("batch") === "1") out.batch = true;
  const tier = (p.get("tier") || "").trim().toLowerCase();
  if (tier === "long" || tier === "standard") out.tier = tier;
  return out;
}

test("links carry utm_source=cli and the site-parsed parameters restore the workload", () => {
  const cases = [
    [["--model", "gpt-6.2-sol"], { model: "gpt-6.2-sol", in: 1500, out: 400, vol: 500, unit: "day", cache: 0 }],
    [["--model", "openai/gpt-6.2-sol", "--in", "300000", "--vol", "20", "--unit", "month", "--cache", "35", "--batch"], { model: "gpt-6.2-sol", in: 300000, out: 400, vol: 20, unit: "month", cache: 35, batch: true }],
    [["--model", "claude-haiku-5-5", "--tier", "standard"], { model: "claude-haiku-5-5", in: 1500, out: 400, vol: 500, unit: "day", cache: 0, tier: "standard" }],
  ];
  for (const [args, expected] of cases) {
    const j = JSON.parse(run(["--json", ...args]).stdout);
    assert.equal(j.url, j.link);
    const u = new URL(j.url);
    assert.equal(u.origin + u.pathname, "https://tokenhubs.dev/");
    assert.equal(u.searchParams.get("utm_source"), "cli");
    assert.deepEqual(siteParses(j.url), expected, args.join(" "));
    const withUtm = siteParses(j.url);
    u.searchParams.delete("utm_source");
    assert.deepEqual(withUtm, siteParses(u.toString()), "utm_source=cli must not change what the site restores");
    const text = run(args).stdout.trimEnd().split("\n");
    assert.ok(text.some((l) => l === `Web calculator: ${j.url}`), text.join("\n"));
  }
});

test("--all ends with a pre-filled link for the cheapest model", () => {
  const t = run(["--all"]).stdout.trimEnd().split("\n");
  assert.match(t[t.length - 1], /^Web calculator \(cheapest, .+\): https:\/\/tokenhubs\.dev\/\?model=[^&]+&in=1500&out=400&vol=500&unit=day&cache=0&utm_source=cli$/);
});

// ---------- 4. strict schema validator ----------

const validator = join(root, "scripts/validate-schema.mjs");
const validate = (file) => spawnSync(process.execPath, [validator, ...(file ? [file] : [])], { encoding: "utf8", cwd: root });
function mutated(fn) {
  const d = JSON.parse(readFileSync(join(root, "data/pricing.json"), "utf8"));
  fn(d);
  const f = join(mkdtempSync(join(tmpdir(), "lacc-schema-")), "pricing.json");
  writeFileSync(f, JSON.stringify(d));
  return f;
}

test("schema validator passes on the committed dataset (default path and explicit path)", () => {
  for (const f of [undefined, "data/pricing.json"]) {
    const r = validate(f);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /Models: 33/);
    assert.match(r.stdout, /Schema validation passed\./);
  }
});

const BAD = [
  ["missing top-level field", (d) => { delete d.days_per_month; }, /missing top-level field: "days_per_month"/],
  ["empty models", (d) => { d.models = []; }, /"models" must be a non-empty array/],
  ["non-ISO checked_at", (d) => { d.models[0].prices[0].checked_at = "01/12/2026"; }, /checked_at must be YYYY-MM-DD/],
  ["impossible calendar date", (d) => { d.models[0].prices[0].checked_at = "2026-02-30"; }, /checked_at must be YYYY-MM-DD/],
  ["bad effective date", (d) => { d.models[0].prices[0].effective_until = "2027-13-01"; }, /effective_until must be YYYY-MM-DD or null/],
  ["non-ISO top-level date", (d) => { d.newest_checked_at = "Dec 13"; }, /newest_checked_at must be YYYY-MM-DD/],
  ["non-http source_url", (d) => { d.models[0].prices[0].source_url = "ftp://example.com/prices"; }, /source_url must be a valid http\(s\) URL/],
  ["malformed source_url", (d) => { d.models[0].prices[0].source_url = "not a url"; }, /source_url must be a valid http\(s\) URL/],
  ["missing source_url", (d) => { delete d.models[0].prices[0].source_url; }, /source_url must be a valid http\(s\) URL/],
  ["negative price", (d) => { d.models[0].prices[0].input = -1; }, /input must be a non-negative finite number/],
  ["string price", (d) => { d.models[0].prices[0].output = "10"; }, /output must be a non-negative finite number/],
  ["null input price", (d) => { d.models[0].prices[0].input = null; }, /input must be a non-negative finite number/],
  ["negative cache_read", (d) => { d.models[0].prices[0].cache_read = -0.1; }, /cache_read must be a non-negative finite number or null/],
  ["duplicate model id", (d) => { d.models[1].id = d.models[0].id; }, /\.id is duplicated/],
  ["duplicate qualified id", (d) => { d.models[1].qualified_id = d.models[0].qualified_id.toUpperCase(); }, /qualified_id is duplicated/],
  ["bad batch multiplier", (d) => { d.models[0].batch_multiplier = 0; }, /batch_multiplier must be a positive finite number or null/],
  ["bad long-context tier", (d) => { d.models[0].long_context.threshold_input_tokens = -5; }, /threshold_input_tokens must be a positive finite number/],
  ["overlapping periods", (d) => { const g = d.models.find((m) => m.id === "gemini-3.8-flash"); g.prices[0].effective_until = "2027-01-05"; }, /overlap/],
  ["gap between periods", (d) => { const g = d.models.find((m) => m.id === "gemini-3.8-flash"); g.prices[1].effective_from = "2027-01-03"; }, /gap between/],
  ["unknown currency", (d) => { d.models[0].prices[0].currency = "EUR"; }, /currency must be USD or CNY/],
];

for (const [name, fn, re] of BAD) {
  test(`schema validator rejects: ${name}`, () => {
    const r = validate(mutated(fn));
    assert.equal(r.status, 1, r.stdout + r.stderr);
    assert.match(r.stderr, re);
  });
}

test("schema validator reports invalid JSON and missing files", () => {
  const f = join(mkdtempSync(join(tmpdir(), "lacc-schema-")), "broken.json");
  writeFileSync(f, "{ nope");
  const bad = validate(f);
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /invalid JSON/);
  const missing = validate(f + ".missing");
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /file not found/);
});

test("null cache_read stays valid (models without a published cache-read price)", () => {
  const r = validate(mutated((d) => { d.models[0].prices[0].cache_read = null; d.models[0].prices[0].cache_read_multiplier = null; }));
  assert.equal(r.status, 0, r.stderr);
});
