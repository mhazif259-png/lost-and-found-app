'use strict';

const express = require('express');
const rateLimit = require('express-rate-limit');
const { z } = require('zod');
const db = require('../db');
const config = require('../config');
const security = require('../security');
const mailer = require('../mailer');
const storage = require('../storage');
const { notify } = require('../notifications');

const router = express.Router();

const emailSchema = z.string().trim().toLowerCase().email().max(254);
const passwordSchema = z.string().min(8, 'Password must be at least 8 characters').max(128);
const skipInTests = () => config.env === 'test';

const loginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 12,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  skip: skipInTests,
  message: { error: 'Too many sign-in attempts. Please wait 15 minutes.' }
});

const registerLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  limit: 10,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  skip: skipInTests,
  message: { error: 'Too many account attempts from this network. Try later.' }
});

const otpLimiter = rateLimit({
  windowMs: 10 * 60 * 1000,
  limit: 8,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  skip: skipInTests,
  message: { error: 'Too many verification code requests. Wait a few minutes.' }
});

const resetLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  limit: 8,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  skip: skipInTests,
  message: { error: 'Too many password reset requests. Try again later.' }
});

function firstIssue(error) {
  const flat = error.flatten?.();
  return flat?.fieldErrors ? Object.values(flat.fieldErrors).flat()[0] : 'Please check the details you entered.';
}

async function assignRole(client, userId, roleKey) {
  await client.query(
    `INSERT INTO user_roles (user_id, role_id)
     SELECT $1, id FROM roles WHERE key = $2
     ON CONFLICT (user_id, role_id) DO NOTHING`,
    [userId, roleKey]
  );
}

async function publicUser(userId) {
  const r = await db.query(
    `SELECT u.id, u.email, u.full_name, u.phone, u.city, u.org_id, u.email_verified_at,
            u.status, u.notification_prefs, u.created_at, o.name AS org_name,
            COALESCE(json_agg(r.key ORDER BY r.key) FILTER (WHERE r.key IS NOT NULL), '[]') AS roles
     FROM users u
     LEFT JOIN organizations o ON o.id = u.org_id
     LEFT JOIN user_roles ur ON ur.user_id = u.id
     LEFT JOIN roles r ON r.id = ur.role_id
     WHERE u.id = $1
     GROUP BY u.id, o.name`,
    [userId]
  );
  if (!r.rowCount) return null;
  const u = r.rows[0];
  return {
    id: u.id,
    email: u.email,
    fullName: u.full_name,
    phone: u.phone,
    city: u.city,
    orgId: u.org_id,
    orgName: u.org_name,
    emailVerified: Boolean(u.email_verified_at),
    status: u.status,
    notificationPrefs: u.notification_prefs,
    roles: u.roles,
    createdAt: u.created_at
  };
}

async function unreadCount(userId) {
  if (!userId) return 0;
  const r = await db.query('SELECT count(*)::int AS n FROM notifications WHERE user_id = $1 AND read_at IS NULL', [userId]);
  return r.rows[0].n;
}

async function deliverOtp(req, email, purpose, userId) {
  const { code, expiresAt } = await security.issueOtp({
    email,
    purpose,
    userId,
    ip: security.clientIp(req)
  });

  let delivered = false;
  let deliveryError = null;
  try {
    const result = await mailer.sendOtpEmail({ to: email, code, purpose });
    delivered = Boolean(result.delivered);
  } catch (err) {
    deliveryError = err;
    console.error('OTP email failed:', err.message);
  }

  if (!delivered && (!config.allowDevOtp || config.isProduction)) {
    throw new security.HttpError(502, 'Email could not be sent. Please ask the administrator to check SMTP settings.');
  }

  return {
    delivered,
    expiresAt,
    devCode: !config.isProduction && config.allowDevOtp ? code : undefined,
    warning: deliveryError && !config.isProduction ? 'Email not sent; development code returned instead.' : undefined
  };
}

