import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { readFileSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { estimate, resolveModel, listModels } from "../src/core.js";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const bin = join(root, "bin/llm-api-cost-cli.js");
const env = { ...process.env, LLM_API_COST_TODAY: "2026-12-24" };
const run = (args, extraEnv = {}) => spawnSync(process.execPath, [bin, ...args], { encoding: "utf8", env: { ...env, ...extraEnv } });
const monthly = (out) => (out.match(/Monthly cost: ([¥$][\d,.]+)/) || [])[1];

// Reference values from the tokenhubs.dev calculator: 1500 in / 400 out, 500 requests/day, 0% cache, 30-day month.
const SITE = [
  ["gpt-6-luna", "$5.25"],
  ["claude-haiku-5-5", "$5.25"],
  ["deepseek-flash-offpeak", "$6.97"],
  ["openai/gpt-6.2-sol", "$105.00"],
  ["claude-sonnet-5-5", "$105.00"],
  ["claude-opus-5-5", "$210.00"],
  ["gemini-3.8-flash", "$39.38"],
];

for (const [model, expected] of SITE) {
  test(`matches tokenhubs.dev: ${model} = ${expected}/month`, () => {
    const r = run(["--model", model, "--in", "1500", "--out", "400", "--vol", "500", "--unit", "day", "--cache", "0"]);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(monthly(r.stdout), expected);
  });
}

test("defaults equal the example workload", () => {
  const r = run(["--model", "openai/gpt-6.2-sol"]);
  assert.equal(monthly(r.stdout), "$105.00");
  assert.match(r.stdout, /Web calculator: https:\/\/tokenhubs\.dev\/\?model=gpt-6\.2-sol&in=1500&out=400&vol=500&unit=day&cache=0&utm_source=cli$/m);
});

test("cache share 30% matches tokenhubs ($92.17 before fee)", () => {
  const j = JSON.parse(run(["--json", "--model", "gpt-6.2-sol", "--cache", "30"]).stdout);
  assert.equal(j.costs.subtotal.toFixed(2), "92.17");
});

test("--fee adds a percentage on top", () => {
  const j = JSON.parse(run(["--json", "--model", "openai/gpt-6.2-sol", "--in", "1500", "--out", "400", "--vol", "500", "--unit", "day", "--cache", "30", "--fee", "5"]).stdout);
  assert.equal(j.costs.fee_pct, 5);
  assert.ok(Math.abs(j.costs.fee - j.costs.subtotal * 0.05) < 1e-6);
  assert.ok(Math.abs(j.costs.monthly_total - j.costs.subtotal * 1.05) < 1e-6);
  assert.equal(j.costs.monthly_total.toFixed(2), "96.78");
  const plain = JSON.parse(run(["--json", "--model", "gpt-6.2-sol", "--fee", "0"]).stdout);
  assert.equal(plain.costs.monthly_total, 105);
});

test("unit=month counts the volume as monthly requests", () => {
  const j = JSON.parse(run(["--json", "--model", "gpt-6.2-sol", "--vol", "15000", "--unit", "month"]).stdout);
  assert.equal(j.costs.monthly_total, 105);
});

test("cache share is capped at 90% like tokenhubs.dev", () => {
  const a = estimate({ model: "gpt-6.2-sol", cache: 95, date: "2026-12-24" });
  const b = estimate({ model: "gpt-6.2-sol", cache: 90, date: "2026-12-24" });
  assert.equal(a.workload.cache_pct, 90);
  assert.equal(a.costs.monthly_total, b.costs.monthly_total);
});

test("Gemini 3.8 Flash switches price by --date", () => {
  const before = JSON.parse(run(["--json", "--model", "gemini-3.8-flash", "--date", "2026-12-31"]).stdout);
  const after = JSON.parse(run(["--json", "--model", "gemini-3.8-flash", "--date", "2027-01-01"]).stdout);
  assert.deepEqual(before.rates_per_mtok, { input: 0.75, output: 3.75, cache_read: 0.075 });
  assert.equal(before.price.effective_until, "2026-12-31");
  assert.deepEqual(after.rates_per_mtok, { input: 1.5, output: 7.5, cache_read: 0.15 });
  assert.equal(after.price.effective_from, "2027-01-01");
  assert.equal(before.costs.monthly_total.toFixed(2), "39.38");
  assert.equal(after.costs.monthly_total.toFixed(2), "78.75");
});

test("default date comes from today (UTC)", () => {
  const a = JSON.parse(run(["--json", "--model", "gemini-3.8-flash"], { LLM_API_COST_TODAY: "2027-02-01" }).stdout);
  assert.equal(a.pricing_date, "2027-02-01");
  assert.equal(a.rates_per_mtok.input, 1.5);
});

test("long-context tiers", () => {
  const haiku = estimate({ model: "claude-haiku-5-5", input: 150000, date: "2026-12-24" });
  assert.equal(haiku.tier, "long-context");
  assert.equal(haiku.rates_per_mtok.input, 0.5);
  assert.equal(haiku.rates_per_mtok.output, 2.5);
  assert.equal(estimate({ model: "claude-haiku-5-5", input: 100000, date: "2026-12-24" }).tier, "standard");
  const sol = estimate({ model: "gpt-6.2-sol", input: 300000, date: "2026-12-24" });
  assert.deepEqual(sol.rates_per_mtok, { input: 4, output: 15, cache_read: 0.2 });
  assert.equal(estimate({ model: "gpt-6.2-sol", input: 300000, tier: "standard", date: "2026-12-24" }).rates_per_mtok.input, 2);
  assert.equal(estimate({ model: "grok-4.7", input: 200000, date: "2026-12-24" }).tier, "long-context"); // "at or above" 200K
});

test("--batch applies the official Batch multiplier where listed", () => {
  const j = JSON.parse(run(["--json", "--model", "gpt-6.2-sol", "--batch"]).stdout);
  assert.equal(j.batch, true);
  assert.equal(j.costs.monthly_total, 52.5);
  assert.match(j.link, /&batch=1&utm_source=cli$/);
  const d = JSON.parse(run(["--json", "--model", "deepseek-flash-offpeak", "--batch"]).stdout);
  assert.equal(d.batch, false);
  assert.equal(d.costs.monthly_total.toFixed(2), "6.97");
});

test("model names: bare id, provider/id, site ids and aliases", () => {
  assert.equal(resolveModel("gpt-6.2-sol").model.id, "gpt-6.2-sol");
  assert.equal(resolveModel("anthropic/claude-sonnet-5-5").model.id, "claude-sonnet-5-5");
  assert.equal(resolveModel("deepseek-flash").model.id, "deepseek-flash-peak");
  assert.equal(resolveModel("deepseek/deepseek-flash-offpeak").model.id, "deepseek-flash-offpeak");
  const amb = resolveModel("deepseek-v4-flash");
  assert.equal(amb.model.id, "deepseek-flash-peak");
  assert.equal(amb.warnings.length, 1);
  assert.throws(() => resolveModel("no-such-model"), /unknown model/);
});

test("CNY-only models are priced in CNY; --currency selects CNY where listed", () => {
  const d = JSON.parse(run(["--json", "--model", "doubao-seed-2.1-pro"]).stdout);
  assert.equal(d.currency, "CNY");
  const q = JSON.parse(run(["--json", "--model", "qwen-flash", "--currency", "CNY"]).stdout);
  assert.equal(q.currency, "CNY");
  assert.equal(run(["--model", "gpt-6-luna", "--currency", "CNY"]).status, 1);
});

test("--list lists every model, text and JSON", () => {
  const t = run(["--list"]);
  assert.equal(t.status, 0);
  for (const m of listModels("2026-12-24")) assert.ok(t.stdout.includes(m.qualified_id), m.qualified_id);
  const j = JSON.parse(run(["--list", "--json", "--date", "2027-01-01"]).stdout);
  assert.equal(j.models.length, 33);
  assert.equal(j.models.find((m) => m.id === "gemini-3.8-flash").input, 1.5);
});

test("--all estimates every model", () => {
  const j = JSON.parse(run(["--all", "--json"]).stdout);
  assert.equal(j.estimates.length, 33);
});

test("invalid input exits non-zero with a message", () => {
  assert.equal(run([]).status, 2);
  assert.equal(run(["--model", "nope"]).status, 1);
  assert.equal(run(["--model", "gpt-6-luna", "--in", "abc"]).status, 1);
  assert.equal(run(["--model", "gpt-6-luna", "--unit", "week"]).status, 1);
  assert.equal(run(["--model", "gpt-6-luna", "--date", "2026-02-30"]).status, 1);
  assert.equal(run(["--model", "gpt-6-luna", "--bogus"]).status, 2);
  assert.equal(run(["--help"]).status, 0);
});

test("runs through npx-style bin (node bin) and prints version", () => {
  const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  assert.equal(run(["--version"]).stdout.trim(), pkg.version);
  assert.equal(pkg.bin["llm-api-cost-cli"], "bin/llm-api-cost-cli.js");
  assert.deepEqual(pkg.dependencies ?? {}, {});
});

test("normalized dataset has the documented fields", () => {
  const d = JSON.parse(readFileSync(join(root, "data/pricing.json"), "utf8"));
  assert.equal(d.days_per_month, 30);
  for (const m of d.models) {
    assert.ok(m.id && m.provider && m.qualified_id);
    for (const p of m.prices) {
      for (const k of ["currency", "input", "output", "cache_read", "cache_read_multiplier", "effective_from", "effective_until", "checked_at", "source_url"]) assert.ok(k in p, `${m.id} missing ${k}`);
    }
  }
});

test("price jump check: passes when nothing changed, fails above 50%", () => {
  const dir = mkdtempSync(join(tmpdir(), "jump-"));
  const orig = readFileSync(join(root, "data/pricing.json"), "utf8");
  const script = join(root, "scripts/check-price-jumps.mjs");
  const same = spawnSync(process.execPath, [script, "--old", join(root, "data/pricing.json"), "--new", join(root, "data/pricing.json"), "--date", "2026-12-24"], { encoding: "utf8" });
  assert.equal(same.status, 0, same.stdout);
  const d = JSON.parse(orig);
  d.models.find((m) => m.id === "gpt-6-luna").prices[0].input = 0.2; // +100%
  d.models.find((m) => m.id === "claude-opus-5-5").prices[0].output = 26; // +30%
  const changed = join(dir, "changed.json");
  writeFileSync(changed, JSON.stringify(d));
  const r = spawnSync(process.execPath, [script, "--old", join(root, "data/pricing.json"), "--new", changed, "--date", "2026-12-24"], { encoding: "utf8" });
  assert.equal(r.status, 1);
  assert.match(r.stdout, /gpt-6-luna \(USD\) input: 0\.1 -> 0\.2 \(\+100\.0%/);
  assert.doesNotMatch(r.stdout.split("Other increases")[0], /claude-opus/);
  const lenient = spawnSync(process.execPath, [script, "--old", join(root, "data/pricing.json"), "--new", changed, "--threshold", "150"], { encoding: "utf8" });
  assert.equal(lenient.status, 0);
});

test("generated dataset is up to date with its sources", () => {
  execFileSync(process.execPath, [join(root, "scripts/build-pricing.mjs"), "--check"], { encoding: "utf8" });
});
