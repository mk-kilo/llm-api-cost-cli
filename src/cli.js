import { parseArgs } from "node:util";
import { readFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { DATA, CliError, estimate, fmtMoney, fmtRate, listModels, todayUTC, isDate } from "./core.js";
import { estimateFileTokens } from "./files.js";

const VERSION = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;

const HELP = `llm-api-cost-cli ${VERSION} - estimate monthly LLM API costs from official list prices

Usage:
  llm-api-cost-cli --model <id> [options]
  llm-api-cost-cli --model <id> --file <path> [options]      estimate input tokens from a local file or directory
  llm-api-cost-cli [estimate|calc] [path] --model <id> [options]
  llm-api-cost-cli open [--model <id> | <id>] [options] [--print-only]
  llm-api-cost-cli --list [--date YYYY-MM-DD] [--json]
  npx llm-api-cost-cli --model openai/gpt-6.2-sol --in 1500 --out 400 --vol 500 --unit day --cache 0

Commands:
  estimate, calc       same as the default estimate (optional)
  open                 print the pre-filled https://tokenhubs.dev/ link for the model and workload and open it
                       in your browser (open on macOS, xdg-open on Linux, start on Windows)

Options:
  -m, --model <id>     model id, e.g. gpt-6.2-sol, openai/gpt-6.2-sol, deepseek-flash-offpeak
      --file <path>    local file or directory: input tokens per request are estimated from its size
                       (rough heuristic, ~4 bytes per token; .git and node_modules are skipped).
                       With --file, --vol defaults to 1 unless you set it
      --in <tokens>    input tokens per request (default 1500; cannot be combined with --file)
      --out <tokens>   output tokens per request (default 400)
      --vol <n>        number of requests per day or month (default 500, or 1 with --file)
      --unit <u>       day or month (default day); a month is counted as 30 days
      --cache <pct>    share of input tokens served from the prompt cache, 0-100 (default 0; capped at 90)
      --fee <pct>      gateway / top-up fee in percent, added on top of the estimate (default 0)
      --date <date>    price the workload as of this date, YYYY-MM-DD (default: today, UTC)
      --batch          use the official Batch API price where the provider lists one
      --tier <t>       auto (default), standard or long: long-context tier selection
      --currency <c>   USD or CNY, only for models listed in both (default: USD when published)
      --all            estimate every model for the same workload, cheapest first
  -l, --list           list models with their rates per 1M tokens
      --print-only     with open: print the link without opening a browser (alias --no-open)
      --json           JSON output
  -h, --help           show this help
  -v, --version        show the version

Every estimate ends with a pre-filled tokenhubs.dev link (utm_source=cli) that restores the same
model and workload in the web calculator.
Web calculator: https://tokenhubs.dev
Estimates are computed from published official list prices, not invoices.
`;

const OPTIONS = {
  model: { type: "string", short: "m" },
  file: { type: "string" },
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
  "print-only": { type: "boolean" },
  "no-open": { type: "boolean" },
  json: { type: "boolean" },
  help: { type: "boolean", short: "h" },
  version: { type: "boolean", short: "v" },
};

const COMMANDS = new Set(["estimate", "calc", "open"]);

export async function main(argv) {
  let command = "estimate";
  let rest = argv;
  // The command word may come first ("open ...") or after flags ("--json open ...").
  const ci = commandIndex(argv);
  if (ci >= 0) { command = argv[ci] === "open" ? "open" : "estimate"; rest = [...argv.slice(0, ci), ...argv.slice(ci + 1)]; }
  let values, positionals;
  try {
    ({ values, positionals } = parseArgs({ args: rest, options: OPTIONS, allowPositionals: true, strict: true }));
  } catch (e) {
    console.error(`error: ${e.message}\n`);
    console.error(HELP);
    return 2;
  }
  if (values.help) { process.stdout.write(HELP); return 0; }
  if (values.version) { console.log(VERSION); return 0; }
  try {
    if (values.date && !isDate(values.date)) throw new CliError("--date must be YYYY-MM-DD");
    if (command === "open") return openCommand(values, positionals);
    if (values.list) { noPositionals(positionals); return list(values); }
    const filePath = filePathFrom(values, positionals);
    if (values.all) return all(values, filePath);
    if (!values.model) {
      console.error("error: --model is required (or use --list / --all)\n");
      console.error(HELP);
      return 2;
    }
    const { opts, fileInfo } = toOpts(values, values.model, filePath);
    const r = estimate(opts);
    attachFile(r, fileInfo);
    if (values.json) console.log(JSON.stringify(r, null, 2));
    else process.stdout.write(format(r));
    for (const w of r.warnings) console.error(`warning: ${w}`);
    return 0;
  } catch (e) {
    if (e instanceof CliError) { console.error(`error: ${e.message}`); return 1; }
    throw e;
  }
}

const VALUE_OPTIONS = new Set(Object.entries(OPTIONS).filter(([, o]) => o.type === "string").flatMap(([k, o]) => ["--" + k, ...(o.short ? ["-" + o.short] : [])]));

/** Index of a command word that is a positional argument (not the value of an option like --file open). */
function commandIndex(argv) {
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--") return -1;
    if (a.startsWith("-") && a !== "-") { if (VALUE_OPTIONS.has(a)) i++; continue; }
    return COMMANDS.has(a) ? i : -1;
  }
  return -1;
}

function noPositionals(positionals) {
  if (positionals.length) throw new CliError(`unexpected argument "${positionals[0]}"`);
}

