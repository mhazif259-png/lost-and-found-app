# Delivery phases

The upgrade was carried out in phases so that each layer could be tested before the
next one was added. This page records what was delivered, what was verified, and what
remains outside the codebase.

Status legend: **Done** = implemented and exercised by tests or a browser smoke test.
**Needs you** = requires an external account, secret or hosting decision.

---

## Phase 1 — Database, accounts and core flows

**Status: Done**

### Delivered

- PostgreSQL schema created with `node-pg-migrate` (not Alembic), including:
  `organizations`, `users`, `roles`, `user_roles`, `items`, `item_images`, `claims`,
  `handovers`, `otp_codes`, `notifications`, `messages`, `audit_logs`, `sessions`.
- Connection pool (`pg`) with transactions and health check.
- Registration, email OTP verification, login, logout.
- Password reset by emailed code.
- Password change and account deletion.
- Session storage in PostgreSQL with HTTP-only cookies.
- CSRF tokens (double-submit) and origin checks for state-changing API calls.
- Roles: User, Finder, Administrator, Organization staff.
- Administrator role granted from `ADMIN_EMAILS`.
- Item CRUD for lost and found reports.
- Search, pagination and category filters.
- Private verification question + bcrypt-hashed answer for found items.
- Lost reports visible only to their owner (and administrators).
- Claims submitted by users, reviewed by a human.
- Handover code generated on approval, stored hashed and AES-GCM encrypted.
- Handover completion verifies the code exactly once.
- Private claimant ↔ reporter messages.
- Secure image upload with `sharp` re-encoding and private file storage.
- Deterministic, explainable matching (name, description, category, colour, brand,
  location, map distance, date, perceptual hash).
- Notifications and Server-Sent Events.
- Admin analytics, users, reports, claims, organizations, audit log, CSV export,
  retention dry-run/cleanup.
- AI assistant and AI photo description kept, proxied through the server.
- Public QR generation and per-item QR codes.
- One-time import of the old browser `localStorage` data.
- Health and public-stats endpoints.

### Verified

- `npm test` — API integration suite and matching unit tests.
- Browser smoke test — 39/39 checks with no console errors, desktop and mobile.
- Image access, private answers and lost-report visibility checked by tests.

---

## Phase 2 — Notifications, profile and account safety

**Status: Done**

### Delivered

- Notification preferences (`matches`, `claims`, `status`, `handovers`, `email`).
- Preference-aware notification creation.
- Mark notifications read and delete notifications.
- Optional email copies of notifications, sent only when SMTP is configured and the
  user turned email copies on.
- Handover codes masked in email copies.
- Profile editing (name, phone, city).
- Password reset invalidates all sessions for the account.
- Password change invalidates other sessions but keeps the current device signed in.
- Account deletion removes personal data, archives non-personal report structure and
  deletes uploaded image files.
- Idempotent browser logout and account-deletion flows refresh the CSRF token.

### Verified

- Profile and preference tests.
- Notification suppression test.
- Notification read/delete test.
- Password reset test.
- Other-device session invalidation test.
- Account deletion test.

---

## Phase 3 — Security, matching, photos, claims and AI

**Status: Done**

### Delivered

- Helmet security headers and a Content Security Policy that allows the existing
  design, Leaflet/OpenStreetMap and Google Fonts while blocking objects and framing.
- HSTS and optional HTTPS redirect in production.
- Compression that never buffers Server-Sent Events.
- Global API rate limit plus stricter limits for login, registration, OTP, reset,
  AI, claims, messages and handovers.
- Timing-reduced login comparison.
- OTP expiry, attempt limits, resend delay and per-email windows.
- CSRF exemption limited to read-only AI/config/health/QR endpoints.
- Parameterised SQL everywhere.
- Zod validation on every write endpoint.
- Multer file limits, MIME allow-list, `sharp` re-encoding, pixel limit and an
  optional ClamAV stream-scan hook.
- Images served only through an authorisation-checked endpoint.
- Audit logging for authentication, reports, claims, handovers, admin changes,
  exports and deletion.
