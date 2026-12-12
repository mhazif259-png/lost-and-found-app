# Deployment guide

This guide takes the app from “works on my laptop” to a public HTTPS deployment.
It is platform-neutral; the same steps apply to a VPS, Render, Railway, Fly.io or a
managed container platform.

---

## 1. What a production deployment needs

| Component | Requirement |
|---|---|
| Node.js | 18+, ideally the current LTS |
| PostgreSQL | 14+, managed or self-hosted, with automated backups |
| HTTPS | Required for secure cookies, camera access and PWA installation |
| Persistent disk | Required for uploaded photos if `STORAGE_DIR` is local |
| SMTP | Required for real verification and reset emails |
| Process manager | systemd, PM2, Docker, or the platform’s built-in runner |
| Reverse proxy | nginx/Caddy or the platform’s proxy, with `X-Forwarded-*` headers |

**Important:** `storage/uploads/` must survive restarts and redeploys. If your host has
an ephemeral filesystem, attach a persistent volume and point `STORAGE_DIR` at it, or
move image storage to object storage (not included in this codebase).

---

## 2. Environment variables

Set these in the host’s secret manager, not in a committed file.

| Variable | Production value |
|---|---|
| `NODE_ENV` | `production` |
| `PORT` | Port provided by the host, or `3000` |
| `APP_URL` | Your public URL, e.g. `https://lostfound.example.com` |
| `DATABASE_URL` | PostgreSQL connection string, TLS enabled |
| `DB_SSL` | `true` if the database requires TLS |
| `DB_POOL_MAX` | `10` to start; tune to the database plan |
| `SESSION_SECRET` | 48+ random bytes, base64url |
| `APP_ENCRYPTION_KEY` | A different 48+ random value |
| `ADMIN_EMAILS` | Comma-separated administrator emails |
| `ALLOW_DEV_OTP` | `false` |
| `TRUST_PROXY` | `1` behind a proxy, `0` if directly exposed |
| `FORCE_HTTPS` | `true` behind a proxy that sets `X-Forwarded-Proto` |
| `STORAGE_DIR` | Absolute path on the persistent volume |
| `MAX_UPLOAD_MB` | `6` or lower |
| `GROQ_API_KEY` | Your rotated key, or blank to disable AI |
| `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASS`, `MAIL_FROM` | Your email provider |
| `CLAMAV_HOST`, `CLAMAV_PORT` | Optional malware scanner |
| `OTP_*`, `SESSION_DAYS`, `BCRYPT_ROUNDS` | Optional tuning; defaults are safe |

Generate secrets:

```bash
node -e "console.log(require('crypto').randomBytes(48).toString('base64url'))"
```

Run it twice and use different values.

Never reuse the development secrets. Never put secrets in `public/`.

---

## 3. Database setup

### Managed PostgreSQL (recommended)

1. Create a database and a least-privilege user.
2. Require TLS.
3. Copy the connection string into `DATABASE_URL`.
4. Set `DB_SSL=true` if required by the provider.
5. Run migrations once from a trusted machine or a release job:

```bash
npm ci --omit=dev
npm run migrate
```

### Self-hosted PostgreSQL

```bash
sudo -u postgres createuser lostfound --pwprompt
sudo -u postgres createdb lostfound --owner=lostfound
```

Restrict network access to the app server. Keep port 5432 closed to the public
internet. Use `pg_hba.conf` with `scram-sha-256` authentication.

### Migration policy

- `npm run migrate` is the production migration command.
- Back up the database before every migration.
- Migrations are additive for normal releases; review the migration file before a
  production rollout.
- `npm run migrate:down` exists for local use but should not be used blindly in
  production.

---

## 4. Release steps

```bash
# 1. Get the code and install exactly the locked dependencies
npm ci --omit=dev

# 2. Check configuration (uses the current environment)
npm run verify

# 3. Apply database migrations
npm run migrate

# 4. Start the server
npm start
```

`npm start` runs `node server.js`. The app refuses to start if required configuration
is missing or unsafe.

For a zero-downtime platform, run migrations as a separate release command before the
new web process starts.

---

## 5. HTTPS and reverse proxy

### Caddy (automatic HTTPS)

```caddyfile
lostfound.example.com {
    encode gzip
    reverse_proxy 127.0.0.1:3000
}
```

### nginx

```nginx
server {
    listen 443 ssl http2;
    server_name lostfound.example.com;

    ssl_certificate     /etc/letsencrypt/live/lostfound.example.com/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/lostfound.example.com/privkey.pem;

    client_max_body_size 10m;

    location / {
        proxy_pass http://127.0.0.1:3000;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;

        # Server-Sent Events must not be buffered.
        proxy_buffering off;
        proxy_read_timeout 3600s;
    }
}
```

