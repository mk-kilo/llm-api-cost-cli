#!/usr/bin/env node
/**
 * Zero-dependency schema validator for data/pricing.json (llm-api-cost-cli).
 * Usage: node scripts/validate-schema.mjs [path/to/pricing.json]
 *
 * Checks, among others:
 *   - required top-level fields (schema_version, unit, days_per_month, oldest/newest_checked_at, models)
 *   - ISO dates (YYYY-MM-DD, real calendar dates) for checked_at and effective_from/effective_until
 *   - source_url is a valid http(s) URL
 *   - prices are non-negative finite numbers (cache_read may be null)
 *   - model ids and qualified ids are unique
 *   - price periods of one model/currency do not overlap and leave no gap
 * Exits 1 when any error is found.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const targetPath = path.resolve(process.argv[2] || path.join(root, "data/pricing.json"));

const errors = [];
const warnings = [];
const CURRENCIES = new Set(["USD", "CNY"]);
const PERIODS = new Set([null, "peak", "offpeak"]);

const isNonNegNumber = (v) => typeof v === "number" && Number.isFinite(v) && v >= 0;
const isPosNumber = (v) => typeof v === "number" && Number.isFinite(v) && v > 0;
const isNonEmptyString = (v) => typeof v === "string" && v.trim() !== "";
const isIsoDate = (v) =>
  typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v) && !Number.isNaN(Date.parse(v + "T00:00:00Z")) &&
  new Date(v + "T00:00:00Z").toISOString().slice(0, 10) === v;
const isIsoDateOrNull = (v) => v === null || isIsoDate(v);
const isHttpUrl = (v) => {
  if (typeof v !== "string") return false;
  try { const u = new URL(v); return (u.protocol === "https:" || u.protocol === "http:") && !!u.hostname; } catch { return false; }
};
const isPlainObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

function checkDate(v, ctx, { nullable = false } = {}) {
  if (!(nullable ? isIsoDateOrNull(v) : isIsoDate(v))) errors.push(`${ctx} must be ${nullable ? "YYYY-MM-DD or null" : "YYYY-MM-DD"}, got: ${JSON.stringify(v)}`);
}

function validatePrice(p, ctx, model) {
  if (!isPlainObject(p)) { errors.push(`${ctx} must be an object`); return; }
  if (!CURRENCIES.has(p.currency)) errors.push(`${ctx}.currency must be USD or CNY, got: ${JSON.stringify(p.currency)}`);
  else if (Array.isArray(model.currencies) && !model.currencies.includes(p.currency)) errors.push(`${ctx}.currency ${p.currency} is not listed in currencies`);
  for (const f of ["input", "output"]) {
    if (!isNonNegNumber(p[f])) errors.push(`${ctx}.${f} must be a non-negative finite number, got: ${JSON.stringify(p[f])}`);
  }
  if (p.cache_read !== null && !isNonNegNumber(p.cache_read)) errors.push(`${ctx}.cache_read must be a non-negative finite number or null, got: ${JSON.stringify(p.cache_read)}`);
  if (p.cache_read_multiplier !== null && p.cache_read_multiplier !== undefined && !isNonNegNumber(p.cache_read_multiplier)) {
    errors.push(`${ctx}.cache_read_multiplier must be a non-negative finite number or null`);
  } else if (isNonNegNumber(p.cache_read) && isPosNumber(p.input) && isNonNegNumber(p.cache_read_multiplier)) {
    const expected = p.cache_read / p.input;
    if (Math.abs(expected - p.cache_read_multiplier) > 1e-6) warnings.push(`${ctx}.cache_read_multiplier ${p.cache_read_multiplier} differs from cache_read / input (${expected.toFixed(6)})`);
  }
  checkDate(p.effective_from, `${ctx}.effective_from`, { nullable: true });
  checkDate(p.effective_until, `${ctx}.effective_until`, { nullable: true });
  if (isIsoDate(p.effective_from) && isIsoDate(p.effective_until) && p.effective_from > p.effective_until) {
    errors.push(`${ctx}: effective_from ${p.effective_from} is after effective_until ${p.effective_until}`);
  }
  checkDate(p.checked_at, `${ctx}.checked_at`);
  if (!isHttpUrl(p.source_url)) errors.push(`${ctx}.source_url must be a valid http(s) URL, got: ${JSON.stringify(p.source_url)}`);
  if (p.source_type !== undefined && !isNonEmptyString(p.source_type)) errors.push(`${ctx}.source_type must be a non-empty string`);
}

function nextDay(d) {
  return new Date(Date.parse(d + "T00:00:00Z") + 86400000).toISOString().slice(0, 10);
}

/** Rows of the same currency must tile the timeline without overlaps or gaps. */
function checkPeriods(prices, ctx) {
  const byCur = new Map();
  prices.forEach((p, i) => { if (isPlainObject(p)) { if (!byCur.has(p.currency)) byCur.set(p.currency, []); byCur.get(p.currency).push([p, i]); } });
  for (const [cur, rows] of byCur) {
    const sorted = rows.slice().sort(([a], [b]) => String(a.effective_from || "").localeCompare(String(b.effective_from || "")));
    for (let k = 1; k < sorted.length; k++) {
      const [prev, pi] = sorted[k - 1];
      const [cur_, ci] = sorted[k];
      const prevEnd = prev.effective_until;
      const start = cur_.effective_from;
      if (prevEnd === null || prevEnd === undefined) { errors.push(`${ctx}: ${cur} price rows [${pi}] and [${ci}] overlap (row [${pi}] has no effective_until)`); continue; }
      if (!isIsoDate(prevEnd) || (start != null && !isIsoDate(start))) continue;
      if (start == null) { errors.push(`${ctx}: ${cur} price row [${ci}] has no effective_from but follows another row`); continue; }
      if (start <= prevEnd) errors.push(`${ctx}: ${cur} price rows [${pi}] and [${ci}] overlap (${start} <= ${prevEnd})`);
      else if (start !== nextDay(prevEnd)) errors.push(`${ctx}: gap between ${cur} price rows [${pi}] (until ${prevEnd}) and [${ci}] (from ${start})`);
    }
  }
}

