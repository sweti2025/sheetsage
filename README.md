# SheetSage

**Turn a spreadsheet into a decision brief.**

SheetSage is an AI agent, not a chat box. You hand it a CSV. It profiles the data, decides which analyses matter, runs them as real calculations, and writes a short brief in plain language where **every number traces back to the tool call that produced it**.

Built for the AI Agent Hackathon 2026 (Cosmicraft Labs, on Unstop).

**Live app:** https://sheetsage-zeta.vercel.app  
**Demo video (58s, captioned):** https://sheetsage-zeta.vercel.app/sheetsage-demo.mp4

---

## The problem

Most people with a spreadsheet and a decision to make are stuck between two bad options: eyeball the rows, or ask a chatbot that will happily invent a number. The gap is not "summarise this file", it is **"tell me what matters and prove it"**.

## What the agent does

1. **Profile** — code (not the model) reads the CSV and reports column types, blanks, unique counts, ranges and totals.
2. **Plan** — the model sees that profile plus a fixed tool catalogue and chooses up to four analyses, with real column names.
3. **Act** — each chosen tool runs as a deterministic JavaScript function over the rows.
4. **Brief** — the model writes the brief from the tool results only. Every finding must cite the result ids that support it; a finding without valid evidence is dropped before it reaches the page.

That last rule is the point. The model never does arithmetic, so the brief cannot contain a number the code did not compute.

## Tools

| Tool | What it computes |
| --- | --- |
| `trend` | One numeric column over time, bucketed by day, week or month: first, last, % change, slope, peak, trough |
| `group_compare` | One numeric column across the values of a text column: count, sum, mean, share of total |
| `correlation` | Pearson r between two numeric columns, with strength wording |
| `outliers` | IQR fences on a numeric column, count and extremes |
| `top_n` | Biggest values of a text column, by row count or by the sum of a numeric column |

## Fallback path

If the model call fails (no key, quota, bad JSON twice), the app does **not** show a dead screen. It runs a fixed plan (trend on the date column, group compare on the two lowest-cardinality text columns, outliers on the main numeric column), renders the same trace, charts and brief, and labels it "Computed brief (model unavailable)". The numbers are just as real; only the interpretation is missing.

## Run it locally

Node 20.11 or newer. `dev-server.mjs` uses `import.meta.dirname`, which was added in Node 20.11.

```bash
node dev-server.mjs        # http://localhost:3000
```

Set `GEMINI_API_KEY` to enable the agent path; without it the app runs the fallback path.

```bash
GEMINI_API_KEY=... node dev-server.mjs
```

Optional environment variables: `GEMINI_MODEL` (default `gemini-flash-lite-latest`), `GEMINI_BASE_URL`.

## Test

```bash
node test/run.mjs
```

The harness stubs the model, then exercises the real handler: the full agent loop, the fallback path with no key, and a bad-CSV request. No key needed.

## Deploy

Any Node host. On Vercel: import the repo, framework preset **Other**, no build step. `api/agent.js` becomes the serverless function; `index.html` and `data/` are served statically. Set `GEMINI_API_KEY` in project settings.

## Layout

```
index.html        single-page UI, no frameworks, inline SVG charts
api/agent.js      the agent loop: profile -> plan -> tools -> brief, plus fallback
lib/tools.js      CSV parser + the five analysis tools (zero dependencies)
data/cafe_orders.csv   synthetic sample: 481 café orders, Jul-Dec 2026
test/run.mjs      local harness with a stubbed model
dev-server.mjs    local static + API server
```

## Limits

- CSV only, up to 3 MB, first row is the header.
- No joins, no grouping by more than one column, no time-series forecasting.
- Correlation is not causation and the brief says so.
- The sample dataset is synthetic.

Built by Sweti Yadav.
