'use strict';

const express = require('express');
const rateLimit = require('express-rate-limit');
const fs = require('fs');
const QR = require('qrcode');
const { z } = require('zod');
const db = require('../db');
const config = require('../config');
const security = require('../security');
const storage = require('../storage');
const { item: serializeItem } = require('../serializers');

const router = express.Router();

const qrLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: 60,
  standardHeaders: 'draft-7',
  legacyHeaders: false
});

router.get('/health', async (req, res) => {
  let database = false;
  try { database = await db.healthy(); } catch { database = false; }
  res.status(database ? 200 : 503).json({
    ok: database,
    database,
    ai: config.hasGroq(),
    email: config.hasMail(),
    storage: fs.existsSync(config.storageDir),
    time: new Date().toISOString()
  });
});

router.get('/public-stats', async (req, res) => {
  const r = await db.query(`
    SELECT
      (SELECT count(*)::int FROM items WHERE kind = 'lost' AND deleted_at IS NULL AND is_sample = false) AS lost,
      (SELECT count(*)::int FROM items WHERE kind = 'found' AND deleted_at IS NULL AND is_sample = false) AS found,
      (SELECT count(*)::int FROM items WHERE status = 'returned') AS returned,
      (SELECT count(*)::int FROM claims WHERE status = 'completed') AS handovers
  `);
  res.set('Cache-Control', 'public, max-age=60');
  res.json(r.rows[0]);
});

router.get('/config', (req, res) => {
  res.json({
    chat: config.hasGroq(),
    vision: config.hasGroq(),
    email: config.hasMail(),
    qr: true,
    devOtp: !config.isProduction && config.allowDevOtp,
    appUrl: config.appUrl,
    maxUploadMb: config.maxUploadMb
  });
});

