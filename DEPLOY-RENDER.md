# MAYPILOT v0.5 — Render deploy checklist (free tier, no card)

Architecture: **Render free web service** (`maypilot-api`, API + BullMQ worker
in one container, 512 MB, 750 hrs/mo) + **Render free static site**
(`maypilot-app`, Vite client) + **Supabase free Postgres** (500 MB) +
**Upstash free Redis** (TLS `rediss://`). Nothing here costs money and no
card is needed anywhere.

## 0. Before you start

- [ ] This repo is pushed to GitHub (see "Files to commit" below). Render
      deploys from GitHub — it cannot deploy from a local folder or a zip.
- [ ] No secrets are in the repo: check `git status` shows no `.env`,
      no `node_modules`, no `*.log`.

## 1. Supabase — free Postgres

1. Create a project at https://supabase.com/dashboard (no card needed).
2. Project Settings > Database > **Connection string > Session pooler**.
   Copy the URI. It looks like:
   `postgres://postgres.<ref>:<password>@aws-0-ap-south-1.pooler.supabase.com:6543/postgres`
3. Keep that URI — it is the `DATABASE_URL` for Render.
4. ⚠️ Use the **pooler (port 6543, IPv4)**, NOT the direct connection:
   Render's free network is IPv4-only and the direct Supabase host is
   IPv6-only, so the direct string will not connect.

## 2. Upstash — free Redis

1. Create a Redis database at https://console.upstash.com (no card needed).
2. Copy the **TLS endpoint** from the database details — it starts with
   `rediss://`. That is the `REDIS_URL` for Render.
3. ⚠️ It must be the `rediss://` (TLS) URL. The plain `redis://` URL will
   not work — Upstash requires TLS.

## 3. Render — create the services

1. Create a Render account at https://dashboard.render.com (no card needed
   for free services).
2. Dashboard > New > **Blueprint** > connect the GitHub repo > Apply.
   This creates `maypilot-api` (web service) and `maypilot-app`
   (static site) from `render.yaml`.
3. **Before the first deploy finishes**, set these env vars on the
   `maypilot-api` service (Dashboard > service > Environment). The build
   runs migrations, so `DATABASE_URL` must be set before the build runs:

   | Variable | Value |
   |---|---|
   | `DATABASE_URL` | Supabase session-pooler URI from step 1 |
   | `REDIS_URL` | Upstash `rediss://` URL from step 2 |
   | `SESSION_SECRET` | New random string, 32+ chars (generate fresh — do NOT reuse local dev) |
   | `TOKEN_ENCRYPTION_KEY` | New base64 32-byte key: `node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"` |
   | `GEMINI_API_KEY` | Leave empty for now (AI captions stay off; the API still boots) |
   | `ADMIN_EMAIL` | `helpdesk1mewar@gmail.com` |
   | `ADMIN_PASSWORD` | A strong password, 12+ chars (this becomes the Super Admin login) |

   `NODE_ENV=production`, `DATABASE_SSL=true` and `APP_ORIGIN` are already
   set in `render.yaml` — do not change them.
4. Trigger a deploy (or wait for the automatic one). Watch the logs:
   `applied 001_init.sql` … `applied 004_saas_commercial_and_integrations.sql`
   must appear, then `[supervisor] MAYPILOT API + worker supervisor running`
   and `MAYPILOT API listening on <port>`.

## 4. Seed the Super Admin (once)

In the `maypilot-api` service: Shell tab, then run:

```
npm run seed-admin
```

Expected output: `MAYPILOT Super Admin provisioned: helpdesk1mewar@gmail.com.`
(Run it again any time to reset the admin password to `ADMIN_PASSWORD`.)

## 5. Verify

1. Open `https://maypilot-app.onrender.com` and log in with the
   `ADMIN_EMAIL` / `ADMIN_PASSWORD` from step 3.
2. Admin overview should show customers 0 and publishing paused.
3. If login fails, check the `maypilot-api` logs for `Redis` / `SSL` errors
   (see Gotchas).

## 6. Optional — custom domain

In the `maypilot-app` static site: Settings > Custom Domain >
`app.maypilot.com`, then add the CNAME in HostKarle DNS as Render shows.
After that, add `https://app.maypilot.com` to the `APP_ORIGIN` env var on
`maypilot-api` (comma-separated, e.g.
`https://maypilot-app.onrender.com,https://app.maypilot.com`) and redeploy
the API so the browser accepts the session cookie from the new origin.

## Gotchas (read before debugging)

- **Free Render sleeps after 15 min idle.** First request after sleep takes
  30–60s to wake the service. The worker sleeps too — scheduled Telegram
  posts due while asleep publish after the service wakes (BullMQ delayed
  jobs fire late, they are not lost).
- **Free Supabase pauses after 1 week idle.** Re-activate it from the
  Supabase dashboard; no data is lost.
- **Migrations run at build time** (`npm run migrate` in `buildCommand`).
  They are idempotent — already-applied files are skipped.
- **Supabase pooler is transaction mode (port 6543).** The app only uses
  unnamed prepared statements (`pool.query(text, params)`), which work in
  transaction mode. If you ever add named prepared statements, switch to
  the session-mode pooler (port 5432).
- **BullMQ + Upstash:** BullMQ holds blocking Redis connections open.
  That is normal on Upstash free tier at MVP volumes. If publishing jobs
  stall, check the Upstash "commands used" meter first.
- **Session cookie is cross-origin** (static site ≠ API origin). It works
  because the API sets `SameSite=None; Secure` in production and the
  client sends `credentials: 'include'`. If you change `APP_ORIGIN`, the
  login will silently fail — the origin must match the site exactly.
- **Never reuse the local dev secrets** (`SESSION_SECRET`,
  `TOKEN_ENCRYPTION_KEY`) on Render. The local ones are in `server/.env`,
  which is git-ignored and must stay out of the repo.

## Files to commit (exact list)

```
render.yaml
DEPLOY-RENDER.md
.gitignore
server/package.json
server/package-lock.json
server/src/index.js
server/src/db.js
server/scripts/start.js
server/scripts/migrate.js
server/src/worker.js
server/src/queue.js
server/src/*.js            (all other server/src files, unchanged)
server/migrations/*.sql    (001–004, unchanged)
client/package.json
client/package-lock.json
client/src/ui.jsx
client/src/main.jsx
client/src/style.css
client/vite.config.js
client/index.html
client/public/**           (fonts and any static assets)
*.md                       (README.md, SETUP-WINDOWS.md, etc. — docs only)
```

Do NOT commit: `node_modules/` (both), `server/.env`, `client/.env`,
`client/dist/`, `*.log`, `docker-compose.yml` (local only, harmless if
committed but not used by Render).
