'use strict';

const express = require('express');
const { z } = require('zod');
const db = require('../db');
const security = require('../security');
const realtime = require('../realtime');
const { notification: serialize } = require('../serializers');

const router = express.Router();

router.get('/notifications', security.requireAuth, async (req, res) => {
  const limit = Math.min(Number(req.query.limit) || 50, 100);
  const offset = Math.max(Number(req.query.offset) || 0, 0);
  const r = await db.query(
    `SELECT * FROM notifications WHERE user_id = $1
     ORDER BY created_at DESC LIMIT $2 OFFSET $3`,
    [req.user.id, limit, offset]
  );
  const unread = await db.query(
    'SELECT count(*)::int AS n FROM notifications WHERE user_id = $1 AND read_at IS NULL',
    [req.user.id]
  );
  res.json({ notifications: r.rows.map(serialize), unread: unread.rows[0].n });
});

router.post('/notifications/read', security.requireAuth, async (req, res) => {
  const schema = z.object({ ids: z.array(z.coerce.number().int().positive()).max(200).optional() });
  const parsed = schema.safeParse(req.body || {});
  if (!parsed.success) return res.status(400).json({ error: 'Invalid notification ids.' });

  if (parsed.data.ids?.length) {
    await db.query(
      `UPDATE notifications SET read_at = now()
       WHERE user_id = $1 AND id = ANY($2::bigint[]) AND read_at IS NULL`,
      [req.user.id, parsed.data.ids]
    );
  } else {
    await db.query('UPDATE notifications SET read_at = now() WHERE user_id = $1 AND read_at IS NULL', [req.user.id]);
  }
  res.json({ ok: true });
});

router.delete('/notifications/:id', security.requireAuth, async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id < 1) return res.status(400).json({ error: 'Invalid notification.' });
  await db.query('DELETE FROM notifications WHERE id = $1 AND user_id = $2', [id, req.user.id]);
  res.json({ ok: true });
});

router.get('/events', security.requireAuth, async (req, res) => {
  res.status(200);
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  if (res.flushHeaders) res.flushHeaders();
  realtime.subscribe(req.user.id, res);
});

module.exports = router;
