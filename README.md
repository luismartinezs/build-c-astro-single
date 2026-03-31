# Cook Like Your Mom

LLM-powered recipe adaptation app. Takes recipes from any source (text, audio, URL) and adapts them to your location, pantry, cookware, and dietary restrictions.

Built with Astro 5 + Vue 3 + Tailwind 4. All UI in one Vue component, all API in one catch-all route.

## Prerequisites

- Bun
- PostgreSQL 16 (`/usr/lib/postgresql/16/bin` on Ubuntu)
- OpenRouter API key (for LLM calls)

## First-time setup

**1. Create a personal PostgreSQL cluster**

```bash
export PATH=$PATH:/usr/lib/postgresql/16/bin

initdb -D ~/pgdata_clym
pg_ctl -D ~/pgdata_clym start -o "-p 5435 -k /tmp" -l ~/pgdata_clym/logfile
createdb -h /tmp -p 5435 cooklikeyourmom
```

**2. Configure environment**

```bash
cp .env.example .env
```

Edit `.env`:

```
DATABASE_URL=postgres://YOUR_USERNAME@127.0.0.1:5435/cooklikeyourmom
OPENROUTER_API_KEY=sk-or-...
AUTH_SECRET=any-random-string-at-least-32-chars
```

**3. Install dependencies**

```bash
bun install
```

## Running

```bash
bun run dev
```

App available at **http://localhost:4327**

Database tables are created automatically on first request. No migration step needed.

## Each subsequent session

If PostgreSQL isn't running after a reboot:

```bash
export PATH=$PATH:/usr/lib/postgresql/16/bin
pg_ctl -D ~/pgdata_clym start -o "-p 5435 -k /tmp" -l ~/pgdata_clym/logfile
```

Then start the app normally with `bun run dev`.

## Features

- Register/login with username and password
- Profile: location, dietary restrictions, pantry (ingredients + cookware)
- Pantry input via free text, AI parsing, or photos (up to 4)
- Recipe input via text, audio upload/recording, or URL
- LLM adapts recipe to your location, pantry, and dietary needs
- Ingredient names shown in English and local language
- Inline countdown timers per step, global timer drawer
- Grocery list (items not in pantry), with checkboxes and local names
- Serving size adjuster with automatic quantity scaling
- Metric/imperial unit toggle
- Chat-based recipe tweaking with full version history
- Re-localize any saved recipe for a new location/pantry

## LLM models (via OpenRouter)

| Use | Model |
|---|---|
| Recipe adaptation, pantry parsing, re-localization | `google/gemini-2.5-flash-lite` |
| Audio transcription, chat tweaking | `google/gemini-2.5-flash` |
