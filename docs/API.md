# API summary

All responses are JSON unless stated otherwise. Errors use:

```json
{ "error": "A human-readable message." }
```

Authentication uses the `lf.sid` session cookie. For state-changing requests, include
the CSRF token from `GET /api/auth/me`:

```http
X-CSRF-Token: <token>
```

The API is also protected by same-origin checks, rate limits and role checks.

---

## Authentication

| Method | Path | Notes |
|---|---|---|
| GET | `/api/auth/me` | Current user, CSRF token, unread count, feature flags. Always call first. |
| POST | `/api/auth/register` | `{ email, password, fullName, phone?, city? }`. Sends an OTP. |
| POST | `/api/auth/resend` | `{ email, purpose: "register" \| "reset" }` |
| POST | `/api/auth/verify` | `{ email, code }`. Verifies and signs in. |
| POST | `/api/auth/login` | `{ email, password }` |
| POST | `/api/auth/logout` | Destroys the session. |
| POST | `/api/auth/password/forgot` | `{ email }`. Generic response. |
| POST | `/api/auth/password/reset` | `{ email, code, newPassword }`. Signs out all sessions. |
| PATCH | `/api/auth/me` | `{ fullName?, phone?, city?, notificationPrefs? }` |
| POST | `/api/auth/password/change` | `{ currentPassword, newPassword }`. Signs out other devices. |
| DELETE | `/api/auth/me` | `{ password }`. Deletes personal data. |

Development only: when SMTP is absent and `ALLOW_DEV_OTP=true`, responses include
`devCode`. Production never returns codes.

---

## Items

| Method | Path | Notes |
|---|---|---|
| GET | `/api/items` | Query: `kind=found\|lost\|all`, `q`, `category`, `mine=true`, `scope=org`, `all=true`, `limit`, `offset`. |
| GET | `/api/items/:id` | Item detail plus `canManage` and `myClaim`. |
| GET | `/api/items/:id/matches` | Signed-in owner/staff only. Explainable matches. |
| GET | `/api/items/:id/qr` | PNG QR code for the item link. |
| POST | `/api/items` | Verified user. Body includes `kind`, `name`, `category`, `description`, optional `brand`, `color`, `location`, `lat`, `lng`, `occurredAt`, `storageLocation`, `verificationQuestion`, `verificationAnswer`, `photo` (data URL). |
| PATCH | `/api/items/:id` | Owner/staff. Partial fields and status. |
| DELETE | `/api/items/:id` | Owner/staff. Archives the report and deletes photos. |
| POST | `/api/items/:id/image` | Multipart field `photo`. Replaces the report photo. |
| GET | `/api/images/:id` | Authorised photo delivery, `image/jpeg`. |

Found items require a private verification question and answer. Answers are never
returned. Lost reports are private to their owner and administrators.

---

## Claims and handovers

| Method | Path | Notes |
|---|---|---|
| POST | `/api/items/:id/claims` | `{ answer?, evidence? }`. Verified user. |
| GET | `/api/claims/mine` | Claims submitted by the current user. |
| GET | `/api/items/:id/claims` | Reporter/staff view of claims for an item. |
| GET | `/api/claims/:id` | Claim detail with `canReview`, `isClaimant`, `isReporter`. |
| DELETE | `/api/claims/:id` | Claimant/admin. Only while `submitted`. |
| PATCH | `/api/claims/:id/review` | `{ decision: "approve" \| "reject", note? }`. Human review only. |
| GET | `/api/claims/:id/handover` | Code visible to claimant, reporter and admins. |
| GET | `/api/claims/:id/handover/qr` | PNG of the handover code for participants. |
| PATCH | `/api/claims/:id/handover` | Reporter/staff. `{ scheduledAt?, location? }`. |
| POST | `/api/claims/:id/handover/complete` | Reporter/staff. `{ code }`. Completes once. |
| GET | `/api/claims/:id/messages` | Participants only. |
| POST | `/api/claims/:id/messages` | Participants only. `{ body }`. |

Approving a claim creates a handover code and rejects other waiting claims for the item.
The code is returned to participants and is also stored encrypted for later viewing.

---

## Notifications

| Method | Path | Notes |
|---|---|---|
| GET | `/api/notifications` | `limit`, `offset`. Returns `notifications` and `unread`. |
| POST | `/api/notifications/read` | `{ ids?: number[] }`. Omit `ids` to mark all read. |
| DELETE | `/api/notifications/:id` | Deletes one notification owned by the user. |
| GET | `/api/events` | Server-Sent Events stream. Events: `notification`, `message`. |

Notifications respect user preferences. Email copies are sent only when the user enabled
them and SMTP is configured.

---

## AI and QR

| Method | Path | Notes |
|---|---|---|
| GET | `/api/status` | AI availability. |
| POST | `/api/chat` | `{ messages: [{role,content}], image?, context? }`. Public but rate-limited. |
| POST | `/api/describe` | `{ image: dataUrl }`. AI photo description. |
| GET | `/api/qr?data=https://...` | PNG QR for a public http(s) URL. |
| GET | `/api/config` | Public feature flags and upload limit. |

The AI never receives private verification answers. Context is truncated and treated as
untrusted text.

---

## Account summary and migration

| Method | Path | Notes |
|---|---|---|
| GET | `/api/my-summary` | The signed-in user’s reports and claims. |
| POST | `/api/migrate/local` | One-time import of old browser `localStorage` items/claims. Verified users only. |

---

## Administration

All administrator routes require the `administrator` role.

| Method | Path | Notes |
|---|---|---|
| GET | `/api/admin/analytics` | Totals, 14-day activity and item statuses. |
| GET | `/api/admin/users` | `q`, `status`, `limit`, `offset`. |
| PATCH | `/api/admin/users/:id` | `{ status?, orgId?, roles? }`. |
| POST | `/api/admin/users/:id/verify` | Manually mark an email verified. |
| GET | `/api/admin/reports` | `kind`, `status`, `q`, `limit`, `offset`. |
| GET | `/api/admin/claims` | `status`, `limit`, `offset`. |
| GET | `/api/admin/audit` | Recent audit events. |
| GET | `/api/admin/export?type=reports\|claims\|users` | CSV download. |
| GET | `/api/admin/organizations` | List with member/report counts. |
| POST | `/api/admin/organizations` | `{ name, kind, city?, domain? }`. |
| DELETE | `/api/admin/organizations/:id` | Deletes an organization. |
| POST | `/api/admin/retention/cleanup?execute=true&days=365` | Dry run by default; deletes only with `execute=true`. |

---

## Operations

| Method | Path | Notes |
|---|---|---|
| GET | `/api/health` | `200` when the database is healthy, otherwise `503`. |
| GET | `/api/public-stats` | Aggregate lost/found/returned counts. |

---

## Common status codes

| Code | Meaning |
|---|---|
| 200 / 201 | Success. |
| 400 | Validation or bad request. |
| 401 | Not signed in. |
| 403 | Signed in but not allowed, or CSRF failure. |
| 404 | Not found or hidden by permissions. |
| 409 | Conflict, e.g. already claimed, already reviewed, not open. |
| 413 | Upload or body too large. |
| 429 | Rate limit. |
| 502 / 503 | External service (AI/email) or database unavailable. |
