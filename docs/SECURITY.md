# Security notes

This document explains the security controls in the application, the trust boundaries,
and the checks to complete before going public. It deliberately describes limits as
well as protections.

---

## 1. Assets to protect

- account passwords and password hashes
- email addresses, phone numbers and cities
- private lost reports
- found-item verification questions and answers
- claims and private messages
- handover codes
- uploaded photos
- administrator actions and audit records
- server secrets (`SESSION_SECRET`, `APP_ENCRYPTION_KEY`, `GROQ_API_KEY`, SMTP password)

---

## 2. Trust boundaries

| Boundary | Rule |
|---|---|
| Browser ↔ server | The browser is untrusted. Every authorisation decision happens on the server. |
| Server ↔ PostgreSQL | Private network or TLS. Credentials live only in the server environment. |
| Server ↔ Groq | The server calls Groq. API keys never reach the browser. |
| Server ↔ SMTP | The server sends email. SMTP credentials never reach the browser. |
| Server ↔ filesystem | Uploaded files are stored outside `public/` and served through an authorised route. |

---

## 3. Authentication

- Emails are normalised to lower case and unique by a case-insensitive index.
- Passwords are hashed with **bcrypt** (`BCRYPT_ROUNDS`, default 12).
- Passwords must be 8–128 characters.
- Registration requires a 6-digit email code before login is allowed.
- Login compares against a dummy hash when the account does not exist, reducing
  timing differences between “unknown email” and “wrong password”.
- Login and registration are rate-limited per IP.
- Password reset codes are single-use, expire after `OTP_TTL_MINUTES`, allow a limited
  number of attempts, and are rate-limited.
- Password reset signs out every session for the account.
- Password change signs out other devices and keeps the current one.
- A suspended or deleted account cannot sign in, and an existing session is rejected on
  the next request.
- Account deletion requires the current password.

### OTP storage

Codes are hashed with bcrypt before storage. Expired codes are deleted by a periodic
cleanup task. Development codes are returned only when `NODE_ENV !== production` and
`ALLOW_DEV_OTP=true`; production refuses to start with dev OTP enabled.

---

## 4. Sessions and cookies

- Sessions are stored in PostgreSQL through `connect-pg-simple`.
- The cookie is `HttpOnly`, `SameSite=Lax`, and `Secure` in production.
- Session IDs are regenerated after login and email verification to prevent fixation.
- The session lifetime is `SESSION_DAYS` (default 7), with rolling renewal.
- Expired sessions are deleted periodically.
- Logout destroys the server-side session and clears the cookie.
- The app validates `SESSION_SECRET` at startup and refuses to run with a missing or
  short secret.

---

## 5. CSRF

State-changing API requests require:

1. a same-origin `Origin` header (when present), and
2. an `X-CSRF-Token` header matching the token stored in the session.

The token is issued by `GET /api/auth/me` and refreshed after login/logout and account
changes. Only read-only endpoints are exempt: `/api/chat`, `/api/describe`,
`/api/config`, `/api/health`, `/api/qr` and `/api/status`. GET, HEAD and OPTIONS are
always allowed.

---

## 6. Roles and authorisation

Roles: `user`, `finder`, `administrator`, `org_staff`.

| Action | Who |
|---|---|
| View active found items | Anyone |
| View a private lost report | Owner or administrator |
| Edit/delete a report | Reporter, organisation staff for their organisation, administrator |
| Submit a claim | Verified signed-in user who is not the reporter |
| See claims for an item | Reporter, organisation staff for that organisation, administrator |
| Review a claim | Reporter, organisation staff for that organisation, administrator |
| See a handover code or QR | Claimant, reporter, administrator |
| Schedule/complete a handover | Reporter, organisation staff for that organisation, administrator |
| Read/write claim messages | Claimant, reporter, organisation staff for that organisation, administrator |
| Admin dashboard and exports | Administrator |
| Manage organisations | Administrator |

