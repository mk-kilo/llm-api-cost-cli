// Core estimation logic for llm-api-cost-cli. Same formula as the tokenhubs.dev calculator:
//   month = 30 days; cache share capped at 90%; cached input billed at the cache-read rate
//   (or the full input rate when no cache-read price is published); long-context tier by input
//   tokens per request; optional Batch multiplier; optional gateway/top-up fee % added on top.
import { readFileSync } from "node:fs";

export const DATA = JSON.parse(readFileSync(new URL("../data/pricing.json", import.meta.url), "utf8"));
export const DAYS_PER_MONTH = DATA.days_per_month || 30;
export const MAX_CACHE_PCT = 90;
export const SITE_BASE = "https://tokenhubs.dev/";

export class CliError extends Error {}

const norm = (s) => String(s).trim().toLowerCase();

/** Resolve a model name: id, qualified "provider/id", or alias. */
export function resolveModel(name, data = DATA) {
  if (!name) throw new CliError("--model is required (see --list)");
  const q = norm(name);
  const models = data.models;
  const hit = models.find((m) => norm(m.id) === q || norm(m.qualified_id) === q);
  if (hit) return { model: hit, warnings: [] };
  // bare alias, "provider/alias", or a base id
  const bare = q.includes("/") ? q.slice(q.indexOf("/") + 1) : q;
  const byId = models.find((m) => norm(m.id) === bare);
  const cands = byId ? [byId] : models.filter((m) => (m.aliases || []).some((a) => norm(a) === bare));
  if (!cands.length) {
    const close = [...new Set(models.filter((m) => norm(m.id).includes(bare) || bare.includes(norm(m.base_id))).map((m) => m.id))];
    throw new CliError(`unknown model "${name}"` + (close.length ? `. Did you mean: ${close.slice(0, 6).join(", ")}?` : ". Run --list to see all models."));
  }
  // Ambiguous alias (e.g. deepseek-v4-flash): prefer the peak row, like the tokenhubs PyPI package.
  const pick = cands.find((m) => m.period === "peak") || cands[0];
  const warnings = [];
  if (cands.length > 1) warnings.push(`"${name}" matches ${cands.map((m) => m.id).join(" and ")}; using ${pick.id}.`);
  return { model: pick, warnings };
}

export function isDate(s) {
  return typeof s === "string" && /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(Date.parse(s + "T00:00:00Z")) && new Date(s + "T00:00:00Z").toISOString().slice(0, 10) === s;
}

export function todayUTC() {
  const env = process.env.LLM_API_COST_TODAY; // for reproducible output and tests
  if (env && isDate(env)) return env;
  return new Date().toISOString().slice(0, 10);
}

/** Price row in effect on `date` for the currency. */
export function priceOn(model, date, currency) {
  const cur = (currency || model.default_currency).toUpperCase();
  if (!model.currencies.includes(cur)) {
    throw new CliError(`${model.id} has no official ${cur} price in the data (available: ${model.currencies.join(", ")})`);
  }
  const row = model.prices.find((p) => p.currency === cur && (!p.effective_from || p.effective_from <= date) && (!p.effective_until || date <= p.effective_until));
  if (!row) throw new CliError(`no ${model.id} price is recorded for ${date}`);
  return row;
}

/** Next scheduled change after `date`, if any. */
export function nextChange(model, date, currency) {
  const cur = (currency || model.default_currency).toUpperCase();
  return model.prices
    .filter((p) => p.currency === cur && p.effective_from && p.effective_from > date)
    .sort((a, b) => a.effective_from.localeCompare(b.effective_from))[0] || null;
}

export function longActive(model, inputTokens, tier = "auto") {
  const L = model.long_context;
  if (!L) return false;
  if (tier === "long") return true;
  if (tier === "standard") return false;
  return L.inclusive ? inputTokens >= L.threshold_input_tokens : inputTokens > L.threshold_input_tokens;
}

const round = (v, n = 6) => Math.round(v * 10 ** n) / 10 ** n;

