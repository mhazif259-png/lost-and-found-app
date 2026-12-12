'use strict';

require('dotenv').config({ quiet: true });

const path = require('path');

const env = process.env;
const isProduction = env.NODE_ENV === 'production';

function bool(value, fallback = false) {
  if (value == null || value === '') return fallback;
  return ['1', 'true', 'yes', 'on'].includes(String(value).toLowerCase());
}

function list(value) {
  return String(value || '')
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
}

const config = {
  env: env.NODE_ENV || 'development',
  isProduction,
  port: Number(env.PORT || 3000),
  appUrl: (env.APP_URL || `http://localhost:${env.PORT || 3000}`).replace(/\/$/, ''),
  trustProxy: bool(env.TRUST_PROXY, isProduction ? 1 : 0) ? 1 : 0,

  databaseUrl: env.DATABASE_URL || '',
  sessionSecret: env.SESSION_SECRET || '',
  encryptionKey: env.APP_ENCRYPTION_KEY || '',

  adminEmails: list(env.ADMIN_EMAILS),
  allowDevOtp: bool(env.ALLOW_DEV_OTP, !isProduction),

  groqApiKey: env.GROQ_API_KEY || '',
  groqModel: env.GROQ_MODEL || 'llama-3.3-70b-versatile',
  groqVisionModel: env.GROQ_VISION_MODEL || 'meta-llama/llama-4-scout-17b-16e-instruct',

  smtp: {
    host: env.SMTP_HOST || '',
    port: Number(env.SMTP_PORT || 587),
    user: env.SMTP_USER || '',
    pass: env.SMTP_PASS || '',
    from: env.MAIL_FROM || env.SMTP_USER || 'Lost and Found Application <no-reply@localhost>'
  },

  storageDir: path.resolve(env.STORAGE_DIR || path.join(__dirname, '..', 'storage', 'uploads')),
  maxUploadMb: Number(env.MAX_UPLOAD_MB || 6),

  otp: {
    ttlMinutes: Number(env.OTP_TTL_MINUTES || 10),
    maxAttempts: Number(env.OTP_MAX_ATTEMPTS || 5),
    resendSeconds: Number(env.OTP_RESEND_SECONDS || 60),
    windowMinutes: Number(env.OTP_WINDOW_MINUTES || 10),
    windowMax: Number(env.OTP_WINDOW_MAX || 5)
  },

  sessionDays: Number(env.SESSION_DAYS || 7),
  bcryptRounds: Number(env.BCRYPT_ROUNDS || 12),

  clamav: {
    host: env.CLAMAV_HOST || '',
    port: Number(env.CLAMAV_PORT || 3310)
  }
};

config.hasGroq = () => Boolean(config.groqApiKey);
config.hasMail = () => Boolean(config.smtp.host && config.smtp.user && config.smtp.pass);

config.validate = function validate() {
  const problems = [];
  if (!config.databaseUrl) problems.push('DATABASE_URL is missing');
  if (!config.sessionSecret || config.sessionSecret.length < 32) {
    problems.push('SESSION_SECRET must be at least 32 characters');
  }
  if (!config.encryptionKey || config.encryptionKey.length < 32) {
    problems.push('APP_ENCRYPTION_KEY must be at least 32 characters');
  }
  if (config.isProduction && config.sessionSecret.includes('change-me')) {
    problems.push('SESSION_SECRET still has a placeholder value');
  }
  if (config.isProduction && config.allowDevOtp) {
    problems.push('ALLOW_DEV_OTP must be false in production');
  }
  return problems;
};

module.exports = config;