Set `TRUST_PROXY=1`, `FORCE_HTTPS=true` and `APP_URL=https://...` with this setup.

If the proxy does **not** set `X-Forwarded-Proto`, leave `FORCE_HTTPS=false` to avoid a
redirect loop.

---

## 6. Process management

### systemd example

```ini
[Unit]
Description=Lost and Found app
After=network.target postgresql.service

[Service]
Type=simple
WorkingDirectory=/srv/lostfound
EnvironmentFile=/srv/lostfound/.env
ExecStart=/usr/bin/node server.js
Restart=always
RestartSec=5
User=lostfound
Group=lostfound
NoNewPrivileges=true
PrivateTmp=true

[Install]
WantedBy=multi-user.target
```

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now lostfound
sudo journalctl -u lostfound -f
```

### PM2

```bash
pm2 start server.js --name lostfound
pm2 save
pm2 startup
```

### Docker (outline)

- Use a Node LTS base image.
- `npm ci --omit=dev`.
- Mount a persistent volume at `/data/uploads`.
- Set `STORAGE_DIR=/data/uploads`.
- Run `npm run migrate` as a release step.
- Expose the app port and terminate TLS at the platform proxy.

---

## 7. Health checks and monitoring

- **Liveness/readiness:** `GET /api/health` returns `200` when the database is healthy,
  otherwise `503`.
- Check the JSON fields `database`, `ai`, `email` and `storage`.
- Point the platform health check at `/api/health`.
- Watch:
  - 5xx rate and response time
  - database connection errors
  - failed login and failed handover spikes
  - disk usage for uploads and PostgreSQL
  - email failures
  - certificate expiry
- Ship logs to a central service. Do not log secrets, passwords or codes.

---

## 8. Backups

### Database

Use the provider’s automated backups and also keep your own:

```bash
pg_dump --format=custom --file="lostfound-$(date +%F).dump" "$DATABASE_URL"
```

Restore test (on a separate database):

```bash
pg_restore --clean --if-exists --no-owner --dbname "$RESTORE_DATABASE_URL" lostfound-2026-12-09.dump
```

### Uploaded photos

- Back up the `STORAGE_DIR` volume on the same schedule as the database.
- Keep photos and database backups from the same point in time.
- Test restoring both together.

### Retention

- Keep at least 7 daily, 4 weekly and 3 monthly backups.
- Encrypt backups at rest.
- Restrict access to backup storage.

---

## 9. Key rotation

### Groq

1. Create a new key at <https://console.groq.com/keys>.
2. Update the host secret.
3. Restart or redeploy.
4. Revoke the old key.

### Session secret

Rotating `SESSION_SECRET` signs everyone out. Do it during a maintenance window.

### Encryption key

`APP_ENCRYPTION_KEY` protects handover codes. Rotating it without re-encrypting existing
codes makes old codes unreadable. Plan a data migration if you must rotate it.

### SMTP password

Rotate the app password at the provider, update the secret, then restart.

---

## 10. Scaling notes

The current design is safe for a single app instance. Before running several instances:

- **Rate limits:** move to a shared store (Redis) or enforce them at the proxy.
- **SSE:** add a pub/sub layer so events reach users connected to other instances.
- **Uploads:** use shared object storage instead of a local volume.
- **Sessions:** already shared through PostgreSQL.
- **Background matching:** currently runs in-process after the response. At high volume,
  move it to a queue/worker.

---

## 11. Rollback plan

1. Keep the previous release artifact or image.
2. Back up the database before deploying.
3. If the release fails:
   - stop the new process,
   - restore the previous release,
   - restore the database only if the migration changed data incompatibly.
4. Prefer backward-compatible migrations so the old code can run during a rollback.

---

## 12. Post-deploy verification

Run these against the public URL:

- [ ] `/api/health` returns 200 and `database: true`
- [ ] the home page loads over HTTPS
- [ ] registration sends an email code
- [ ] a code verifies and login works
- [ ] a found item can be created with a photo
- [ ] the photo is visible to an authorised user and not to a guest where private
- [ ] a claim can be submitted, approved and completed with a handover code
- [ ] the handover QR opens only for participants
- [ ] an administrator can open the dashboard and export CSV
- [ ] the PWA can be installed and the API is never served from the cache
- [ ] cookies show `Secure`, `HttpOnly` and `SameSite=Lax`
- [ ] `ALLOW_DEV_OTP` is false in the running environment
- [ ] backups run and a restore has been tested

---

## 13. Windows production note

The bundled `embedded-postgres` helper is for development only. For a Windows server,
install PostgreSQL as a Windows service, create the database user/database, and set
`DATABASE_URL` to that service. Use a reverse proxy such as IIS ARR, Caddy or nginx for
HTTPS, and run the Node app as a Windows service (for example with NSSM) or under PM2.