function num(v, flag) {
  const n = typeof v === "number" ? v : Number(String(v).replace(/[,_]/g, ""));
  if (!Number.isFinite(n) || n < 0) throw new CliError(`${flag} must be a non-negative number`);
  return n;
}

export function estimate(opts, data = DATA) {
  const { model, warnings } = resolveModel(opts.model, data);
  const notes = [];
  const inputTokens = num(opts.input ?? 1500, "--in");
  const outputTokens = num(opts.output ?? 400, "--out");
  const volume = num(opts.volume ?? 500, "--vol");
  const unit = String(opts.unit ?? "day").toLowerCase();
  if (unit !== "day" && unit !== "month") throw new CliError("--unit must be day or month");
  let cachePct = num(opts.cache ?? 0, "--cache");
  if (cachePct > 100) throw new CliError("--cache must be a percentage between 0 and 100");
  if (cachePct > MAX_CACHE_PCT) {
    notes.push(`cache share ${cachePct}% capped at ${MAX_CACHE_PCT}%, as on tokenhubs.dev`);
    cachePct = MAX_CACHE_PCT;
  }
  const feePct = num(opts.fee ?? 0, "--fee");
  const tier = String(opts.tier ?? "auto").toLowerCase();
  if (!["auto", "standard", "long"].includes(tier)) throw new CliError("--tier must be auto, standard or long");
  const date = opts.date ?? todayUTC();
  if (!isDate(date)) throw new CliError("--date must be YYYY-MM-DD");
  const batch = !!opts.batch;

  const price = priceOn(model, date, opts.currency);
  const currency = price.currency;
  let i = price.input, o = price.output, c = price.cache_read;
  const long = longActive(model, inputTokens, tier);
  if (long) {
    const L = model.long_context;
    i = L.input; o = L.output;
    c = L.cache_read != null ? L.cache_read : price.cache_read;
  } else if (tier === "long") {
    notes.push(`${model.id}: no separate long-context price tier is listed or verified; standard rates used`);
  }
  let batchApplied = false;
  if (batch) {
    if (model.batch_multiplier != null) {
      batchApplied = true;
      i *= model.batch_multiplier; o *= model.batch_multiplier;
      if (c != null) c *= model.batch_multiplier;
    } else {
      notes.push(`Batch N/A / not verified for ${model.id}: standard rates kept. ${model.batch_note || ""}`.trim());
    }
  }
  if (c == null && cachePct > 0) notes.push("no cache-read price published for this model; cached input billed at the full input rate");
  const cachedRate = c != null ? c : i;

  const monthlyRequests = unit === "day" ? volume * DAYS_PER_MONTH : volume;
  const totalIn = monthlyRequests * inputTokens;
  const totalOut = monthlyRequests * outputTokens;
  const share = cachePct / 100;
  const uncachedCost = (totalIn * (1 - share) / 1e6) * i;
  const cachedCost = (totalIn * share / 1e6) * cachedRate;
  const outputCost = (totalOut / 1e6) * o;
  const subtotal = uncachedCost + cachedCost + outputCost;
  const feeAmount = (subtotal * feePct) / 100;
  const total = subtotal + feeAmount;

  const upcoming = nextChange(model, date, currency);
  if (price.effective_until) notes.push(`this price applies through ${price.effective_until}`);
  if (upcoming) {
    notes.push(
      `scheduled change on ${upcoming.effective_from}: ${fmtRate(upcoming.input, currency)} in / ${fmtRate(upcoming.output, currency)} out` +
        (upcoming.cache_read != null ? ` / ${fmtRate(upcoming.cache_read, currency)} cached` : "") +
        ` per 1M (use --date ${upcoming.effective_from})`,
    );
  }

  const linkNotes = [];
  if (feePct) linkNotes.push("the web calculator has no fee option, so the linked page shows the total before the fee");
  if (cachePct % 5 !== 0) linkNotes.push("tokenhubs.dev snaps the cache share to 5% steps, so the linked page may differ slightly");
  if (upcoming || price.effective_from) linkNotes.push(`the web calculator shows its current prices; this estimate uses prices as of ${date}`);

  return {
    model: model.id,
    name: model.name,
    provider: model.provider,
    currency,
    pricing_date: date,
    workload: {
      input_tokens_per_request: inputTokens,
      output_tokens_per_request: outputTokens,
      volume,
      unit,
      monthly_requests: monthlyRequests,
      days_per_month: DAYS_PER_MONTH,
      cache_pct: cachePct,
    },
    rates_per_mtok: { input: round(i), output: round(o), cache_read: c == null ? null : round(c) },
    tier: long ? "long-context" : "standard",
    batch: batchApplied,
    price: {
      effective_from: price.effective_from,
      effective_until: price.effective_until,
      checked_at: price.checked_at,
      source_url: price.source_url,
      note: price.note,
    },
    costs: {
      uncached_input: round(uncachedCost),
      cached_input: round(cachedCost),
      output: round(outputCost),
      subtotal: round(subtotal),
      fee_pct: feePct,
      fee: round(feeAmount),
      monthly_total: round(total),
    },
    link: shareLink(model, { inputTokens, outputTokens, volume, unit, cachePct, batch: batchApplied, tier }),
    url: shareLink(model, { inputTokens, outputTokens, volume, unit, cachePct, batch: batchApplied, tier }), // same as link
    link_notes: linkNotes,
    notes,
    warnings,
  };
}

