'use strict';

const config = require('./config');
const nodemailer = require('nodemailer');

let transporter = null;

function getTransporter() {
  if (!config.hasMail()) return null;
  if (!transporter) {
    transporter = nodemailer.createTransport({
      host: config.smtp.host,
      port: config.smtp.port,
      secure: config.smtp.port === 465,
      auth: { user: config.smtp.user, pass: config.smtp.pass },
      pool: true,
      maxConnections: 2
    });
  }
  return transporter;
}

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  }[c]));
}

async function sendMail({ to, subject, text, html }) {
  const t = getTransporter();
  if (!t) {
    if (!config.isProduction) {
      console.log(`[mail:dev] to=${to} subject=${subject}`);
      return { delivered: false, dev: true };
    }
    throw new Error('Email is not configured');
  }

  await t.sendMail({
    from: config.smtp.from,
    to,
    subject,
    text,
    html: html || undefined
  });
  return { delivered: true };
}

async function sendOtpEmail({ to, code, purpose }) {
  const action = purpose === 'reset' ? 'reset your password' : 'verify your email address';
  const subject = purpose === 'reset'
    ? 'Reset your Lost & Found password'
    : 'Your Lost & Found verification code';

  return sendMail({
    to,
    subject,
    text: `Your code to ${action} is ${code}. It expires in ${config.otp.ttlMinutes} minutes. If you did not ask for this, you can ignore this email.`,
    html: `<p>Your code to ${escapeHtml(action)} is:</p>
           <p style="font-size:28px;font-weight:700;letter-spacing:6px">${escapeHtml(code)}</p>
           <p>It expires in ${config.otp.ttlMinutes} minutes. If you did not ask for this, ignore this email.</p>`
  });
}

async function sendNotificationEmail({ to, name, title, body, link }) {
  const greeting = name ? `Hi ${name},` : 'Hello,';
  const safeTitle = escapeHtml(title);
  const safeBody = escapeHtml(body || '');
  const safeLink = escapeHtml(link || config.appUrl);

  return sendMail({
    to,
    subject: `Lost & Found: ${title}`,
    text: `${greeting}\n\n${title}\n\n${body || ''}\n\nOpen the app: ${link || config.appUrl}\n\nYou are receiving this because you turned on email copies in your notification preferences. You can turn them off on the Account page.`,
    html: `<p>${escapeHtml(greeting)}</p>
           <p><b>${safeTitle}</b></p>
           <p>${safeBody}</p>
           <p><a href="${safeLink}">Open Lost &amp; Found</a></p>
           <p style="color:#5b7074;font-size:13px">You are receiving this because you turned on email copies in your notification preferences. You can turn them off on the Account page.</p>`
  });
}

module.exports = { sendMail, sendOtpEmail, sendNotificationEmail };
