'use strict';

/**
 * Environment and deployment self-check.
 *
 * Run with:  npm run verify
 *
 * It is read-only: no data is changed. It checks that the app has the
 * configuration and files it needs before the server is started.
 */

require('dotenv').config({ quiet: true });

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { Client } = require('pg');
const config = require('../src/config');

const root = path.join(__dirname, '..');
const results = [];

function pass(name, detail = '') {
  results.push({ ok: true, name, detail });
}

function fail(name, detail = '') {
  results.push({ ok: false, name, detail });
}

function check(name, fn) {
  try {
    const detail = fn();
    pass(name, detail);
  } catch (err) {
    fail(name, err.message);
  }
}

async function checkAsync(name, fn) {
  try {
    const detail = await fn();
    pass(name, detail);
  } catch (err) {
    fail(name, err.message);
  }
}

async function main() {
  console.log('Lost & Found - environment check\n');

  check('Node.js version', () => {
    const major = Number(process.versions.node.split('.')[0]);
    if (major < 18) throw new Error(`Node ${process.version} is too old. Install Node 18 or newer.`);
    return process.version;
  });

  check('Required settings', () => {
    const problems = config.validate();
    if (problems.length) throw new Error(problems.join('; '));
    return 'DATABASE_URL, SESSION_SECRET and APP_ENCRYPTION_KEY look usable';
  });

  check('Secrets are not placeholders', () => {
    if (/change-me|replace-with/i.test(config.sessionSecret)) {
      throw new Error('SESSION_SECRET still uses a placeholder. Generate a random value.');
    }
    if (/change-me|replace-with/i.test(config.encryptionKey)) {
      throw new Error('APP_ENCRYPTION_KEY still uses a placeholder. Generate a random value.');
    }
    return 'no placeholder secrets detected';
  });

  check('Production safety', () => {
    if (!config.isProduction) return 'development mode, extra production checks skipped';
    if (config.allowDevOtp) throw new Error('ALLOW_DEV_OTP must be false in production');
    if (!config.appUrl.startsWith('https://')) throw new Error('APP_URL should use https:// in production');
    return 'production flags look safe';
  });

  check('Groq AI key', () => {
    return config.hasGroq() ? 'configured' : 'not configured (AI features will stay off)';
  });

  check('Email (SMTP)', () => {
    return config.hasMail()
      ? 'configured'
      : 'not configured (development OTP codes print/serve locally)';
  });

  check('Upload folder', () => {
    fs.mkdirSync(config.storageDir, { recursive: true });
    const probe = path.join(config.storageDir, `.verify-${crypto.randomUUID()}.tmp`);
    fs.writeFileSync(probe, 'ok');
    fs.unlinkSync(probe);
    return config.storageDir;
  });

  check('Frontend files', () => {
    const required = [
      'public/index.html',
      'public/manifest.webmanifest',
      'public/sw.js',
      'public/icon-192.png',
      'public/icon-512.png',
      'public/icon-maskable-512.png'
    ];
    const missing = required.filter((file) => !fs.existsSync(path.join(root, file)));
    if (missing.length) throw new Error('Missing: ' + missing.join(', '));
    return `${required.length} files present`;
  });

  check('Migration files', () => {
    const dir = path.join(root, 'migrations');
    const files = fs.readdirSync(dir).filter((f) => f.endsWith('.js'));
    if (!files.length) throw new Error('No migration files found');
    return `${files.length} migration file(s)`;
  });

  await checkAsync('Database connection', async () => {
    const client = new Client({ connectionString: config.databaseUrl });
    try {
      await client.connect();
    } catch (err) {
      throw new Error(`Could not connect to PostgreSQL. Start it (npm run db:dev) or check DATABASE_URL. Details: ${err.message}`);
    }
    try {
      await client.query('SELECT 1');
      const tables = await client.query(`
        SELECT count(*)::int AS n
        FROM information_schema.tables
        WHERE table_schema = 'public'
          AND table_name IN ('users','items','claims','handovers','sessions','notifications','audit_logs')
      `);
      if (tables.rows[0].n < 7) {
        throw new Error('Some tables are missing. Run: npm run migrate');
      }

      let migrationInfo = 'migrations table not found';
      const migrationTable = await client.query(`
        SELECT to_regclass('public.pgmigrations') AS name
      `);
      if (migrationTable.rows[0].name) {
        const applied = await client.query('SELECT count(*)::int AS n FROM pgmigrations');
        migrationInfo = `${applied.rows[0].n} migration(s) recorded`;
      }
      return `connected; ${migrationInfo}`;
    } finally {
      await client.end();
    }
  });

  await checkAsync('Handover encryption round-trip', async () => {
    const security = require('../src/security');
    const sample = 'ABCD-2345';
    const sealed = security.encryptSecret(sample);
    const opened = security.decryptSecret(sealed);
    if (opened !== sample) throw new Error('Encryption round-trip failed');
    return 'AES-256-GCM works with the current key';
  });

  await checkAsync('Password hashing', async () => {
    const security = require('../src/security');
    const hash = await security.hashPassword('verify-check-password');
    const ok = await security.verifyPassword('verify-check-password', hash);
    if (!ok) throw new Error('bcrypt verification failed');
    return 'bcrypt works';
  });

  const failed = results.filter((r) => !r.ok);
  for (const r of results) {
    console.log(`${r.ok ? '[ok]  ' : '[FAIL]'} ${r.name}${r.detail ? ' - ' + r.detail : ''}`);
  }

  console.log('');
  if (failed.length) {
    console.log(`${failed.length} check(s) failed. Fix the items above and run npm run verify again.`);
    process.exitCode = 1;
  } else {
    console.log('All checks passed. Start the app with: npm start');
  }
}

main().catch((err) => {
  console.error('Verification crashed:', err.message);
  process.exitCode = 1;
});
