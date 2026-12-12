`# SIET HackerRank — Private Community Leaderboard`

A private, community-managed leaderboard for our college's participation in the
**HackerRank Orchestrate — December '26** hackathon
(contest slug `hackerrank-orchestrate-december26`, challenge `are-the-campaigns-working`).

Anyone with the site link can add a participant. Registrations live in a shared
server-side database and survive redeploys, refreshes and leaderboard syncs.
Deletion requires a separate administrator password.

---

## Architecture

| Layer | Choice | Why |
|---|---|---|
| Frontend | Static HTML/CSS/JS in `site/` | No build step, deploys straight to GitHub Pages |
| Hosting | GitHub Pages | Free, versioned, auto-redeploys on every push |
| API | Supabase Edge Function `backend/supabase/functions/api` | Serverless, holds every secret server-side |
| Database | Supabase Postgres (`db/schema.sql`) | Real relational storage, unique constraints, transactions |
| Sync | GitHub Actions cron → `scripts/sync_leaderboard.py` | Runs unattended, no personal computer needed |
| Auth | Signed HMAC session cookie issued by the API | Server-side verification, real expiry |

Request flow:

``
visitor ---> GitHub Pages (static UI)
             |
             +--> POST /api/auth/login ----> Edge Function ----> Postgres
             +--> GET  /api/leaderboard ---> Edge Function ----> Postgres
             +--> POST /api/participants --> Edge Function ----> Postgres
             +--> DELETE /api/participants/:id (admin password) ----> Postgres

HackerRank ---> GitHub Actions (cron) ---> scripts/sync_leaderboard.py
                  ---> POST /api/sync (X-Sync-Token) ---> Edge Function --> Postgres
``

### Why the registry and the scores are separate tables

`participants` holds registrations (username, added_at, added_by, verification).
`leaderboard_stats` holds scores, ranks and problems solved, keyed by
`participant_id`.

A synchronisation therefore **only ever updates rows that already exist in the
registry**. It can never resurrect a deleted participant, never change a
registration date and never add somebody on its own.

---

## Repository layout

`~
site/                         static frontend (deployed to GitHub Pages)
backend/supabase/functions/  Edge Function: api + shared modules
  _shared/core.ts             crypto, hashing, sessions, validation, CORS
  _shared/api.ts              route handlers
  _shared/db-supabase.ts      Postgres adapter (PostgREST + RPC)
  _shared/hr.ts               HackerRank username existence probe
  api/index.ts                entrypoint
db/schema.sql                 tables, RLS, helper functions
scripts/sync_leaderboard.py   HackerRank fetch + push (run by GitHub Actions)
.github/workflows/            deploy-pages.yml, sync-leaderboard.yml
docs/                         ARCHITECTURE.md, SETUP.md, TESTING.md
`~

---

## Required configuration

### Repository secrets (Settings → Secrets and variables → Actions)

| Secret | Purpose |
|---|---|
| `HR_EMAIL` | HackerRank account used to read the leaderboard |
| `HR_PASSWORD` | Password for that account |
| `LEADERBOARD_API_URL` | Base URL of the deployed Edge Function |
| `SYNC_TOKEN` | Shared secret the sync workflow authenticates with |
| `GH_PAT` | Token used by workflows that need to push commits |

### Repository variables (Settings → Secrets and variables → Actions → Variables)

| Variable | Value |
|---|---|
| `API_BASE_URL` | Base URL of the Edge Function, injected into the browser bundle |
| `HR_CONTEST` | `hackerrank-orchestrate-december26` |
| `HR_CHALLENGE` | `are-the-campaigns-working` |

### Edge Function secrets (supabase secrets set)

| Secret | Purpose |
|---|---|
| `ACCESS_CODE_HASH` | Hash of the community access code (PBKDF2). Plain `ACCESS_CODE` is also supported. |
| `DELETE_ADMIN_PASSWORD_HASH` | Hash of the administrator deletion password. Plain `DELETE_ADMIN_PASSWORD` is also supported. |
| `SESSION_SECRET` | HMAC key for session cookies |
| `SYNC_TOKEN` | Must match the GitHub secret of the same name |
| `ALLOWED_ORIGINS` | Comma-separated list of origins allowed to call the API |

---

## Participant registration and deletion

**Add** — any visitor, no account needed beyond the site access code.
The username is normalised (trimmed + lowercased) and the database enforces
uniqueness on the normalised value, so `Sriram` and `sriram` cannot both
exist. The API verifies the handle against HackerRank's public profile endpoint
and refuses unknown handles; if HackerRank is unreachable the participant is
stored as `pending` rather than being accepted or rejected on a guess.

**Delete** — every row has a delete button. The confirmation dialog asks for the
administrator password. The password is compared server-side with PBKDF2
(PBKDF2-HMAC-SHA256, 210k iterations) in constant time, and the endpoint is
rate limited to 8 attempts per 5 minutes per client. The browser never receives
the password, the hash or any credential material.

---

## Synchronisation frequency

GitHub Actions runs `scripts/sync_leaderboard.py` every 30 minutes
(`17,47 * * * *`). It can also be triggered on demand from the Actions tab
(`workflow_dispatch`). If a sync fails, the previous scores stay exactly as
they were - the script never writes partial data.

---

## Local development

`~
# serve the frontend
python3 -m http.server 8080 --directory site

# point the frontend at a local API
#   edit site/assets/js/config.js -> API_BASE

# run one sync manually
export HR_EMAIL=... HR_PASSWORD=... LEADERBOARD_API_URL=... SYNC_TOKEN=...
python3 scripts/sync_leaderboard.py
`~

---

## Security notes

- No credential is ever committed, printed or embedded in browser JavaScript.
- The database is only reachable through the Edge Function; RLS is enabled and
  no `anon`/`authenticated` grants exist, so there is no public database API
  that could be used to bypass the administrator password.
- Sessions are HMAC-signed, expire after 12 hours and are renewed on login.
- The GitHub token used during development was exposed in chat and **must be
  rotated** before the project is used in anger. See `docs/SETUP.md`.
