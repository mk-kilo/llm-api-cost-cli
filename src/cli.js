import { parseArgs } from "node:util";
import { readFileSync } from "node:fs";
import { DATA, CliError, estimate, fmtMoney, fmtRate, listModels, todayUTC, isDate } from "./core.js";

const VERSION = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;

const HELP = `llm-api-cost-cli ${VERSION} - estimate monthly LLM API costs from official list prices

Usage:
  llm-api-cost-cli --model <id> [options]
  llm-api-cost-cli --list [--date YYYY-MM-DD] [--json]
  npx llm-api-cost-cli --model openai/gpt-6.2-sol --in 1500 --out 400 --vol 500 --unit day --cache 0

Options:
  -m, --model <id>     model id, e.g. gpt-6.2-sol, openai/gpt-6.2-sol, deepseek-flash-offpeak
      --in <tokens>    input tokens per request (default 1500)
      --out <tokens>   output tokens per request (default 400)
      --vol <n>        number of requests per day or month (default 500)
      --unit <u>       day or month (default day); a month is counted as 30 days
      --cache <pct>    share of input tokens served from the prompt cache, 0-100 (default 0; capped at 90)
      --fee <pct>      gateway / top-up fee in percent, added on top of the estimate (default 0)
      --date <date>    price the workload as of this date, YYYY-MM-DD (default: today, UTC)
      --batch          use the official Batch API price where the provider lists one
      --tier <t>       auto (default), standard or long: long-context tier selection
      --currency <c>   USD or CNY, only for models listed in both (default: USD when published)
      --all            estimate every model for the same workload, cheapest first
  -l, --list           list models with their rates per 1M tokens
      --json           JSON output
  -h, --help           show this help
  -v, --version        show the version

Web calculator: https://tokenhubs.dev
Estimates are computed from published official list prices, not invoices.
`;

const OPTIONS = {
  model: { type: "string", short: "m" },
  in: { type: "string" },
  out: { type: "string" },
  vol: { type: "string" },
  unit: { type: "string" },
  cache: { type: "string" },
  fee: { type: "string" },
  date: { type: "string" },
  batch: { type: "boolean" },
  tier: { type: "string" },
  currency: { type: "string" },
  all: { type: "boolean" },
  list: { type: "boolean", short: "l" },
  json: { type: "boolean" },
  help: { type: "boolean", short: "h" },
  version: { type: "boolean", short: "v" },
};

export async function main(argv) {
  let values;
  try {
    ({ values } = parseArgs({ args: argv, options: OPTIONS, allowPositionals: false, strict: true }));
  } catch (e) {
    console.error(`error: ${e.message}\n`);
    console.error(HELP);
    return 2;
  }
  if (values.help) { process.stdout.write(HELP); return 0; }
  if (values.version) { console.log(VERSION); return 0; }
  try {
    if (values.date && !isDate(values.date)) throw new CliError("--date must be YYYY-MM-DD");
    if (values.list) return list(values);
    if (values.all) return all(values);
    if (!values.model) {
      console.error("error: --model is required (or use --list / --all)\n");
      console.error(HELP);
      return 2;
    }
    const r = estimate(toOpts(values, values.model));
    if (values.json) console.log(JSON.stringify(r, null, 2));
    else process.stdout.write(format(r));
    for (const w of r.warnings) console.error(`warning: ${w}`);
    return 0;
  } catch (e) {
    if (e instanceof CliError) { console.error(`error: ${e.message}`); return 1; }
    throw e;
  }
}

function toOpts(v, model) {
  return { model, input: v.in, output: v.out, volume: v.vol, unit: v.unit, cache: v.cache, fee: v.fee, date: v.date, batch: v.batch, tier: v.tier, currency: v.currency };
}

