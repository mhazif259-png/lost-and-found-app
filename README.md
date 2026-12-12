# Lost & Found Application

A complete lost-and-found platform for a campus, office or public space. People can
report lost items, register found items, search, get explainable possible matches,
submit claims, chat with the finder and complete a verified handover. Administrators
get analytics, user and report management, audit logs and CSV exports.

This is the upgraded **v2** version. The old single-file/localStorage prototype is
still backed up in `backups/pre-upgrade-*/`, but the live app now uses a real
PostgreSQL database, secure accounts, server-side photos and an audit trail.

## What is inside

| Area | What you get |
|---|---|
| Accounts | Email + password registration, email OTP verification, login, logout, password reset, password change, account deletion |
| Roles | `user`, `finder`, `administrator`, `org_staff` |
| Reports | Lost and found reports, photos (camera on phones), map location, search and filters |
| Matching | Explainable scores from name, category, colour, brand, wording, location, distance, date and photo similarity |
| Claims | Private verification question, evidence, human review, messages, scheduled handover |
| Handover | One-time code (hashed + encrypted), QR code, completion by the finder |
| Notifications | In-app alerts, read/delete, channel preferences, real-time stream, optional email copies |
| AI | Groq chat assistant, AI photo description, browser voice input and spoken replies |
| Admin | Analytics, users, reports, claims, audit log, CSV export, organizations, retention cleanup |
| PWA | Installable app, manifest, service worker, offline app shell |
| Security | bcrypt, PostgreSQL sessions, CSRF tokens, rate limits, Helmet/CSP, private photo access, audit logs |

## Quick start

Full beginner-friendly instructions are in **[SETUP.md](SETUP.md)**.

```powershell
cd C:\Users\THINKPAD\Documents\lost-and-found-app\lost-and-found-app
npm install
npm run db:dev        # start the local PostgreSQL 17 development cluster
npm run db:create     # create the application database (first time only)
npm run migrate       # create/update tables
npm run verify        # check configuration, database, storage and files
npm start             # http://localhost:3000
```

Run the automated tests with:

```powershell
npm test
```

## Useful commands

| Command | Meaning |
|---|---|
| `npm start` | Start the web server |
| `npm run dev` | Start with automatic restart on file changes |
| `npm run db:dev` | Start the bundled local PostgreSQL cluster on port 5433 |
| `node scripts/dev-db.js stop` | Stop the local PostgreSQL cluster |
| `npm run db:create` | Create the database named in `DATABASE_URL` |
| `npm run migrate` | Apply database migrations |
| `npm run migrate:down` | Undo the last migration (development only) |
| `npm run verify` | Read-only environment/deployment self-check |
| `npm test` | Unit tests + full API integration tests |

## Documentation

- **[SETUP.md](SETUP.md)** - install, run, configure and troubleshoot
- **[docs/PHASES.md](docs/PHASES.md)** - what each upgrade phase delivered
- **[docs/SECURITY.md](docs/SECURITY.md)** - security model and known limits
- **[docs/DEPLOYMENT.md](docs/DEPLOYMENT.md)** - production checklist and hosting

## Important safety rules

- Never commit `.env` or share it. It contains your database URL, session secret,
  encryption key, Groq key and SMTP password. `.gitignore` already excludes it.
- Never put an API key inside `public/index.html`. Keys belong only in `.env`.
- Turn off development OTP (`ALLOW_DEV_OTP=false`) and use HTTPS in production.
- Back up the database and `storage/uploads/` together before moving servers.

## Project layout

```
server.js                 entry point (npm start)
src/app.js                Express app, sessions, security headers, startup
src/config.js             environment configuration
src/db.js                 PostgreSQL pool + transaction helper
src/security.js           passwords, OTP, CSRF, sessions, encryption, audit
src/storage.js            photo validation, sharp re-encoding, private files
src/matching.js           explainable matching engine
src/routes/               auth, items, claims, notifications, admin, AI, misc
migrations/               node-pg-migrate schema
public/                   single-page frontend, PWA manifest, service worker, icons
scripts/                  database helpers and deployment self-check
tests/                    matching unit tests + end-to-end API tests
storage/uploads/          uploaded photos (not public)
backups/                  pre-upgrade copy (ignored by git)
```
