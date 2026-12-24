# llm-api-cost-cli

Zero-dependency command-line tool and normalized JSON dataset to estimate monthly LLM API costs from official list prices, including prompt-cache share, long-context tiers, Batch prices and a gateway / top-up fee %.

Interactive web calculator (shareable URLs): **https://tokenhubs.dev**

Requires Node.js 18 or newer. No runtime dependencies. Works offline with the bundled dataset.

> Status: not yet published to npm. Until it is, run it from a checkout (see [Run from a checkout](#run-from-a-checkout)).

## Quick start

```bash
# Estimate monthly spend for gpt-6.2-sol at 500 req/day, 1500 in / 400 out, 30% cached, 5% gateway fee
npx llm-api-cost-cli \
  --model openai/gpt-6.2-sol \
  --in 1500 \
  --out 400 \
  --vol 500 \
  --unit day \
  --cache 30 \
  --fee 5
```

```text
gpt-6.2-sol (OpenAI)
  1,500 in + 400 out tokens per request, 500 requests/day, 30% cached input (15,000 requests/month, 30 days)

  Monthly cost: $96.78 (incl. 5% fee $4.61)
    input        $31.50
    cache read   $0.68
    output       $60.00
    subtotal     $92.17
    fee 5%     $4.61
  price/1M: in $2.00, out $10.00, cache read $0.10 | standard | prices as of 2026-12-24, checked 2026-12-01 | https://platform.openai.com/docs/pricing

Estimated from published official list prices, not an invoice.
Web calculator: https://tokenhubs.dev/?model=gpt-6.2-sol&in=1500&out=400&vol=500&unit=day&cache=30
  (the web calculator has no fee option, so the linked page shows the total before the fee)
```

With `--cache 0` and no fee the same workload is $105.00/month.

## Options

| Option | Meaning | Default |
|---|---|---|
| `-m, --model <id>` | Model id: `gpt-6.2-sol`, `openai/gpt-6.2-sol`, `deepseek-flash-offpeak`, ... | required (or use `--list` / `--all`) |
| `--in <tokens>` | Input tokens per request | 1500 |
| `--out <tokens>` | Output tokens per request | 400 |
| `--vol <n>` | Requests per day or per month | 500 |
| `--unit <day\|month>` | Unit of `--vol`; a month is counted as 30 days | day |
| `--cache <pct>` | Share of input tokens served from the prompt cache, 0-100 (capped at 90, as on tokenhubs.dev) | 0 |
| `--fee <pct>` | Gateway / top-up fee in percent, added on top of the estimate | 0 |
| `--date <YYYY-MM-DD>` | Price the workload as of this date (scheduled price changes are applied by date) | today (UTC) |
| `--batch` | Use the official Batch API price where the provider lists one | off |
| `--tier <auto\|standard\|long>` | Long-context tier selection | auto |
| `--currency <USD\|CNY>` | Only for models listed in both currencies | USD when published |
| `--all` | Estimate every model for the same workload, cheapest first | |
| `-l, --list` | List models with their rates per 1M tokens | |
| `--json` | JSON output | |
| `-h, --help`, `-v, --version` | Help / version | |

## How the estimate is computed

Same formula as the tokenhubs.dev calculator:

```text
monthly requests = vol x 30            (unit = day)   or   vol   (unit = month)
input cost       = monthly requests x in  x (1 - cache share) / 1M x input rate
                 + monthly requests x in  x cache share       / 1M x cache-read rate
output cost      = monthly requests x out / 1M x output rate
monthly total    = (input cost + output cost) x (1 + fee / 100)
```

- If a model has no published cache-read price, cached input is billed at the full input rate.
- Long-context tiers are applied automatically from the input tokens per request. Examples: OpenAI flagship tiers above 272K input tokens (2x input, 1.5x output); Claude Haiku 5.5 above 100K ($0.10 / $0.50 to $0.50 / $2.50 per 1M); xAI at or above 200K.
- Reference values (1500 in / 400 out, 500 requests/day, 0% cache): gpt-6-luna $5.25, Claude Haiku 5.5 $5.25, deepseek-flash (Off-Peak) $6.97, gpt-6.2-sol $105.00, Claude Sonnet 5.5 $105.00, Claude Opus 5.5 $210.00, Gemini 3.8 Flash $39.38 per month. These are checked by the test suite.

## Scheduled price changes

Gemini 3.8 Flash is listed at $0.75 / $3.75 per 1M tokens (cached $0.075) through 2026-12-31 and at $1.50 / $7.50 (cached $0.15) from 2027-01-01. The dataset records this with `effective_from` / `effective_until`, and the CLI picks the price by date:

```bash
npx llm-api-cost-cli --model gemini-3.8-flash --date 2026-12-31   # $39.38 / month
npx llm-api-cost-cli --model gemini-3.8-flash --date 2027-01-01   # $78.75 / month
```

Without `--date`, the price for today's date (UTC) is used.

## Dataset: `data/pricing.json`

The normalized dataset ships in the package (`llm-api-cost-cli/pricing.json` when imported) and in the repository.

- One entry per model (DeepSeek peak and off-peak are separate entries, as in the tokenhubs.dev model list).
- Each price row has `currency`, `input`, `output`, `cache_read` (per 1M tokens), `cache_read_multiplier`, `effective_from`, `effective_until`, `checked_at`, `source_url`, `source_type` and `note`.
- Each model has `batch_multiplier` and `long_context` (threshold and long-tier rates) where the provider lists them.
- Prices are in the currency the provider publishes (USD, or CNY for Volcengine Doubao). No exchange rate is applied.

Prices are maintained in one place: `data/upstream/prices.json` is a vendored copy of [`data/prices.json` in mk-kilo/tokenhubsAi](https://github.com/mk-kilo/tokenhubsAi/blob/main/data/prices.json) (the dataset behind the PyPI package `tokenhubs`). `data/site-rules.json` holds the Batch and long-context rules from the tokenhubs.dev calculator, and `data/schedule.json` holds announced changes with effective dates. `npm run build-data` regenerates `data/pricing.json`; `npm run sync-data` first refreshes the vendored copy from tokenhubsAi.

## Price jump check (GitHub Actions)

`.github/workflows/price-jump-check.yml` flags list-price increases above 50%:

- On a pull request that changes price data, it compares the pull request's `data/pricing.json` with the base branch and fails if any standard rate (input, output or cache read) rose by more than 50%.
- Weekly (Tuesdays 07:23 UTC) and on demand, it fetches the dataset from mk-kilo/tokenhubsAi, rebuilds `data/pricing.json`, compares it with the committed file, and opens or updates an issue labelled `price-jump` if a price rose by more than 50%.

An announced future change (such as Gemini 3.8 Flash on 2027-01-01) is reported when it first appears in the data, not on every run. The check never commits, merges or publishes anything. You can run it locally:

```bash
node scripts/check-price-jumps.mjs --old old-pricing.json --new data/pricing.json --threshold 50
```

## Library use

```js
import { estimate } from "llm-api-cost-cli";

const r = estimate({ model: "claude-sonnet-5-5", input: 8000, output: 1500, volume: 3000, unit: "month", cache: 35 });
console.log(r.costs.monthly_total, r.currency, r.link);
```

## Run from a checkout

```bash
git clone https://github.com/mk-kilo/llm-api-cost-cli.git
cd llm-api-cost-cli
node bin/llm-api-cost-cli.js --model openai/gpt-6.2-sol --in 1500 --out 400 --vol 500 --unit day --cache 0
npm test
```

## Disclosure

List prices are transcribed from each provider's official pricing docs and may change. Estimates are computed from published official list prices; always confirm rates on your provider's invoice before production rollout.

Disclosure: I run tokenhubs.dev.

## License

MIT. See [LICENSE](LICENSE).
