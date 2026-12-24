#!/usr/bin/env node
// Builds data/pricing.json (the normalized dataset shipped in the npm package) from:
//   data/upstream/prices.json  - vendored copy of mk-kilo/tokenhubsAi data/prices.json (the price source of truth)
//   data/site-rules.json       - Batch multipliers and long-context tiers from the tokenhubs.dev calculator
//   data/schedule.json         - announced price changes with effective dates (e.g. Gemini 3.8 Flash on 2027-01-01)
// Usage: node scripts/build-pricing.mjs [--check]   (--check: exit 1 if data/pricing.json is out of date)
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const read = (p) => JSON.parse(readFileSync(join(root, p), "utf8"));

const up = read("data/upstream/prices.json");
const site = read("data/site-rules.json");
const sched = read("data/schedule.json");

const PREFIX = {
  "OpenAI": "openai", "Anthropic": "anthropic", "Google Gemini": "google", "DeepSeek": "deepseek", "xAI": "xai",
  "Z.ai": "zai", "Moonshot AI": "moonshotai", "Alibaba Qwen": "qwen", "Volcengine": "volcengine",
};
const slug = (provider) => PREFIX[provider] || provider.toLowerCase().replace(/[^a-z0-9]+/g, "-");

function dayBefore(d) {
  const t = new Date(d + "T00:00:00Z");
  t.setUTCDate(t.getUTCDate() - 1);
  return t.toISOString().slice(0, 10);
}

const models = [];
for (const m of up.models) {
  const periods = m.periods && m.periods.length ? m.periods : [null];
  for (const period of periods) {
    const siteId = period ? m.site_ids[period] : (m.site_ids.default || Object.values(m.site_ids)[0]);
    const rule = site.rules[siteId] || {};
    const rows = [];
    for (const p of m.prices.filter((p) => (p.period || null) === period)) {
      const changes = sched.changes
        .filter((c) => c.model === m.id && c.currency === p.currency && (c.period || null) === period)
        .sort((a, b) => a.effective_from.localeCompare(b.effective_from));
      const mk = (input, output, cache_read, from, until, src) => ({
        currency: p.currency,
        input, output, cache_read,
        cache_read_multiplier: cache_read == null || !input ? null : Math.round((cache_read / input) * 1e6) / 1e6,
        effective_from: from,
        effective_until: until,
        checked_at: src.checked_at || p.checked_at,
        source_url: src.source_url || p.source_url,
        source_type: p.source_type,
        note: src.note ?? p.note ?? null,
      });
      let from = null;
      let cur = { input: p.input, output: p.output, cache_read: p.cache_read ?? null };
      let src = p;
      for (const c of changes) {
        rows.push(mk(cur.input, cur.output, cur.cache_read, from, dayBefore(c.effective_from), src));
        from = c.effective_from;
        cur = { input: c.input, output: c.output, cache_read: c.cache_read ?? null };
        src = c;
      }
      rows.push(mk(cur.input, cur.output, cur.cache_read, from, null, src));
    }
    // Upstream aliases are shared by peak and off-peak rows; an alias that names one period stays with that period.
    const aliases = new Set((m.aliases || []).filter((a) => !period || !periods.some((q) => q !== period && a.endsWith("-" + q))));
    if (period === "peak") aliases.add(m.id); // bare id = peak, as in the tokenhubs PyPI package
    aliases.delete(siteId);
    const currencies = [...new Set(rows.map((r) => r.currency))];
    models.push({
      id: siteId,
      base_id: m.id,
      name: period ? `${m.name} (${period === "offpeak" ? "Off-Peak" : "Peak"})` : m.name,
      provider: m.provider,
      qualified_id: `${slug(m.provider)}/${siteId}`,
      aliases: [...aliases].filter((a) => a !== siteId),
      period,
      default_currency: currencies.includes("USD") ? "USD" : currencies[0],
      currencies,
      batch_multiplier: rule.batch ?? null,
      batch_note: rule.batch == null ? rule.why || null : null,
      long_context: rule.long
        ? { threshold_input_tokens: rule.long.th, inclusive: !!rule.long.ge, input: rule.long.in, output: rule.long.out, cache_read: rule.long.cached ?? null }
        : null,
      prices: rows,
    });
  }
}

const out = {
  schema_version: 1,
  unit: "per 1M tokens",
  description: "Official LLM API list prices, normalized for llm-api-cost-cli. Estimates, not invoices.",
  generated_from: {
    prices: "https://github.com/mk-kilo/tokenhubsAi/blob/main/data/prices.json (vendored at data/upstream/prices.json)",
    batch_and_long_context: site.source,
    scheduled_changes: "data/schedule.json",
  },
  days_per_month: 30,
  oldest_checked_at: up.oldest_checked_at,
  newest_checked_at: up.newest_checked_at,
  period_rules: up.period_rules,
  fields: {
    effective_from: "first date (YYYY-MM-DD) this price applies; null = no start date recorded",
    effective_until: "last date (YYYY-MM-DD) this price applies; null = no announced end date",
    cache_read: "price per 1M cached input tokens; null = no cache-read price published, cached input billed at the input rate",
    cache_read_multiplier: "cache_read / input",
  },
  models,
};

const text = JSON.stringify(out, null, 2) + "\n";
const target = join(root, "data/pricing.json");
if (process.argv.includes("--check")) {
  let cur = "";
  try { cur = readFileSync(target, "utf8"); } catch {}
  if (cur !== text) { console.error("data/pricing.json is out of date; run: npm run build-data"); process.exit(1); }
  console.log("data/pricing.json is up to date");
} else {
  writeFileSync(target, text);
  console.log(`wrote data/pricing.json (${models.length} models)`);
}
