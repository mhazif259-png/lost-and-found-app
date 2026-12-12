# Lost & Found — setup guide

This is a complete, database-backed Lost & Found application:

- report lost items and register found items
- private verification questions for found items
- explainable possible matches (never automatic approval)
- claims reviewed by a human, with an encrypted handover code
- private messages between the claimant and the finder
- email verification codes and password reset
- an AI assistant, AI photo description, voice input and spoken replies
- QR codes for item links and handovers
- administrator dashboard, analytics, organizations and CSV exports
- installable PWA with an offline app shell

Everything runs from one Node.js server with PostgreSQL.

---

## 1. What you need

| Thing | Notes |
|---|---|
| Node.js 18 or newer | Node 20+ recommended. Check with `node -v`. |
| PostgreSQL 14+ | Two options below: an embedded development database (no admin rights) or a normal PostgreSQL install / cloud database. |
| Git (optional) | Only needed if you want version control. The app does not require it. |

You do **not** need Python, Alembic, Docker, or a paid service to run it locally.

---

## 2. Quick start on Windows (no administrator rights)

Open PowerShell in the project folder (the folder that contains `package.json`).

### Step 1 — Install packages

```powershell
npm install
```

### Step 2 — Create your private `.env`

```powershell
Copy-Item .env.example .env
```

Open `.env` in VS Code. Replace the two secret placeholders with long random values:

```powershell
node -e "console.log(require('crypto').randomBytes(48).toString('base64url'))"
```

Run that command twice: once for `SESSION_SECRET`, once for `APP_ENCRYPTION_KEY`.
They must be different, at least 32 characters each.

Never commit, upload or share `.env`. It is already listed in `.gitignore`.

### Step 3 — Start a development PostgreSQL database

The project includes a real PostgreSQL 17 server for local development, downloaded as
an npm package, so it works without installing PostgreSQL and without admin rights.

Open a **second** terminal and leave it running:

```powershell
npm run db:dev
```

This listens on `127.0.0.1:5433` and stores data in `.pgdata/`.
The default `DATABASE_URL` in `.env.example` already matches it:

```text
postgres://postgres@127.0.0.1:5433/lostfound
```

If you use a normal PostgreSQL installation or a cloud database instead, change
`DATABASE_URL` and skip `npm run db:dev`.

### Step 4 — Create the database and tables

In the first terminal:

```powershell
npm run db:create
npm run migrate
```

`db:create` creates the `lostfound` database if it does not exist. `migrate` creates
all tables and the three clearly-marked sample cards.

### Step 5 — Check the setup

```powershell
npm run verify
```

This checks Node, secrets, database, upload folder, PWA files and encryption without
changing any data. Fix anything marked `[FAIL]`, then continue.

### Step 6 — Start the app

```powershell
npm start
```

Open **http://localhost:3000** in your browser. Do not use VS Code Live Server;
the app must be served by Node so the API and cookies work.

---

## 3. Turn features on

Restart the server after changing `.env`.

| Feature | What to do |
|---|---|
| AI chat and AI photo description | Create a free key at <https://console.groq.com/keys> and put it in `GROQ_API_KEY`. Leave blank to keep AI off; the rest of the app still works. |
| Email verification codes | Fill `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASS`, `MAIL_FROM`. For Gmail, use a Google **App password**, not your normal password. |
| Development codes without email | With SMTP empty and `ALLOW_DEV_OTP=true`, the code is shown by the app and printed in the server log. Never enable this in production. |
| Administrator account | Put the email in `ADMIN_EMAILS` **before** registering. When that email is verified it receives the `administrator` role. Use commas for several emails. |
| Push-style live updates | Nothing to configure. The app uses Server-Sent Events; the browser reconnects automatically. |
| Install as an app (PWA) | Open the site in Chrome/Edge on desktop or Android and choose **Install**. HTTPS (or localhost) is required. iOS uses Safari’s **Add to Home Screen**. |
| Map view | Uses OpenStreetMap tiles through Leaflet. No key needed. |

Production must use HTTPS. See `docs/DEPLOYMENT.md`.

---

## 4. Accounts and roles

| Role | Can do |
|---|---|
| User | Report items, search, claim found items, message, manage their account. |
| Finder | The default reporting role. Assigned automatically with User on registration. |
| Organization staff | Manage reports and claims for their organization. An administrator assigns the organization and role. |
| Administrator | Dashboard, analytics, users, reports, claims, organizations, audit log, CSV exports, retention. |

Passwords are hashed with bcrypt. Emails are verified with a 6-digit one-time code.
The handover code is stored hashed **and** encrypted, and is shown only to the
claimant, the reporter and administrators.

---

## 5. Tests

```powershell
npm test
```

The integration suite starts its own server on port `3101` and uses the same
PostgreSQL database. It creates temporary users and items and removes them
afterwards. The matching tests are pure unit tests and need no database.

Keep the development database running while tests run.

Current coverage includes:

