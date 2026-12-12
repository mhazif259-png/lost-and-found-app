'use strict';

const path = require('path');
const express = require('express');
const session = require('express-session');
const PgSession = require('connect-pg-simple')(session);
const helmet = require('helmet');
const compression = require('compression');
const rateLimit = require('express-rate-limit');
const multer = require('multer');

const config = require('./config');
const db = require('./db');
const security = require('./security');
const storage = require('./storage');

const authRoutes = require('./routes/auth');
const { router: itemRoutes } = require('./routes/items');
const { router: claimRoutes } = require('./routes/claims');
const notificationRoutes = require('./routes/notifications');
const adminRoutes = require('./routes/admin');
const aiRoutes = require('./routes/ai');
const miscRoutes = require('./routes/misc');

const app = express();

app.disable('x-powered-by');
app.set('trust proxy', config.trustProxy);

app.use(helmet({
  contentSecurityPolicy: {
    directives: {
      defaultSrc: ["'self'"],
      baseUri: ["'self'"],
      scriptSrc: ["'self'", "'unsafe-inline'", 'https://unpkg.com'],
      styleSrc: ["'self'", "'unsafe-inline'", 'https://fonts.googleapis.com', 'https://unpkg.com'],
      fontSrc: ["'self'", 'https://fonts.gstatic.com'],
      imgSrc: ["'self'", 'data:', 'blob:', 'https://unpkg.com', 'https://*.tile.openstreetmap.org'],
      connectSrc: ["'self'"],
      objectSrc: ["'none'"],
      frameAncestors: ["'none'"],
      formAction: ["'self'"],
      ...(config.isProduction ? { upgradeInsecureRequests: [] } : {})
    }
  },
  crossOriginEmbedderPolicy: false,
  referrerPolicy: { policy: 'strict-origin-when-cross-origin' },
  hsts: config.isProduction ? { maxAge: 15552000, includeSubDomains: true, preload: false } : false
}));

// Compress normal responses, but never buffer Server-Sent Events.
app.use(compression({
  filter(req, res) {
    if (res.getHeader('Content-Type') === 'text/event-stream') return false;
    if (String(req.headers.accept || '').includes('text/event-stream')) return false;
    return compression.filter(req, res);
  }
}));

// Behind a proxy, redirect plain HTTP when requested.
app.use((req, res, next) => {
  if (config.isProduction && process.env.FORCE_HTTPS === 'true' && req.secure === false) {
    return res.redirect(308, 'https://' + req.get('host') + req.originalUrl);
  }
  next();
});

app.use(express.json({ limit: '8mb' }));
app.use(express.urlencoded({ extended: false, limit: '1mb' }));

app.use(session({
  name: 'lf.sid',
  secret: config.sessionSecret || 'development-only-secret-change-me-please',
  store: new PgSession({ pool: db.pool, tableName: 'sessions', createTableIfMissing: false }),
  resave: false,
  saveUninitialized: false,
  rolling: true,
  cookie: {
    httpOnly: true,
    sameSite: 'lax',
    secure: config.isProduction,
    maxAge: config.sessionDays * 24 * 60 * 60 * 1000
  }
}));

app.use(security.loadUser);

// Plain request log for local development and hosting dashboards. It never
// prints request bodies, headers, cookies or passwords. Disable with
// LOG_REQUESTS=false, and it is always off during automated tests.
if (config.env !== 'test' && process.env.LOG_REQUESTS !== 'false') {
  app.use((req, res, next) => {
    const started = process.hrtime.bigint();
    res.on('finish', () => {
      const ms = Number(process.hrtime.bigint() - started) / 1e6;
      console.log(`${req.method} ${req.originalUrl} ${res.statusCode} ${ms.toFixed(0)}ms`);
    });
    next();
  });
}

// Global API limiter. Specific routes have stricter limits.
app.use('/api', rateLimit({
  windowMs: 60 * 1000,
  limit: 300,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  message: { error: 'Too many requests. Please wait a moment.' }
}));

