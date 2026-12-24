#!/usr/bin/env node
// Compares two pricing.json datasets and reports price increases above a threshold (default 50%).
// Usage:
//   node scripts/check-price-jumps.mjs --old <pricing.json> --new <pricing.json> [--threshold 50] [--date YYYY-MM-DD] [--report <file>]
// Exit codes: 0 = no increase above the threshold, 1 = at least one increase above the threshold, 2 = usage/read error.
// Compares, for every model + currency, the standard rates (input, output, cache_read) in effect on --date
// (default: today UTC), plus every later scheduled price row in the new dataset.
import { readFileSync, writeFileSync, appendFileSync } from "node:fs";

const args = process.argv.slice(2);
const opt = (k, d) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : d; };
const oldPath = opt("--old"), newPath = opt("--new");
const threshold = Number(opt("--threshold", "50"));
const date = opt("--date", process.env.LLM_API_COST_TODAY || new Date().toISOString().slice(0, 10));
const reportPath = opt("--report");
if (!oldPath || !newPath || !Number.isFinite(threshold)) {
  console.error("usage: check-price-jumps.mjs --old <pricing.json> --new <pricing.json> [--threshold 50] [--date YYYY-MM-DD] [--report <file>]");
  process.exit(2);
}
const load = (p) => { try { return JSON.parse(readFileSync(p, "utf8")); } catch (e) { console.error(`cannot read ${p}: ${e.message}`); process.exit(2); } };
const oldD = load(oldPath), newD = load(newPath);

const inEffect = (m, cur, d) => m.prices.find((p) => p.currency === cur && (!p.effective_from || p.effective_from <= d) && (!p.effective_until || d <= p.effective_until));
const oldModels = new Map(oldD.models.map((m) => [m.id, m]));
const FIELDS = ["input", "output", "cache_read"];

const jumps = [], decreases = [], other = [], added = [], removed = [];
for (const nm of newD.models) {
  const om = oldModels.get(nm.id);
  if (!om) { added.push(nm.id); continue; }
  for (const cur of nm.currencies) {
    const before = inEffect(om, cur, date);
    if (!before) { other.push(`${nm.id} (${cur}): no price in the old dataset on ${date}`); continue; }
    const targets = [];
    const now = inEffect(nm, cur, date);
    if (now) targets.push({ row: now, base: before, label: `in effect on ${date}` });
    // Scheduled rows are compared with the same scheduled row in the old dataset when it already had one,
    // so an announced future change is reported once (when it appears or changes), not on every run.
    for (const p of nm.prices) {
      if (!(p.currency === cur && p.effective_from && p.effective_from > date)) continue;
      const known = om.prices.find((q) => q.currency === cur && q.effective_from === p.effective_from);
      targets.push({ row: p, base: known || before, label: `scheduled from ${p.effective_from}${known ? " (already recorded before)" : " (newly recorded)"}` });
    }
    for (const t of targets) {
      for (const f of FIELDS) {
        const a = t.base[f], b = t.row[f];
        if (a == null || b == null || a === b) continue;
        if (a === 0) { other.push(`${nm.id} (${cur}) ${f}: ${a} -> ${b} (${t.label}); old price is 0, change not scored`); continue; }
        const pct = ((b - a) / a) * 100;
        const line = `${nm.id} (${cur}) ${f}: ${a} -> ${b} (${pct > 0 ? "+" : ""}${pct.toFixed(1)}%, ${t.label})`;
        if (pct > threshold) jumps.push(line); else if (pct < 0) decreases.push(line); else other.push(line);
      }
    }
  }
}
for (const om of oldD.models) if (!newD.models.some((m) => m.id === om.id)) removed.push(om.id);

const out = [];
out.push(`Price jump check: ${oldPath} -> ${newPath}, threshold +${threshold}%, prices as of ${date}`);
out.push(jumps.length ? `FAIL: ${jumps.length} price increase(s) above ${threshold}%:` : `OK: no price increase above ${threshold}%.`);
for (const j of jumps) out.push(`  ! ${j}`);
if (other.length) { out.push(`Other increases (at or below ${threshold}%):`); for (const x of other) out.push(`  - ${x}`); }
if (decreases.length) { out.push("Decreases:"); for (const x of decreases) out.push(`  - ${x}`); }
if (added.length) out.push(`Models added: ${added.join(", ")}`);
if (removed.length) out.push(`Models removed: ${removed.join(", ")}`);
const text = out.join("\n") + "\n";
process.stdout.write(text);
if (reportPath) writeFileSync(reportPath, text);
if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `jumps=${jumps.length}\n`);
process.exit(jumps.length ? 1 : 0);