Administrator access is granted by `ADMIN_EMAILS` at registration/verification. An
administrator cannot suspend themselves or remove their own administrator role through
the dashboard.

Every object-level permission is checked on the server; hiding a button in the UI is
never treated as protection.

---

## 7. Input validation and database safety

- Every write endpoint validates input with **Zod**.
- All SQL uses parameterised queries. Search terms are passed as parameters, never
  concatenated into SQL.
- Numeric pagination values are clamped.
- Text fields have explicit maximum lengths.
- JSON request bodies are limited to 8 MB; URL-encoded bodies to 1 MB.
- Malformed JSON returns a safe 400 response.

---

## 8. Uploaded photos

- Uploads are accepted as JPEG, PNG or WebP data URLs or multipart files.
- The MIME type is checked, but the real defence is **re-encoding** every image through
  `sharp` to JPEG. This strips embedded scripts and metadata.
- `sharp` enforces a pixel limit and a file-size limit.
- Files are stored under `storage/uploads/` (outside `public/`) with random UUID names.
- The download route checks report visibility before sending a file.
- Responses send `X-Content-Type-Options: nosniff`.
- Public found-item photos are cacheable; private photos use private caching.
- An optional ClamAV stream scan can be enabled with `CLAMAV_HOST`/`CLAMAV_PORT`.
- Deleting a report or account removes the related files and image rows.

**Limitation:** without ClamAV configured, files are validated and re-encoded but not
scanned by an antivirus engine.

---

## 9. Secrets and encryption

- Secrets live only in environment variables / `.env`, never in browser files.
- `.env` is ignored by `.gitignore`. `.env.example` contains placeholders only.
- `SESSION_SECRET` and `APP_ENCRYPTION_KEY` must each be at least 32 characters.
- The handover code is stored twice:
  - bcrypt hash for verification, and
  - AES-256-GCM ciphertext for authorised display.
- Plain handover codes are returned only to the claim participants and administrators.
- Handover codes are masked in notification email copies.
- Startup fails when required configuration is missing or unsafe in production.

---

## 10. Rate limiting

| Scope | Limit |
|---|---|
| All `/api` requests | 300 per minute per IP |
| Login | 12 per 15 minutes |
| Registration | 10 per hour |
| OTP send/resend/verify | 8 per 10 minutes |
| Password reset | 8 per hour |
| AI chat/describe | 20 per minute |
| Claim submission | 20 per hour |
| Messages | 30 per minute |
| Handover attempts | 15 per 10 minutes |
| Handover QR | 60 per minute |
| Public QR | 60 per minute |

Limits are skipped only when `NODE_ENV=test`, so the automated suite is deterministic.
Rate limiting is in-process; multi-instance deployments should add a shared store or
proxy-level limits.

---

## 11. HTTP security headers

`helmet` sets:

- Content Security Policy: default `self`; scripts self + inline + unpkg; styles self +
  inline + Google Fonts + unpkg; images self + data + blob + unpkg + OpenStreetMap;
  connections self; no objects; no framing.
- `Referrer-Policy: strict-origin-when-cross-origin`
- HSTS in production
- `X-Content-Type-Options: nosniff`
- `X-Frame-Options` / `frame-ancestors 'none'`
- `x-powered-by` disabled

The CSP keeps the existing inline-handler design working. Before a strict security
review, consider moving inline handlers to external files and adding Subresource
Integrity to third-party assets. Third-party scripts are limited to Leaflet from
unpkg; fonts are from Google Fonts.

---

## 12. Privacy and retention

- Lost reports are private to their owner and administrators.
- Finders do not receive a lost reporter’s private description; they receive a
  reduced view and a link to their own found report.
- Found-item verification answers are never returned by the API, only a boolean
  `hasVerificationAnswer`.
- AI endpoints never receive private verification answers.
- Account deletion removes personal profile fields, archives report structure,
  deletes image files, and invalidates login.