// CSRF protection for state-changing API calls. Read-only AI and config calls
// are exempt so the existing assistant keeps working.
app.use('/api', (req, res, next) => {
  const readOnlyExempt = ['/chat', '/describe', '/config', '/health', '/qr'];
  if (readOnlyExempt.includes(req.path)) return next();
  return security.csrfProtection(req, res, next);
});

app.use('/api/auth', authRoutes);
app.use('/api', aiRoutes);
app.use('/api', miscRoutes);
app.use('/api', claimRoutes);
app.use('/api/items', itemRoutes);
app.use('/api', notificationRoutes);
app.use('/api/admin', adminRoutes);

app.use('/api', (req, res) => {
  res.status(404).json({ error: 'API endpoint not found.' });
});

const publicDir = path.join(__dirname, '..', 'public');
app.use(express.static(publicDir, {
  index: false,
  maxAge: '1h',
  setHeaders(res, filePath) {
    if (filePath.endsWith('sw.js') || filePath.endsWith('manifest.webmanifest')) {
      res.setHeader('Cache-Control', 'no-cache');
    }
  }
}));

app.get('/index.html', (req, res) => {
  res.setHeader('Cache-Control', 'no-cache');
  res.sendFile(path.join(publicDir, 'index.html'));
});

// Single-page application fallback (never for /api).
app.use((req, res, next) => {
  if (req.method !== 'GET' || req.path.startsWith('/api/')) return next();
  res.setHeader('Cache-Control', 'no-cache');
  res.sendFile(path.join(publicDir, 'index.html'));
});

// 404 for other methods.
app.use((req, res) => {
  res.status(404).json({ error: 'Not found.' });
});

// Central error handler: log details, return safe messages.
app.use((err, req, res, next) => { // eslint-disable-line no-unused-vars
  if (res.headersSent) return next(err);

  if (err instanceof multer.MulterError) {
    if (err.code === 'LIMIT_FILE_SIZE') {
      return res.status(413).json({ error: `Photo must be smaller than ${config.maxUploadMb} MB.` });
    }
    return res.status(400).json({ error: 'Photo upload failed.' });
  }

  if (err instanceof SyntaxError && err.status === 400 && 'body' in err) {
    return res.status(400).json({ error: 'Invalid JSON in request.' });
  }
  if (err.type === 'entity.too.large') {
    return res.status(413).json({ error: 'Request is too large.' });
  }

  const status = Number(err.status) || 500;
  if (status >= 500) console.error('Unhandled request error:', err);
  res.status(status).json({
    error: status >= 500 ? 'Something went wrong on the server. Please try again.' : err.message
  });
});

async function start() {
  const problems = config.validate();
  if (problems.length) {
    console.error('Configuration problems:\n - ' + problems.join('\n - '));
    process.exit(1);
  }

  await storage.ensureStorage();

  const server = app.listen(config.port, () => {
    console.log(`Lost & Found app running at http://localhost:${config.port}`);
    console.log(`Environment: ${config.env}`);
    console.log(`AI: ${config.hasGroq() ? 'on' : 'off'} | Email: ${config.hasMail() ? 'on' : 'off'} | Dev OTP: ${config.allowDevOtp ? 'on' : 'off'}`);
  });

  const cleanup = setInterval(() => security.cleanupExpiredData(), 6 * 60 * 60 * 1000);
  cleanup.unref();

  const shutdown = (signal) => {
    console.log(`${signal} received, shutting down...`);
    clearInterval(cleanup);
    server.close(() => {
      db.pool.end().finally(() => process.exit(0));
    });
    setTimeout(() => process.exit(1), 10000).unref();
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));

  return server;
}

module.exports = { app, start };

if (require.main === module) {
  start().catch((err) => {
    console.error('Failed to start:', err);
    process.exit(1);
  });
}