function list(v) {
  const date = v.date || todayUTC();
  const rows = listModels(date);
  if (v.json) { console.log(JSON.stringify({ pricing_date: date, unit: DATA.unit, models: rows }, null, 2)); return 0; }
  const w = Math.max(...rows.map((r) => r.qualified_id.length));
  console.log(`Models (prices per 1M tokens, as of ${date})`);
  for (const r of rows) {
    const cr = r.cache_read == null ? "cached n/a" : `cached ${fmtRate(r.cache_read, r.currency)}`;
    const extra = [r.long_context_threshold ? `long-context tier from ${r.long_context_threshold / 1000}K` : null, r.effective_until ? `until ${r.effective_until}` : null].filter(Boolean).join(", ");
    console.log(`  ${r.qualified_id.padEnd(w)}  ${r.name}  ${fmtRate(r.input, r.currency)} in / ${fmtRate(r.output, r.currency)} out, ${cr}${extra ? "  (" + extra + ")" : ""}`);
  }
  return 0;
}

function all(v) {
  const date = v.date || todayUTC();
  const rows = DATA.models
    .filter((m) => !v.currency || m.currencies.includes(v.currency.toUpperCase()))
    .map((m) => estimate(toOpts(v, m.id)));
  rows.sort((a, b) => (a.currency === b.currency ? a.costs.monthly_total - b.costs.monthly_total : a.currency.localeCompare(b.currency)));
  if (v.json) { console.log(JSON.stringify({ pricing_date: date, estimates: rows }, null, 2)); return 0; }
  const w0 = rows[0];
  console.log(workloadLine(w0));
  const w = Math.max(...rows.map((r) => r.name.length));
  for (const r of rows) console.log(`  ${r.name.padEnd(w)}  ${fmtMoney(r.costs.monthly_total, r.currency).padStart(12)} / month${r.tier === "long-context" ? "  (long-context tier)" : ""}`);
  console.log("\nEstimated from published official list prices, not an invoice.");
  return 0;
}

function workloadLine(r) {
  const w = r.workload;
  return `${w.input_tokens_per_request.toLocaleString("en-US")} in + ${w.output_tokens_per_request.toLocaleString("en-US")} out tokens per request, ` +
    `${w.volume.toLocaleString("en-US")} requests/${w.unit}, ${w.cache_pct}% cached input` +
    (w.unit === "day" ? ` (${w.monthly_requests.toLocaleString("en-US")} requests/month, ${w.days_per_month} days)` : "");
}

function format(r) {
  const c = r.currency;
  const L = [];
  L.push(`${r.name} (${r.provider})`);
  L.push(`  ${workloadLine(r)}`);
  L.push("");
  L.push(`  Monthly cost: ${fmtMoney(r.costs.monthly_total, c)}${r.costs.fee_pct ? ` (incl. ${r.costs.fee_pct}% fee ${fmtMoney(r.costs.fee, c)})` : ""}`);
  L.push(`    input        ${fmtMoney(r.costs.uncached_input, c)}`);
  if (r.workload.cache_pct > 0) L.push(`    cache read   ${fmtMoney(r.costs.cached_input, c)}`);
  L.push(`    output       ${fmtMoney(r.costs.output, c)}`);
  if (r.costs.fee_pct) {
    L.push(`    subtotal     ${fmtMoney(r.costs.subtotal, c)}`);
    L.push(`    fee ${String(r.costs.fee_pct + "%").padEnd(6)} ${fmtMoney(r.costs.fee, c)}`);
  }
  const rt = r.rates_per_mtok;
  L.push(`  price/1M: in ${fmtRate(rt.input, c)}, out ${fmtRate(rt.output, c)}${rt.cache_read == null ? "" : `, cache read ${fmtRate(rt.cache_read, c)}`}` +
    ` | ${r.tier}${r.batch ? ", batch" : ""} | prices as of ${r.pricing_date}, checked ${r.price.checked_at} | ${r.price.source_url}`);
  for (const n of r.notes) L.push(`  note: ${n}`);
  L.push("");
  L.push("Estimated from published official list prices, not an invoice.");
  L.push(`Web calculator: ${r.link}`);
  for (const n of r.link_notes) L.push(`  (${n})`);
  return L.join("\n") + "\n";
}