function validateModel(m, idx, seen) {
  const ctx = `models[${idx}]`;
  if (!isPlainObject(m)) { errors.push(`${ctx} must be an object`); return; }
  for (const f of ["id", "name", "provider", "qualified_id"]) {
    if (!isNonEmptyString(m[f])) errors.push(`${ctx}.${f} must be a non-empty string`);
  }
  for (const f of ["id", "qualified_id"]) {
    if (!isNonEmptyString(m[f])) continue;
    const key = f + ":" + m[f].toLowerCase();
    if (seen.has(key)) errors.push(`${ctx}.${f} is duplicated: "${m[f]}"`);
    else seen.add(key);
  }
  if (isNonEmptyString(m.qualified_id) && !m.qualified_id.includes("/")) errors.push(`${ctx}.qualified_id must look like "<provider>/<id>", got: ${m.qualified_id}`);
  if (m.aliases !== undefined && !(Array.isArray(m.aliases) && m.aliases.every(isNonEmptyString))) errors.push(`${ctx}.aliases must be an array of non-empty strings`);
  if (m.period !== undefined && !PERIODS.has(m.period)) errors.push(`${ctx}.period must be null, "peak" or "offpeak"`);
  if (!CURRENCIES.has(m.default_currency)) errors.push(`${ctx}.default_currency must be USD or CNY`);
  if (!(Array.isArray(m.currencies) && m.currencies.length && m.currencies.every((c) => CURRENCIES.has(c)))) errors.push(`${ctx}.currencies must be a non-empty array of USD/CNY`);
  else if (!m.currencies.includes(m.default_currency)) errors.push(`${ctx}.default_currency ${m.default_currency} is not in currencies`);
  if (m.batch_multiplier !== null && m.batch_multiplier !== undefined && !isPosNumber(m.batch_multiplier)) errors.push(`${ctx}.batch_multiplier must be a positive finite number or null`);

  if (m.long_context !== null && m.long_context !== undefined) {
    const L = m.long_context;
    const lc = `${ctx}.long_context`;
    if (!isPlainObject(L)) errors.push(`${lc} must be an object or null`);
    else {
      if (!isPosNumber(L.threshold_input_tokens)) errors.push(`${lc}.threshold_input_tokens must be a positive finite number`);
      if (typeof L.inclusive !== "boolean") errors.push(`${lc}.inclusive must be true or false`);
      for (const f of ["input", "output"]) if (!isNonNegNumber(L[f])) errors.push(`${lc}.${f} must be a non-negative finite number`);
      if (L.cache_read !== null && L.cache_read !== undefined && !isNonNegNumber(L.cache_read)) errors.push(`${lc}.cache_read must be a non-negative finite number or null`);
    }
  }

  if (!(Array.isArray(m.prices) && m.prices.length)) { errors.push(`${ctx}.prices must be a non-empty array`); return; }
  m.prices.forEach((p, i) => validatePrice(p, `${ctx}.prices[${i}]`, m));
  if (Array.isArray(m.currencies)) {
    for (const c of m.currencies) if (!m.prices.some((p) => isPlainObject(p) && p.currency === c)) errors.push(`${ctx}: currency ${c} is listed but has no price row`);
  }
  checkPeriods(m.prices, ctx);
}