- CSRF rejection for guests
- registration, email OTP, login and logout
- found-item creation, photo upload, search and private-answer hiding
- private lost reports
- claim submission, human review, handover code, handover QR
- private messages
- profile and notification preferences
- notification suppression and read/delete
- administrator access, analytics and CSV export
- AI validation and QR safety
- uncompressed SSE
- PWA caching headers
- explainable matching and item QR
- password reset
- password change signing out other devices
- account deletion

---

## 6. Backup and restore (Windows)

### Database backup

Using the embedded PostgreSQL binaries:

```powershell
$pg = "node_modules\@embedded-postgres\windows-x64\native\bin\pg_dump.exe"
& $pg --format=custom --file="backup-$(Get-Date -Format yyyyMMdd-HHmm).dump" "postgres://postgres@127.0.0.1:5433/lostfound"
```

If you use a normal PostgreSQL install, add `pg_dump` to `PATH` and run:

```powershell
pg_dump --format=custom --file=backup.dump "postgres://USER:PASSWORD@HOST:5432/lostfound"
```

### Database restore

```powershell
$pg = "node_modules\@embedded-postgres\windows-x64\native\bin\pg_restore.exe"
& $pg --clean --if-exists --no-owner --dbname "postgres://postgres@127.0.0.1:5433/lostfound" "backup-20261209-1200.dump"
```

### Uploaded photos

Photos live in `storage/uploads/` by default. Copy the whole `storage/` folder
with your database backup so photos and rows stay in sync.

### Safest full copy

1. Stop the app (`Ctrl+C`).
2. Stop PostgreSQL (`node scripts/dev-db.js stop`, or stop the Windows service).
3. Copy the `storage/` folder and your database dump.
4. Restart PostgreSQL and the app.

The `backups/` folder and `.pgdata/` are already ignored by `.gitignore`.

---

## 7. Troubleshooting

| Problem | Fix |
|---|---|
| `ECONNREFUSED 127.0.0.1:5433` | The development database is not running. Start `npm run db:dev` in another terminal, or check `DATABASE_URL`. |
| `database "lostfound" does not exist` | Run `npm run db:create`. |
| `Configuration problems: ...` | `SESSION_SECRET` or `APP_ENCRYPTION_KEY` is missing or shorter than 32 characters. |
| Login says the email is not verified but no email arrives | Configure SMTP, or in development keep `ALLOW_DEV_OTP=true` and use the code shown in the app/server log. |
| AI says it is unavailable | `GROQ_API_KEY` is missing, invalid or rate-limited. The rest of the app keeps working. |
| Camera does not open | Browsers require HTTPS or `localhost` for camera access. |
| PWA install button does not appear | Use Chrome/Edge, open over HTTPS or `localhost`, and make sure `manifest.webmanifest` and `sw.js` return 200. |
| Port 3000 is busy | Change `PORT` in `.env` and `APP_URL` to match, then restart. |
| `npm test` fails to connect | Start the development database first. |
| Photos disappear after moving the project | `STORAGE_DIR` is relative. Keep the `storage/` folder with the app or set an absolute path. |

---

## 8. Project structure

```text
server.js                 entry point (npm start)
src/app.js                Express setup, security headers, sessions, routes
src/config.js             environment configuration and validation
src/db.js                 PostgreSQL pool and transactions
src/security.js           hashing, CSRF, roles, OTP, encryption, audit
src/storage.js            private image storage and image normalisation
src/matching.js           explainable matching algorithm
src/notifications.js      in-app notifications and optional email copies
src/realtime.js           Server-Sent Events
src/mailer.js             SMTP and email templates
src/routes/               auth, items, claims, admin, AI, misc, notifications
migrations/               node-pg-migrate schema migrations
public/                   single-page frontend, manifest, service worker, icons
scripts/                  database helpers and environment verification
tests/                    API integration and matching unit tests
docs/                     phases, security, deployment and API notes
```

---

## 9. Security rules for you

- Never put API keys or passwords inside `public/index.html` or any browser file.
- Never upload `.env`, backups or `.pgdata/` to GitHub.
- Rotate any key that has ever been shared, committed or pasted into a chat.
- Use HTTPS and `NODE_ENV=production` on the public internet.
- Keep `ALLOW_DEV_OTP=false` in production.
- Review claims by hand. Match scores and AI answers are hints, never proof.

---

## 10. What still needs your action

These cannot be completed without your accounts or decisions:

1. Rotate the Groq key if the old one was ever exposed, then put the new key in `.env`.
2. Configure SMTP to test real verification and reset emails end-to-end.
3. Choose a production host and PostgreSQL provider, then follow `docs/DEPLOYMENT.md`.
4. Set production secrets, a real domain, HTTPS and `ALLOW_DEV_OTP=false`.
5. Optionally add an SMS provider, a malware scanner (ClamAV variables already exist) and external security testing.

The application is only marked complete for features that are implemented and
tested. Production email delivery, hosting and key rotation require the steps above.