router.get('/qr', qrLimiter, async (req, res) => {
  const data = String(req.query.data || '');
  if (!/^https?:\/\//i.test(data) || data.length > 500) return res.status(400).end();
  const png = await QR.toBuffer(data, { width: 280, margin: 1 });
  res.type('png').set('Cache-Control', 'public, max-age=3600').send(png);
});

/**
 * Website invitation QR code.
 * Contains only the public application URL (APP_URL). No tokens, passwords or
 * private data. Separate from the secure handover QR feature.
 */
router.get('/invite/qr', qrLimiter, async (req, res) => {
  const url = config.appUrl;
  if (!/^https?:\/\//i.test(url)) return res.status(400).end();
  const png = await QR.toBuffer(url, { width: 340, margin: 2, errorCorrectionLevel: 'M' });
  res.type('png').set('Cache-Control', 'public, max-age=3600').send(png);
});

router.get('/images/:id', async (req, res) => {
  const image = await storage.getImageRow(req.params.id);
  if (!image) return res.status(404).end();

  const itemResult = await db.query('SELECT * FROM items WHERE id = $1', [image.item_id]);
  const item = itemResult.rows[0];
  if (!item || !security.canViewItem(req.user, item)) return res.status(403).end();

  const fullPath = storage.absolutePath(image.storage_key);
  if (!fullPath || !fs.existsSync(fullPath)) return res.status(404).end();

  const isPublic = item.kind === 'found' && item.status === 'active' && !item.is_sample;
  res.set('Content-Type', 'image/jpeg');
  res.set('X-Content-Type-Options', 'nosniff');
  res.set('Cache-Control', isPublic ? 'public, max-age=86400' : 'private, max-age=3600');
  res.sendFile(fullPath);
});

/**
 * One-time import of the old browser localStorage data.
 * The browser sends its old object, the server maps it to the signed-in user.
 */
router.post('/migrate/local', security.requireVerified, async (req, res) => {
  const schema = z.object({
    items: z.array(z.any()).max(300).optional().default([]),
    claims: z.array(z.any()).max(300).optional().default([])
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: 'The old browser data is not in a shape we can import.' });

  const result = { items: 0, claims: 0, skipped: 0 };
  const map = new Map();

  for (const raw of parsed.data.items) {
    if (!raw || raw.sample || !['lost', 'found'].includes(raw.type)) { result.skipped++; continue; }
    const name = String(raw.name || '').trim().slice(0, 140);
    const description = String(raw.desc || '').trim().slice(0, 3000);
    if (!name || !description) { result.skipped++; continue; }

    const inserted = await db.query(
      `INSERT INTO items
         (kind, reporter_id, name, category, brand, color, description, location_text,
          occurred_at, storage_location, verification_question, status)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,'active')
       RETURNING id`,
      [
        raw.type, req.user.id, name, String(raw.cat || 'Other').slice(0, 60),
        raw.brand ? String(raw.brand).slice(0, 80) : null,
        raw.color ? String(raw.color).slice(0, 40) : null,
        description, raw.loc ? String(raw.loc).slice(0, 200) : null,
        Number(raw.when) ? new Date(Number(raw.when)) : new Date(),
        raw.store ? String(raw.store).slice(0, 200) : null,
        raw.q ? String(raw.q).slice(0, 200) : null
      ]
    );

    const newId = inserted.rows[0].id;
    if (raw.id) map.set(String(raw.id), newId);

    if (raw.photo && typeof raw.photo === 'string' && raw.photo.startsWith('data:image/')) {
      try {
        await storage.saveDataUrlImage({
          dataUrl: raw.photo,
          itemId: newId,
          uploaderId: req.user.id,
          isPrivate: raw.type !== 'found'
        });
      } catch (err) {
        console.error('Imported photo skipped:', err.message);
      }
    }
    result.items++;
  }

  for (const raw of parsed.data.claims) {
    const newItemId = map.get(String(raw?.item || ''));
    if (!newItemId) { result.skipped++; continue; }
    const item = await db.query('SELECT reporter_id FROM items WHERE id = $1', [newItemId]);
    if (!item.rowCount || item.rows[0].reporter_id === req.user.id) { result.skipped++; continue; }

    const existing = await db.query(
      'SELECT id FROM claims WHERE item_id = $1 AND claimant_id = $2',
      [newItemId, req.user.id]
    );
    if (existing.rowCount) { result.skipped++; continue; }

    await db.query(
      `INSERT INTO claims (item_id, claimant_id, answer_hash, answer_matched, evidence, status)
       VALUES ($1,$2,NULL,NULL,$3,'submitted')`,
      [newItemId, req.user.id, raw.evidence ? String(raw.evidence).slice(0, 2000) : (raw.answer ? String(raw.answer).slice(0, 2000) : null)]
    );
    result.claims++;
  }

  await security.audit(req, 'data.local.import', 'user', req.user.id, result);
  res.json({ ok: true, ...result });
});

router.get('/my-summary', security.requireAuth, async (req, res) => {
  const items = await db.query(
    `SELECT i.*, u.full_name AS reporter_name, o.name AS org_name,
            img.id AS image_id, img.width AS image_width, img.height AS image_height
     FROM items i LEFT JOIN users u ON u.id = i.reporter_id
     LEFT JOIN organizations o ON o.id = i.org_id
     LEFT JOIN LATERAL (SELECT id, width, height FROM item_images WHERE item_id = i.id LIMIT 1) img ON true
     WHERE i.reporter_id = $1 AND i.deleted_at IS NULL
     ORDER BY i.created_at DESC LIMIT 50`,
    [req.user.id]
  );
  const claims = await db.query(
    `SELECT c.*, i.name AS item_name, i.kind AS item_kind, i.status AS item_status,
            h.id AS handover_id, h.scheduled_at AS handover_scheduled_at,
            h.location AS handover_location, h.completed_at AS handover_completed_at
     FROM claims c JOIN items i ON i.id = c.item_id
     LEFT JOIN handovers h ON h.claim_id = c.id
     WHERE c.claimant_id = $1 ORDER BY c.created_at DESC LIMIT 50`,
    [req.user.id]
  );
  res.json({ items: items.rows.map(serializeItem), claims: claims.rows });
});

module.exports = router;
