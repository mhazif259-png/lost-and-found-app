'use strict';

const db = require('./db');
const config = require('./config');
const realtime = require('./realtime');
const mailer = require('./mailer');

const PREF_KEY = {
  match: 'matches',
  claim: 'claims',
  status: 'status',
  handover: 'handovers'
};

function openUrl(link) {
  if (!link) return config.appUrl + '/#alerts';
  if (/^https?:\/\//i.test(link)) return link;
  return config.appUrl + '/' + (link.startsWith('#') ? link : '#' + link);
}

async function notify(userId, { type, title, body = '', link = null, data = {} }) {
  if (!userId) return null;
  try {
    const pref = await db.query(
      'SELECT notification_prefs, email, full_name FROM users WHERE id = $1',
      [userId]
    );
    const user = pref.rows[0];
    const prefKey = PREF_KEY[type];
    if (prefKey && user?.notification_prefs?.[prefKey] === false) return null;

    const r = await db.query(
      `INSERT INTO notifications (user_id, type, title, body, link, data)
       VALUES ($1, $2, $3, $4, $5, $6)
       RETURNING id, created_at`,
      [userId, type, title, body, link, data]
    );
    const notification = {
      id: r.rows[0].id,
      type,
      title,
      body,
      link,
      data,
      readAt: null,
      createdAt: r.rows[0].created_at
    };
    realtime.publish(userId, 'notification', notification);

    // Optional email copy. Never blocks the main action and never includes
    // private verification answers or handover codes (those live in the app).
    if (user?.email && user?.notification_prefs?.email === true && config.hasMail()) {
      // Never email a handover code: it belongs only inside the signed-in app.
      const emailBody = String(body || '').replace(/\b[A-Z2-9]{4}-[A-Z2-9]{4}\b/g, '[hidden in email]');
      mailer.sendNotificationEmail({
        to: user.email,
        name: user.full_name,
        title,
        body: emailBody,
        link: openUrl(link)
      }).catch((err) => console.error('Notification email failed:', err.message));
    }

    return notification;
  } catch (err) {
    console.error('Could not create notification:', err.message);
    return null;
  }
}

async function notifyMany(userIds, payload) {
  const unique = [...new Set((userIds || []).filter(Boolean))];
  await Promise.all(unique.map((id) => notify(id, payload)));
  return unique.length;
}

module.exports = { notify, notifyMany };