function siteNum(v) {
  v = Math.max(0, Number(v));
  return Math.abs(v - Math.round(v)) < 1e-9 || v >= 1000 ? String(Math.round(v)) : v.toFixed(6).replace(/0+$/, "").replace(/\.$/, "");
}

export function shareLink(model, w) {
  const parts = [
    ["model", model.id],
    ["in", siteNum(w.inputTokens)],
    ["out", siteNum(w.outputTokens)],
    ["vol", siteNum(w.volume)],
    ["unit", w.unit === "month" ? "month" : "day"],
    ["cache", siteNum(Math.min(MAX_CACHE_PCT, Math.max(0, w.cachePct)))],
  ];
  if (w.batch) parts.push(["batch", "1"]);
  if (w.tier === "long" || w.tier === "standard") parts.push(["tier", w.tier]);
  // Attribution only: tokenhubs.dev reads model/in/out/vol/unit/cache/batch/tier and ignores other parameters.
  parts.push(["utm_source", "cli"]);
  return SITE_BASE + "?" + parts.map(([k, v]) => k + "=" + encodeURIComponent(v).replace(/%2F/gi, "/")).join("&");
}

export function fmtRate(v, cur) {
  const s = cur === "CNY" ? "¥" : "$";
  return s + (Number.isInteger(Math.round(v * 1e6) / 1e4) ? v.toFixed(2) : String(round(v, 4)));
}

export function fmtMoney(v, cur) {
  const s = cur === "CNY" ? "¥" : cur === "USD" ? "$" : cur + " ";
  const a = Math.abs(v);
  if (a !== 0 && a < 0.01) return s + v.toFixed(4);
  const [i, f] = v.toFixed(2).split("."); // toFixed rounding, as tokenhubs.dev fmtMoney
  return s + i.replace(/\B(?=(\d{3})+(?!\d))/g, ",") + "." + f;
}

export function listModels(date = todayUTC(), data = DATA) {
  return data.models.map((m) => {
    const p = priceOn(m, date, m.default_currency);
    return {
      id: m.id,
      qualified_id: m.qualified_id,
      name: m.name,
      provider: m.provider,
      currency: p.currency,
      input: p.input,
      output: p.output,
      cache_read: p.cache_read,
      effective_until: p.effective_until,
      batch_multiplier: m.batch_multiplier,
      long_context_threshold: m.long_context ? m.long_context.threshold_input_tokens : null,
    };
  });
}