- Administrators can preview and run retention cleanup for deleted reports,
  notifications and audit events older than the configured thresholds.
- Public stats expose only aggregate counts.

---

## 13. Audit logging

Audit events include authentication, failed logins, OTP resends, profile changes,
password changes/resets, report creation/update/deletion, claim submission/review,
handover scheduling/completion, failed handover codes, admin user changes, organisation
changes, exports, retention runs and account deletion.

Each event records actor, action, entity, IP, user agent, timestamp and a small metadata
object. Audit entries must not contain passwords, OTP codes or handover codes.

**Limitation:** audit logs are stored in the same database. A production deployment
should ship them to append-only external storage and alert on sensitive actions.

---

## 14. AI safety

- The Groq key stays on the server.
- The assistant receives only public report summaries supplied by the client, capped in
  length, and is told to treat them as untrusted text.
- The system prompt states that match scores are not proof of ownership and private
  answers must not be revealed.
- AI endpoints are rate-limited.
- AI output is never used to approve a claim or change account state.
- The UI labels AI output as assistance, not verification.

---

## 15. Matching and claim integrity

- Matching is deterministic and explainable.
- Scores are indicators with human-readable reasons.
- The UI and API include an explicit “not proof of ownership” disclaimer.
- A claim is approved only by a human with the right role.
- Approval creates a single handover per claim.
- Completing a handover requires the correct code and happens exactly once.
- Approving one claim rejects the other waiting claims for the same item.
- Sample items cannot be claimed.

---

## 16. PWA safety

- The service worker never caches `/api/` responses.
- Only the app shell and public icons/manifest are cached.
- Responses with `no-store` or `private` cache headers are not cached.
- A new service-worker version deletes older caches.
- Signing out therefore cannot expose another user’s private data from a cached API
  response.

---

## 17. Logging

- The central error handler logs server errors but returns a generic message.
- Development OTP delivery logs only the recipient and subject, not the code.
- Secrets, passwords, codes and full tokens are never logged.
- Production should send logs to a central service, set retention, and alert on spikes
  in failed logins, 5xx responses and failed handover attempts.

---

## 18. Production checklist

- [ ] `NODE_ENV=production`
- [ ] `ALLOW_DEV_OTP=false`
- [ ] `APP_URL` uses `https://`
- [ ] `SESSION_SECRET` and `APP_ENCRYPTION_KEY` are unique, random, 32+ characters
- [ ] `TRUST_PROXY=1` behind a reverse proxy, `0` otherwise
- [ ] `FORCE_HTTPS=true` behind a proxy that sets `X-Forwarded-Proto`
- [ ] PostgreSQL uses TLS and a least-privilege user
- [ ] Automated database and upload backups are tested by restoring
- [ ] SMTP uses an app password and a verified sender
- [ ] `ADMIN_EMAILS` is correct and minimal
- [ ] Groq key is rotated and stored in the host’s secret manager
- [ ] Logs are collected and retained with alerts
- [ ] Retention policy matches your legal/privacy obligations
- [ ] A privacy notice and terms are reviewed for your jurisdiction
- [ ] An external penetration test is scheduled
- [ ] ClamAV or a cloud malware scanner is enabled if uploads are public
- [ ] Proxy-level rate limits are added for multi-instance deployments
- [ ] SSE/pub-sub is added if you run more than one app instance
- [ ] Dependencies are reviewed and updated (`npm audit`, `npm outdated`)
- [ ] An incident-response contact and rollback plan exist

---

## 19. Known limitations

- In-process rate limiting and SSE are single-instance designs.
- Third-party CDN assets (Leaflet, Google Fonts) are allowed by CSP; use SRI or
  self-host them for a stricter posture.
- The CSP permits inline scripts to preserve the original frontend. Tightening it is a
  good follow-up once handlers are externalised.
- Email delivery and malware scanning are only as good as the external services you
  configure.
- No automated dependency or container scanning is included.
- This document is a practical engineering summary, not a formal certification.
