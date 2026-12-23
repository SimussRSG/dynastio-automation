# dynastio-automation

Zero-dependency Dynast.io API, Automation & Macro Engine built on Node.js 24 ESM (`node:http`, `node:fs`, `node:crypto`, `node:child_process`, `node:test`, built-in `fetch`).

## Features

- **Dynamic `server_state` Template Renderer (`src/server-state.mjs`)**
  - Supports all 7 template variables: `{label}`, `{online}`, `{max_players}`, `{time}`, `{date}`, `{uptime}`, `{top_player}`
  - Timezone-aware formatting (defaults to `Europe/Moscow`)
  - Live stats integration with `PLAYER_STATS_URL/api/v1/stats/current` and graceful fallback when unavailable
- **5-Field Cron Matcher & Interval Scheduler (`src/cron.mjs`)**
  - Standard `min hour dom month dow` expressions supporting `*`, `*/n`, ranges `a-b`, stepped ranges `a-b/n`, lists `a,b`, and `dow` `7` = Sunday
  - Deduplicated cron ticks per minute + fixed-interval triggers
- **License Gate (`src/license-gate.mjs`)**
  - Verifies `LICENSE_API_URL/api/v1/licenses/verify` with `feature: "macros.unlimited"`
  - **Free tier (`macros.single`)**: strictly 1 active macro slot, single action per macro (no chains)
  - **Premium tier (`macros.unlimited`)**: unlimited macros, multi-step action chains, cron + event triggers
- **Action Executors (`src/actions.mjs`)**
  - `server_state`: renders template and POSTs to `DYNASTIO_API_URL/api/v1/server-state`
  - `sysmsg`: interpolates placeholders and broadcasts via `DYNASTIO_API_URL/api/v1/sysmsg`
  - `backup`: invokes `dynctl module install backup --json` or `BACKUP_HOOK_URL`
  - `webhook`: POSTs JSON payloads to Discord or custom webhooks with timeout & error handling
- **Atomic Persistence & History (`src/engine.mjs`)**
  - Atomic JSON store (`data/macros.json`) via temp-file + rename
  - `player_join` event dispatcher & bounded execution history log

## HTTP API (default port `3102`)

| Method | Path | Description |
| --- | --- | --- |
| `GET` | `/health` | Service health (`{"ok":true,"service":"dynastio-automation","version":"1.0.0"}`) |
| `GET` | `/api/v1/macros` | List macros and active edition limits |
| `POST` | `/api/v1/macros` | Create macro (enforces Free 1-slot & no-chain limit -> HTTP `403` `PRO_REQUIRED`) |
| `DELETE` | `/api/v1/macros/:id` | Delete macro |
| `POST` | `/api/v1/macros/:id/run` | Execute macro immediately and return step results |
| `POST` | `/api/v1/server-state/render` | Render `{ template, context? }` with live stats |
| `POST` | `/api/v1/events/player-join` | Dispatch `{ player_name, account_id }` to matching `player_join` macros |
| `GET` | `/api/v1/history` | Recent execution history |

## Quick Start

```bash
cp .env.example .env
npm run lint
npm test
npm start
```