router.get('/me', async (req, res) => {
  const csrfToken = security.ensureCsrf(req);
  res.json({
    user: req.user,
    csrfToken,
    unreadNotifications: await unreadCount(req.user?.id),
    config: {
      ai: config.hasGroq(),
      email: config.hasMail(),
      devOtp: !config.isProduction && config.allowDevOtp,
      appUrl: config.appUrl
    }
  });
});

router.post('/register', registerLimiter, async (req, res) => {
  const schema = z.object({
    email: emailSchema,
    password: passwordSchema,
    fullName: z.string().trim().min(2).max(120),
    phone: z.string().trim().max(30).optional().default(''),
    city: z.string().trim().max(80).optional().default('')
  });

  const parsed = schema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: firstIssue(parsed.error) });
  const { email, password, fullName, phone, city } = parsed.data;

  const existing = await db.query('SELECT id, email_verified_at, status FROM users WHERE lower(email) = $1', [email]);
  if (existing.rowCount) {
    const user = existing.rows[0];
    if (user.email_verified_at) {
      return res.status(409).json({ error: 'That email is already registered. Please sign in.' });
    }
    if (user.status !== 'active') {
      return res.status(403).json({ error: 'This account cannot be used.' });
    }
    // Allow an unverified user to correct their details and request a fresh code.
    const hash = await security.hashPassword(password);
    await db.query(
      `UPDATE users SET password_hash = $2, full_name = $3, phone = $4, city = $5, updated_at = now()
       WHERE id = $1`,
      [user.id, hash, fullName, phone || null, city || null]
    );
    const otp = await deliverOtp(req, email, 'register', user.id);
    await security.audit(req, 'auth.register.retry', 'user', user.id);
    return res.status(201).json({ ok: true, needsVerification: true, email, ...otp });
  }

  const hash = await security.hashPassword(password);
  const userId = await db.tx(async (client) => {
    const inserted = await client.query(
      `INSERT INTO users (email, password_hash, full_name, phone, city)
       VALUES ($1, $2, $3, $4, $5)
       RETURNING id`,
      [email, hash, fullName, phone || null, city || null]
    );
    const id = inserted.rows[0].id;
    await assignRole(client, id, 'user');
    await assignRole(client, id, 'finder');
    if (config.adminEmails.includes(email)) await assignRole(client, id, 'administrator');
    return id;
  });

  const otp = await deliverOtp(req, email, 'register', userId);
  await security.audit(req, 'auth.register', 'user', userId, { email });
  res.status(201).json({ ok: true, needsVerification: true, email, ...otp });
});

router.post('/resend', otpLimiter, async (req, res) => {
  const schema = z.object({ email: emailSchema, purpose: z.enum(['register', 'reset']).default('register') });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: firstIssue(parsed.error) });
  const { email, purpose } = parsed.data;

  const found = await db.query('SELECT id, email_verified_at, status FROM users WHERE lower(email) = $1', [email]);
  if (!found.rowCount) {
    // Do not reveal whether an account exists.
    return res.json({ ok: true, delivered: false });
  }
  const user = found.rows[0];
  if (purpose === 'register' && user.email_verified_at) {
    return res.status(409).json({ error: 'This email is already verified. Please sign in.' });
  }
  if (purpose === 'reset' && !user.email_verified_at) {
    return res.json({ ok: true, delivered: false });
  }
  if (user.status !== 'active') return res.status(403).json({ error: 'This account cannot be used.' });

  const otp = await deliverOtp(req, email, purpose, user.id);
  await security.audit(req, 'auth.otp.resend', 'user', user.id, { purpose });
  res.json({ ok: true, ...otp });
});

