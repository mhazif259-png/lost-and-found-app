'use strict';

const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const config = require('./config');
const db = require('./db');

const ROLE = {
  USER: 'user',
  FINDER: 'finder',
  ADMIN: 'administrator',
  ORG_STAFF: 'org_staff'
};

class HttpError extends Error {
  constructor(status, message, details) {
    super(message);
    this.status = status;
    this.details = details;
  }
}

function randomToken(bytes = 32) {
  return crypto.randomBytes(bytes).toString('base64url');
}

function safeEqual(a, b) {
  const x = Buffer.from(String(a || ''));
  const y = Buffer.from(String(b || ''));
  if (x.length !== y.length) return false;
  return crypto.timingSafeEqual(x, y);
}

function hashPassword(password) {
  return bcrypt.hash(password, config.bcryptRounds);
}

function verifyPassword(password, hash) {
  return bcrypt.compare(password, hash);
}

function normalizeAnswer(answer) {
  return String(answer || '')
    .toLowerCase()
    .normalize('NFKC')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()
    .replace(/\s+/g, ' ');
}

function hashAnswer(answer) {
  const normalized = normalizeAnswer(answer);
  if (!normalized) return null;
  return bcrypt.hash(normalized, 10);
}

function verifyAnswer(answer, hash) {
  const normalized = normalizeAnswer(answer);
  if (!normalized || !hash) return Promise.resolve(false);
  return bcrypt.compare(normalized, hash);
}

function encryptionKey() {
  return crypto.createHash('sha256').update(config.encryptionKey).digest();
}