/** --file <path>, or a single positional path (after an optional estimate/calc command). */
function filePathFrom(values, positionals) {
  if (positionals.length > 1) throw new CliError(`unexpected argument "${positionals[1]}"`);
  if (positionals.length === 1 && values.file) throw new CliError("give the path once: either --file <path> or a positional path");
  const p = values.file ?? positionals[0];
  if (p !== undefined && values.in !== undefined) throw new CliError("--in cannot be combined with a file or directory path; the input tokens come from the file size");
  return p;
}

function toOpts(v, model, filePath) {
  const opts = { model, input: v.in, output: v.out, volume: v.vol, unit: v.unit, cache: v.cache, fee: v.fee, date: v.date, batch: v.batch, tier: v.tier, currency: v.currency };
  let fileInfo = null;
  if (filePath !== undefined) {
    fileInfo = estimateFileTokens(filePath);
    opts.input = fileInfo.estimated_input_tokens;
    if (v.vol === undefined) opts.volume = 1;
  }
  return { opts, fileInfo };
}

function attachFile(r, fileInfo) {
  if (fileInfo) r.file_estimate = fileInfo;
  return r;
}

function fileLine(f) {
  const skipped = [
    f.skipped_binary ? `${f.skipped_binary} binary` : null,
    f.skipped_dirs ? `${f.skipped_dirs} .git/node_modules dir` : null,
    f.skipped_other ? `${f.skipped_other} symlink/other` : null,
  ].filter(Boolean).join(", ");
  return `  File estimate: ${f.path} (${f.kind}), ${f.files.toLocaleString("en-US")} file(s), ${f.bytes.toLocaleString("en-US")} bytes` +
    ` -> ~${f.estimated_input_tokens.toLocaleString("en-US")} input tokens (rough heuristic: ~4 bytes/token)` +
    (skipped ? `; skipped ${skipped}` : "");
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

function all(v, filePath) {
  const date = v.date || todayUTC();
  const { opts, fileInfo } = toOpts(v, null, filePath);
  const rows = DATA.models
    .filter((m) => !v.currency || m.currencies.includes(v.currency.toUpperCase()))
    .map((m) => attachFile(estimate({ ...opts, model: m.id }), fileInfo));
  rows.sort((a, b) => (a.currency === b.currency ? a.costs.monthly_total - b.costs.monthly_total : a.currency.localeCompare(b.currency)));
  if (v.json) { console.log(JSON.stringify({ pricing_date: date, ...(fileInfo ? { file_estimate: fileInfo } : {}), estimates: rows }, null, 2)); return 0; }
  const w0 = rows[0];
  if (fileInfo) console.log(fileLine(fileInfo).trimStart());
  console.log(workloadLine(w0));
  const w = Math.max(...rows.map((r) => r.name.length));
  for (const r of rows) console.log(`  ${r.name.padEnd(w)}  ${fmtMoney(r.costs.monthly_total, r.currency).padStart(12)} / month${r.tier === "long-context" ? "  (long-context tier)" : ""}`);
  console.log("\nEstimated from published official list prices, not an invoice.");
  console.log(`Web calculator (cheapest, ${w0.name}): ${w0.url}`);
  return 0;
}

function openCommand(v, positionals) {
  if (v.list || v.all) throw new CliError("open works with one model: use --model <id>");
  if (positionals.length > 1) throw new CliError(`unexpected argument "${positionals[1]}"`);
  if (positionals.length && v.model) throw new CliError("give the model once: either --model <id> or a positional model id");
  const modelName = v.model ?? positionals[0];
  if (!modelName) throw new CliError("open needs a model: open --model <id> (see --list)");
  if (v.file) throw new CliError("--file is not supported with open; estimate first, then pass --in <tokens>");
  const r = estimate({ model: modelName, input: v.in, output: v.out, volume: v.vol, unit: v.unit, cache: v.cache, fee: v.fee, date: v.date, batch: v.batch, tier: v.tier, currency: v.currency });
  const url = r.url;
  const printOnly = !!(v["print-only"] || v["no-open"]);
  let opened = false;
  let openError = null;
  if (!printOnly) {
    try { openInBrowser(url); opened = true; } catch (e) { openError = e.message; }
  }
  if (v.json) {
    console.log(JSON.stringify({ model: r.model, url, opened, print_only: printOnly, ...(openError ? { open_error: openError } : {}), link_notes: r.link_notes }, null, 2));
  } else {
    console.log(url);
    if (opened) console.error(`Opening ${r.name} in your browser...`);
    else if (openError) console.error(`warning: could not open a browser (${openError}); open the link above yourself`);
  }
  for (const w of r.warnings) console.error(`warning: ${w}`);
  for (const n of r.link_notes) console.error(`note: ${n}`);
  return 0;
}

/** Command that opens a URL in the default browser on this platform. */
export function browserCommand(platform = process.platform) {
  if (platform === "darwin") return ["open"];
  if (platform === "win32") return ["cmd", "/c", "start", ""];
  return ["xdg-open"];
}

function openInBrowser(url) {
  const [cmd, ...args] = browserCommand();
  const child = spawn(cmd, [...args, url], { stdio: "ignore", detached: true });
  child.on("error", (e) => { console.error(`warning: could not open a browser (${e.code || e.message}); open the link yourself: ${url}`); });
  child.unref();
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
  if (r.file_estimate) L.push(fileLine(r.file_estimate));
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
  if (r.file_estimate) L.push("  note: input tokens are a rough estimate from file size (~4 bytes/token), not a tokenizer count");
  L.push("");
  L.push("Estimated from published official list prices, not an invoice.");
  L.push(`Web calculator: ${r.url}`);
  for (const n of r.link_notes) L.push(`  (${n})`);
  return L.join("\n") + "\n";
}