router.post('/verify', otpLimiter, async (req, res) => {
  const schema = z.object({ email: emailSchema, code: z.string().trim().regex(/^\d{6}$/, 'Enter the 6-digit code') });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: firstIssue(parsed.error) });
  const { email, code } = parsed.data;

  const otp = await security.verifyOtp({ email, purpose: 'register', code });

  const userRow = await db.query('SELECT id, status, full_name FROM users WHERE lower(email) = $1', [email]);
  if (!userRow.rowCount) return res.status(404).json({ error: 'Account not found.' });
  const user = userRow.rows[0];
  if (user.status !== 'active') return res.status(403).json({ error: 'This account is not active.' });

  await db.query('UPDATE users SET email_verified_at = COALESCE(email_verified_at, now()) WHERE id = $1', [user.id]);

  if (config.adminEmails.includes(email)) {
    await db.tx((client) => assignRole(client, user.id, 'administrator'));
  }

  await security.regenerateSession(req);
  req.session.userId = user.id;
  req.session.csrf = security.randomToken(24);
  await security.saveSession(req);

  await security.audit(req, 'auth.verify', 'user', user.id);
  await notify(user.id, {
    type: 'account',
    title: 'Welcome to Lost & Found',
    body: 'Your email is verified. Report an item or search for what you lost.',
    link: '#home'
  });

  res.json({ ok: true, user: await publicUser(user.id), csrfToken: req.session.csrf });
});

router.post('/login', loginLimiter, async (req, res) => {
  const schema = z.object({ email: emailSchema, password: z.string().min(1).max(128) });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: firstIssue(parsed.error) });
  const { email, password } = parsed.data;

  const found = await db.query(
    `SELECT id, password_hash, email_verified_at, status
     FROM users WHERE lower(email) = $1`,
    [email]
  );

  // Always compare against something to reduce timing differences.
  const dummy = '$2b$12$C6UzMDM.H6dfI/f/IKcEe.5V5W5V5V5V5V5V5V5V5V5V5V5V5V5V5';
  const row = found.rows[0];
  const ok = await bcryptSafeCompare(password, row?.password_hash || dummy);

  if (!row || !ok) {
    await security.audit(req, 'auth.login.failed', 'user', row?.id || null, { email });
    return res.status(401).json({ error: 'Email or password is not correct.' });
  }
  if (row.status !== 'active') return res.status(403).json({ error: 'This account is suspended. Please contact support.' });
  if (!row.email_verified_at) {
    return res.status(403).json({
      error: 'Please verify your email first. Request a new code below.',
      needsVerification: true,
      email
    });
  }

  await security.regenerateSession(req);
  req.session.userId = row.id;
  req.session.csrf = security.randomToken(24);
  await security.saveSession(req);
  await db.query('UPDATE users SET last_login_at = now() WHERE id = $1', [row.id]);
  await security.audit(req, 'auth.login', 'user', row.id);

  res.json({ ok: true, user: await publicUser(row.id), csrfToken: req.session.csrf });
});

async function bcryptSafeCompare(password, hash) {
  try {
    return await security.verifyPassword(password, hash);
  } catch {
    return false;
  }
}

router.post('/logout', async (req, res) => {
  const userId = req.user?.id;
  if (userId) await security.audit(req, 'auth.logout', 'user', userId);
  req.session.destroy(() => {
    res.clearCookie('lf.sid');
    res.json({ ok: true });
  });
});

router.post('/password/forgot', resetLimiter, async (req, res) => {
  const schema = z.object({ email: emailSchema });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: firstIssue(parsed.error) });

  const found = await db.query(
    'SELECT id, email_verified_at, status FROM users WHERE lower(email) = $1',
    [parsed.data.email]
  );

  // Same response either way, so this cannot be used to discover accounts.
  const generic = { ok: true, message: 'If that email has an account, a reset code has been sent.' };
  if (!found.rowCount || !found.rows[0].email_verified_at || found.rows[0].status !== 'active') {
    return res.json(generic);
  }

  const user = found.rows[0];
  const otp = await deliverOtp(req, parsed.data.email, 'reset', user.id);
  await security.audit(req, 'auth.password.forgot', 'user', user.id);
  res.json({ ...generic, ...otp });
});