export function validate(data) {
  errors.length = 0;
  warnings.length = 0;
  if (!isPlainObject(data)) { errors.push("top level must be a JSON object"); return { errors: [...errors], warnings: [...warnings], models: 0 }; }
  for (const key of ["schema_version", "unit", "days_per_month", "oldest_checked_at", "newest_checked_at", "models"]) {
    if (!(key in data)) errors.push(`missing top-level field: "${key}"`);
  }
  if ("schema_version" in data && !(Number.isInteger(data.schema_version) && data.schema_version >= 1)) errors.push(`schema_version must be a positive integer, got: ${JSON.stringify(data.schema_version)}`);
  if ("unit" in data && !isNonEmptyString(data.unit)) errors.push("unit must be a non-empty string");
  if ("days_per_month" in data && !isPosNumber(data.days_per_month)) errors.push(`days_per_month must be a positive finite number, got: ${JSON.stringify(data.days_per_month)}`);
  if ("oldest_checked_at" in data) checkDate(data.oldest_checked_at, "oldest_checked_at");
  if ("newest_checked_at" in data) checkDate(data.newest_checked_at, "newest_checked_at");
  if (isIsoDate(data.oldest_checked_at) && isIsoDate(data.newest_checked_at) && data.oldest_checked_at > data.newest_checked_at) errors.push("oldest_checked_at is after newest_checked_at");
  if (data.generated_from !== undefined) {
    if (!isPlainObject(data.generated_from)) errors.push("generated_from must be an object");
    else for (const [k, v] of Object.entries(data.generated_from)) if (/^https?:/i.test(String(v)) && !isHttpUrl(String(v).split(" ")[0])) errors.push(`generated_from.${k} must start with a valid http(s) URL`);
  }

  const seen = new Set();
  let count = 0;
  if (Array.isArray(data.models) && data.models.length) {
    data.models.forEach((m, i) => validateModel(m, i, seen));
    count = data.models.length;
    // checked_at range should match the recorded oldest/newest dates
    const checked = data.models.flatMap((m) => (isPlainObject(m) && Array.isArray(m.prices) ? m.prices : [])).map((p) => p && p.checked_at).filter(isIsoDate).sort();
    if (checked.length && isIsoDate(data.oldest_checked_at) && checked[0] !== data.oldest_checked_at) warnings.push(`oldest_checked_at ${data.oldest_checked_at} differs from the earliest checked_at ${checked[0]}`);
    if (checked.length && isIsoDate(data.newest_checked_at) && checked[checked.length - 1] !== data.newest_checked_at) warnings.push(`newest_checked_at ${data.newest_checked_at} differs from the latest checked_at ${checked[checked.length - 1]}`);
  } else if ("models" in data) {
    errors.push('"models" must be a non-empty array');
  }
  return { errors: [...errors], warnings: [...warnings], models: count };
}

function main() {
  if (!fs.existsSync(targetPath)) { console.error(`Error: file not found: ${targetPath}`); process.exit(1); }
  let data;
  try { data = JSON.parse(fs.readFileSync(targetPath, "utf8")); } catch (err) { console.error(`Error: invalid JSON in ${targetPath}: ${err.message}`); process.exit(1); }
  const r = validate(data);
  console.log(`Validated: ${targetPath}`);
  console.log(`Models: ${r.models}`);
  if (r.warnings.length) {
    console.log(`\nWarnings (${r.warnings.length}):`);
    r.warnings.forEach((w) => console.log(`  - ${w}`));
  }
  if (r.errors.length) {
    console.error(`\nErrors (${r.errors.length}):`);
    r.errors.forEach((e) => console.error(`  - ${e}`));
    process.exit(1);
  }
  console.log("\nSchema validation passed.");
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
