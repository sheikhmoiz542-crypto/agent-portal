# Shift Desk

Internal admin + agent portal for break booking, weekly schedules, link
submission, follow-ups, live activity, leaderboards, reports and EOD reports.

Live: https://shiftdesk.duckdns.org/login (Oracle E2, branch `oracle-prod`).

## Architecture

- `server.js` — Express composition root: auth/session handling, routes, and
  page rendering. Pure shift/schedule/link helpers live in
  `lib/portal-utils.js` and are covered by `tests/portal.test.js`.
- SQLite (`database.db`) in WAL mode with `schema_migrations` recording the
  applied backend phases. Indexes cover link, break and audit lookups.
- Auth is DB-backed: signed cookies carry a session version that is checked
  against the users table on every request, so deactivation and password
  resets invalidate old sessions immediately.
- Break state is server-side (`break_state`), with `break_log` as history.
  Admin actions are recorded in `audit_log` and shown as Recent Activity.
- Legacy files (`public/index.html`, `public/app.js`, `db.js`, `test.js`,
  `views/admin.ejs`) are unreachable legacy code kept only for history; the
  server returns 404 for the legacy SPA assets.

## Run locally

```bash
npm ci
COOKIE_SECRET=devsecret COOKIE_SECURE=false PORT=3000 npm start
npm test
```

Environment:

- `COOKIE_SECRET` — required in production; signs auth/CSRF cookies.
- `COOKIE_SECURE=false` — only for local HTTP testing. Production HTTPS keeps
  Secure cookies on.
- `BOOTSTRAP_ADMIN_PASSWORD` — only used to create the Owner when the users
  table is empty. No default accounts are seeded.
- `PORT` — defaults to 3000.

## Deploy (Oracle E2)

1. Back up the live DB (`scripts/backup-db.sh` or a dated copy).
2. Push to `oracle-prod`, then on E2: `git pull --ff-only`.
3. `node --check server.js`, restart `shift-desk`, verify `/healthz`,
   `/login`, and file hashes against the tested build.

Rollback: check out the previous commit on E2 and restart; restore the
pre-deploy DB backup only if a migration must be undone.

## Backups

Backup is the simple Owner-only download: on the manager page, the
**Download Database Backup** button downloads a dated `.db` copy in one
click. The server checkpoints WAL first so the downloaded file is complete.
`scripts/backup-db.sh` remains available for manual server-side copies.

Restore: stop `shift-desk`, replace `database.db` with the backup file
(remove any `database.db-wal`/`database.db-shm`), start the service, and
check `/healthz`.

## Health

`GET /healthz` returns `{ ok: true, db: "ok" }` when the database answers.