router.post('/password/reset', resetLimiter, async (req, res) => {
  const schema = z.object({
    email: emailSchema,
    code: z.string().trim().regex(/^\d{6}$/, 'Enter the 6-digit code'),
    newPassword: passwordSchema
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: firstIssue(parsed.error) });
  const { email, code, newPassword } = parsed.data;

  const otp = await security.verifyOtp({ email, purpose: 'reset', code });
  const hash = await security.hashPassword(newPassword);
  await db.query('UPDATE users SET password_hash = $2, updated_at = now() WHERE lower(email) = $1', [email, hash]);

  // Invalidate all sessions for that account, including this one.
  await db.query(`DELETE FROM sessions WHERE sess->>'userId' = $1`, [otp.userId || '00000000-0000-0000-0000-000000000000']);
  await security.audit(req, 'auth.password.reset', 'user', otp.userId, { email });

  res.json({ ok: true, message: 'Password updated. Please sign in.' });
});

router.patch('/me', security.requireAuth, async (req, res) => {
  const schema = z.object({
    fullName: z.string().trim().min(2).max(120).optional(),
    phone: z.string().trim().max(30).optional(),
    city: z.string().trim().max(80).optional(),
    notificationPrefs: z.object({
      matches: z.boolean().optional(),
      claims: z.boolean().optional(),
      status: z.boolean().optional(),
      handovers: z.boolean().optional(),
      email: z.boolean().optional()
    }).optional()
  });

  const parsed = schema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: firstIssue(parsed.error) });
  const { fullName, phone, city, notificationPrefs } = parsed.data;

  await db.query(
    `UPDATE users SET
       full_name = COALESCE($2, full_name),
       phone = COALESCE($3, phone),
       city = COALESCE($4, city),
       notification_prefs = COALESCE($5::jsonb, notification_prefs),
       updated_at = now()
     WHERE id = $1`,
    [req.user.id, fullName ?? null, phone ?? null, city ?? null,
      notificationPrefs ? JSON.stringify({ ...req.user.notificationPrefs, ...notificationPrefs }) : null]
  );

  await security.audit(req, 'user.profile.update', 'user', req.user.id);
  res.json({ ok: true, user: await publicUser(req.user.id) });
});

router.post('/password/change', security.requireAuth, async (req, res) => {
  const schema = z.object({
    currentPassword: z.string().min(1).max(128),
    newPassword: passwordSchema
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: firstIssue(parsed.error) });

  const found = await db.query('SELECT password_hash FROM users WHERE id = $1', [req.user.id]);
  const ok = await security.verifyPassword(parsed.data.currentPassword, found.rows[0].password_hash);
  if (!ok) return res.status(400).json({ error: 'Your current password is not correct.' });

  const hash = await security.hashPassword(parsed.data.newPassword);
  await db.query('UPDATE users SET password_hash = $2, updated_at = now() WHERE id = $1', [req.user.id, hash]);
  // Sign out other devices, keep the current session so the user stays signed in here.
  await security.invalidateUserSessions(req.user.id, req.sessionID);
  await security.audit(req, 'user.password.change', 'user', req.user.id);
  res.json({ ok: true, message: 'Password changed. Other devices were signed out.' });
});

router.delete('/me', security.requireAuth, async (req, res) => {
  const schema = z.object({ password: z.string().min(1).max(128) });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: 'Enter your password to confirm.' });

  const found = await db.query('SELECT password_hash, email FROM users WHERE id = $1', [req.user.id]);
  const ok = await security.verifyPassword(parsed.data.password, found.rows[0].password_hash);
  if (!ok) return res.status(400).json({ error: 'Password is not correct.' });

  const userId = req.user.id;
  await security.audit(req, 'user.account.delete', 'user', userId, { email: found.rows[0].email });

  // Remove uploaded files before archiving/deleting DB rows.
  const items = await db.query('SELECT id FROM items WHERE reporter_id = $1', [userId]);
  for (const item of items.rows) {
    await storage.deleteImagesForItem(item.id);
  }

  await db.tx(async (client) => {
    // Archive the user's reports (keeps non-personal record structure) then delete the account.
    await client.query(
      `UPDATE items SET status = 'archived', reporter_id = NULL, updated_at = now() WHERE reporter_id = $1`,
      [userId]
    );
    await client.query('DELETE FROM users WHERE id = $1', [userId]);
  });

  req.session.destroy(() => {
    res.clearCookie('lf.sid');
    res.json({ ok: true, message: 'Your account and personal data have been deleted.' });
  });
});

module.exports = router;