- Matching scores include human-readable reasons and a “not proof of ownership”
  disclaimer.
- Match notifications never expose a lost reporter’s private description to a finder.
- Handover QR is available only to the claimant, reporter or administrator.
- AI endpoints are public for compatibility, rate-limited, and never receive private
  verification answers.
- PWA service worker never caches `/api/` responses.

### Verified

- Matching unit tests: tokens, similarity, distance, perceptual hash, scoring,
  ranking and weak-match filtering.
- API test for explainable matches, item QR and multipart photo replacement.
- Integration tests for handover, handover QR, messages, AI validation and SSE.

---

## Phase 4 — Responsive frontend, admin dashboard and PWA

**Status: Done**

### Delivered

- API-driven single-page frontend while preserving the original visual design,
  colours, navigation and feature routes.
- Views for home, search, item details, matches, reports, claims, messages,
  notifications, account, legal, map, admin and sign-in.
- Claim page with handover code, QR display, scheduling and completion.
- Admin dashboard tabs: overview, users, reports, claims, organizations, audit.
- Analytics totals, 14-day activity and item status counts.
- CSV exports for reports, claims and users.
- Organization create/delete and staff assignment through user editing.
- Retention dry-run and execute controls.
- Responsive layout with no horizontal overflow on desktop or mobile.
- PWA manifest, icons, maskable icon and service worker.
- Offline app-shell fallback without caching private API data.

### Verified

- Browser smoke test: 39/39 checks, no console errors.
- Mobile and desktop viewport checks for horizontal overflow.
- PWA asset and cache-header tests.

---

## Phase 5 — Hardening, verification and documentation

**Status: Done**

### Delivered

- Environment self-check: `npm run verify` (Node version, secrets, production flags,
  optional services, upload folder, frontend files, migrations, database connectivity,
  migration status, encryption round-trip and password hashing).
- Test command now runs all test files: `npm test`.
- Documentation set:
  - `SETUP.md` — beginner Windows setup, features, backup/restore, troubleshooting.
  - `docs/PHASES.md` — this file.
  - `docs/SECURITY.md` — controls, threat model and production checklist.
  - `docs/DEPLOYMENT.md` — hosting, HTTPS, migrations, backups and monitoring.
  - `docs/API.md` — endpoint summary.
- Sample data is clearly marked and cannot be claimed.
- `.env.example` contains placeholders only; real secrets stay in `.env`.
- `.gitignore` excludes `.env`, backups, `.pgdata/`, uploads and logs.

### Verified

- `npm run verify` passes all checks on the development machine.
- `npm test` passes all 24 tests (17 integration + 7 matching unit tests).
- Existing data from the pre-upgrade application was backed up before changes.

---

## Needs your action

| Item | Why it cannot be done here |
|---|---|
| Rotate the Groq API key | It is tied to your Groq account. The old value was removed from `.env.example`; replace it privately in `.env`. |
| Configure SMTP | Requires your email provider and an app password. Development OTP works without it. |
| Production hosting and HTTPS | Requires a host, domain and database provider. Follow `docs/DEPLOYMENT.md`. |
| Production secrets | Must be generated and stored by you in the host’s secret manager. |
| SMS / mobile OTP | Requires a paid or free SMS provider account. |
| Malware scanner | ClamAV variables exist; a running ClamAV service is needed. |
| External penetration test | Best done by an independent tester against the deployed site. |

---

## Honest limitations

- Match scores are heuristic hints. They never prove ownership and never approve a
  claim automatically.
- AI output can be wrong. It is presented as assistance, not as verification.
- Email delivery is untested end-to-end until SMTP is configured.
- The development PostgreSQL helper is for local use only; production needs a
  managed or self-hosted PostgreSQL service with backups.
- Rate limiting is in-process. Behind multiple server instances, use a shared store
  (for example Redis) or enforce limits at the proxy.
- SSE connections are in-process. For multiple instances, add a pub/sub layer.
