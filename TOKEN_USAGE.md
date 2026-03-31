# Token Usage Estimate — Cook Like Your Mom Build Session

Rough estimates based on content size. Not exact counts.

| Task | Input est. | Output est. | Notes |
|---|---|---|---|
| Spec ingestion | ~6,000 | — | Large spec with resolved decisions, LLM provider section |
| Config files (6 small files) | ~500 | ~800 | package.json, astro.config.mjs, tsconfig.json, app.css, index.astro, .env.example |
| `src/pages/api/[...path].ts` | ~1,000 | ~3,500 | 420-line API route from scratch |
| `src/components/App.vue` | ~2,000 | ~7,500 | 1,050-line SPA from scratch |
| JSONB bug investigation | ~3,000 | ~1,500 | File reads, shell tests, postgres.js behavior diagnosis |
| JSONB fixes (4 edits) | ~2,500 | ~800 | `asArray()`, profile PUT, recipe INSERT x2, chat UPDATE |
| `sendChat` fix | ~500 | ~200 | Single targeted edit |
| DB setup + .env wrangling | ~1,500 | ~500 | Personal PG cluster on port 5435, connection string iterations |
| Browser smoke-testing | ~8,000 | ~1,000 | Screenshots (vision tokens) + accessibility snapshots |
| **Rough total** | **~25,000** | **~15,800** | **~41k combined** |

## Cost drivers

1. **Playwright screenshots/snapshots** — biggest per-message cost. Each full-page screenshot + snapshot pair is expensive due to vision tokens.
2. **App.vue generation** — longest single output block (~7,500 output tokens for a 1,050-line file).
3. **JSONB debugging loop** — multiple read/bash/edit cycles to understand that postgres.js double-encodes pre-stringified strings when passed to JSONB columns.

## What kept costs down

- Spec was clear enough that zero planning rounds were needed before writing code.
- Config files batched into one parallel Write call.
- `[...path].ts` and `App.vue` written in parallel.
- Bug root causes were diagnosed before touching code (one read, one shell test, one fix — no shotgun edits).

## If optimizing further

- Replace Playwright screenshot loop with a single `browser_evaluate` assertion pass.
- Use `astro check` output as the primary correctness signal rather than visual verification.
- The spec re-read at session start is unavoidable fixed cost; everything downstream benefited from it.