function encryptSecret(text) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', encryptionKey(), iv);
  const encrypted = Buffer.concat([cipher.update(String(text), 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return [iv.toString('base64url'), tag.toString('base64url'), encrypted.toString('base64url')].join('.');
}

function decryptSecret(payload) {
  const [ivB64, tagB64, dataB64] = String(payload || '').split('.');
  if (!ivB64 || !tagB64 || !dataB64) throw new Error('Invalid encrypted value');
  const decipher = crypto.createDecipheriv('aes-256-gcm', encryptionKey(), Buffer.from(ivB64, 'base64url'));
  decipher.setAuthTag(Buffer.from(tagB64, 'base64url'));
  return Buffer.concat([
    decipher.update(Buffer.from(dataB64, 'base64url')),
    decipher.final()
  ]).toString('utf8');
}

function clientIp(req) {
  return req.ip || req.socket?.remoteAddress || null;
}

async function audit(req, action, entityType = null, entityId = null, meta = {}) {
  const actorId = req?.user?.id || null;
  try {
    await db.query(
      `INSERT INTO audit_logs (actor_id, action, entity_type, entity_id, ip, user_agent, meta)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [actorId, action, entityType, entityId == null ? null : String(entityId), clientIp(req), req?.get?.('user-agent') || null, meta]
    );
  } catch (err) {
    console.error('Audit log failed:', err.message);
  }
}

async function loadUser(req, res, next) {
  try {
    if (!req.session?.userId) {
      req.user = null;
      return next();
    }

    const result = await db.query(
      `SELECT u.id, u.email, u.full_name, u.phone, u.city, u.org_id,
              u.email_verified_at, u.status, u.notification_prefs,
              u.created_at, o.name AS org_name, o.kind AS org_kind,
              COALESCE(json_agg(r.key ORDER BY r.key) FILTER (WHERE r.key IS NOT NULL), '[]') AS roles
       FROM users u
       LEFT JOIN organizations o ON o.id = u.org_id
       LEFT JOIN user_roles ur ON ur.user_id = u.id
       LEFT JOIN roles r ON r.id = ur.role_id
       WHERE u.id = $1 AND u.status = 'active' AND u.deleted_at IS NULL
       GROUP BY u.id, o.name, o.kind`,
      [req.session.userId]
    );

    if (!result.rowCount) {
      // Account was deleted/suspended while the session was alive.
      req.session.destroy(() => {});
      req.user = null;
      // Browsers navigating to a page should still receive the app shell;
      // API callers get a clear sign-in error instead of broken data.
      if (String(req.path || '').startsWith('/api/')) {
        return res.status(401).json({ error: 'Please sign in again.' });
      }
      return next();
    }

    const row = result.rows[0];
    req.user = {
      id: row.id,
      email: row.email,
      fullName: row.full_name,
      phone: row.phone,
      city: row.city,
      orgId: row.org_id,
      orgName: row.org_name,
      orgKind: row.org_kind,
      emailVerified: Boolean(row.email_verified_at),
      notificationPrefs: row.notification_prefs,
      createdAt: row.created_at,
      roles: row.roles
    };
    next();
  } catch (err) {
    next(err);
  }
}

function isAdmin(user) {
  return Boolean(user?.roles?.includes(ROLE.ADMIN));
}

function isOrgStaff(user) {
  return Boolean(user?.roles?.includes(ROLE.ORG_STAFF) && user?.orgId);
}

function requireAuth(req, res, next) {
  if (!req.user) return res.status(401).json({ error: 'Please sign in first.' });
  next();
}

function requireVerified(req, res, next) {
  if (!req.user) return res.status(401).json({ error: 'Please sign in first.' });
  if (!req.user.emailVerified) {
    return res.status(403).json({ error: 'Please verify your email address first.' });
  }
  next();
}

function requireRole(...roles) {
  return (req, res, next) => {
    if (!req.user) return res.status(401).json({ error: 'Please sign in first.' });
    if (isAdmin(req.user)) return next();
    if (roles.some((r) => req.user.roles.includes(r))) return next();
    return res.status(403).json({ error: 'You do not have permission to do that.' });
  };
}

function canManageItem(user, item) {
  if (!user || !item) return false;
  if (isAdmin(user)) return true;
  if (item.reporter_id && item.reporter_id === user.id) return true;
  if (isOrgStaff(user) && item.org_id && item.org_id === user.orgId) return true;
  return false;
}

function canViewItem(user, item) {
  if (!item) return false;
  if (item.is_sample) return true;
  if (item.kind === 'found' && item.status === 'active') return true;
  if (!user) return false;
  return canManageItem(user, item);
}

function csrfProtection(req, res, next) {
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return next();

  const origin = req.get('origin');
  if (origin) {
    let allowed = false;
    try {
      const parsed = new URL(origin);
      const appOrigin = new URL(config.appUrl).origin;
      const hostOrigin = `${req.protocol}://${req.get('host')}`;
      allowed = parsed.origin === appOrigin || parsed.origin === hostOrigin;
    } catch {
      allowed = false;
    }
    if (!allowed) return res.status(403).json({ error: 'Request blocked by CSRF origin check.' });
  }

  const token = req.get('x-csrf-token');
  if (!req.session?.csrf || !token || !safeEqual(token, req.session.csrf)) {
    return res.status(403).json({ error: 'Security token expired. Refresh the page and try again.' });
  }
  next();
}

function ensureCsrf(req) {
  if (!req.session) throw new Error('Session is not available');
  if (!req.session.csrf) req.session.csrf = randomToken(24);
  return req.session.csrf;
}

function regenerateSession(req) {
  return new Promise((resolve, reject) => {
    req.session.regenerate((err) => (err ? reject(err) : resolve()));
  });
}

function saveSession(req) {
  return new Promise((resolve, reject) => {
    req.session.save((err) => (err ? reject(err) : resolve()));
  });
}

/* ---------------- OTP helpers ---------------- */

async function issueOtp({ email, purpose, userId = null, ip = null }) {
  const normalizedEmail = String(email || '').trim().toLowerCase();
  const windowStart = new Date(Date.now() - config.otp.windowMinutes * 60000);

  const recent = await db.query(
    `SELECT count(*)::int AS count,
            max(created_at) AS last_created
     FROM otp_codes
     WHERE lower(email) = $1 AND purpose = $2 AND created_at > $3`,
    [normalizedEmail, purpose, windowStart]
  );

  if (recent.rows[0].count >= config.otp.windowMax) {
    throw new HttpError(429, `Too many codes requested. Try again in ${config.otp.windowMinutes} minutes.`);
  }

  const last = recent.rows[0].last_created ? new Date(recent.rows[0].last_created).getTime() : 0;
  if (last && Date.now() - last < config.otp.resendSeconds * 1000) {
    const wait = Math.ceil((config.otp.resendSeconds * 1000 - (Date.now() - last)) / 1000);
    throw new HttpError(429, `Please wait ${wait} seconds before requesting another code.`);
  }

  const code = String(crypto.randomInt(100000, 1000000));
  const codeHash = await bcrypt.hash(code, 10);
  const expiresAt = new Date(Date.now() + config.otp.ttlMinutes * 60000);

  await db.query(
    `INSERT INTO otp_codes (email, user_id, purpose, code_hash, expires_at, max_attempts, ip)
     VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [normalizedEmail, userId, purpose, codeHash, expiresAt, config.otp.maxAttempts, ip]
  );

  return { code, expiresAt };
}

async function verifyOtp({ email, purpose, code }) {
  const normalizedEmail = String(email || '').trim().toLowerCase();
  const result = await db.query(
    `SELECT id, code_hash, expires_at, attempts, max_attempts, user_id
     FROM otp_codes
     WHERE lower(email) = $1 AND purpose = $2 AND consumed_at IS NULL
     ORDER BY created_at DESC
     LIMIT 1`,
    [normalizedEmail, purpose]
  );

  if (!result.rowCount) throw new HttpError(400, 'No active code. Please request a new one.');

  const row = result.rows[0];
  if (new Date(row.expires_at).getTime() < Date.now()) {
    throw new HttpError(400, 'That code has expired. Please request a new one.');
  }
  if (row.attempts >= row.max_attempts) {
    throw new HttpError(429, 'Too many wrong attempts. Please request a new code.');
  }

  const ok = await bcrypt.compare(String(code || ''), row.code_hash);
  if (!ok) {
    await db.query('UPDATE otp_codes SET attempts = attempts + 1 WHERE id = $1', [row.id]);
    throw new HttpError(400, 'That code is not correct.');
  }

  await db.query('UPDATE otp_codes SET consumed_at = now() WHERE id = $1', [row.id]);
  return { userId: row.user_id, email: normalizedEmail };
}

async function cleanupExpiredData() {
  try {
    await db.query(`DELETE FROM otp_codes WHERE created_at < now() - interval '2 days'`);
    await db.query(`DELETE FROM sessions WHERE expire < now()`);
  } catch (err) {
    console.error('Cleanup failed:', err.message);
  }
}

/**
 * Sign out the user's other devices after a password change or reset.
 * Keeps the current session (if any) so the user is not kicked out mid-action.
 */
async function invalidateUserSessions(userId, keepSessionId = null) {
  if (!userId) return 0;
  const r = await db.query(
    `DELETE FROM sessions WHERE (sess->>'userId') = $1 AND sid <> COALESCE($2, '')`,
    [String(userId), keepSessionId || '']
  );
  return r.rowCount;
}

module.exports = {
  ROLE,
  HttpError,
  randomToken,
  safeEqual,
  hashPassword,
  verifyPassword,
  normalizeAnswer,
  hashAnswer,
  verifyAnswer,
  encryptSecret,
  decryptSecret,
  clientIp,
  audit,
  loadUser,
  isAdmin,
  isOrgStaff,
  requireAuth,
  requireVerified,
  requireRole,
  canManageItem,
  canViewItem,
  csrfProtection,
  ensureCsrf,
  regenerateSession,
  saveSession,
  issueOtp,
  verifyOtp,
  cleanupExpiredData,
  invalidateUserSessions
};
