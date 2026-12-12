'use strict';

const express = require('express');
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const { z } = require('zod');
const db = require('../db');
const config = require('../config');
const security = require('../security');
const storage = require('../storage');
const matching = require('../matching');
const { item: serializeItem } = require('../serializers');
const { notify, notifyMany } = require('../notifications');

const router = express.Router();

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: config.maxUploadMb * 1024 * 1024, files: 1 },
  fileFilter(req, file, cb) {
    if (!/^image\/(jpeg|png|webp)$/i.test(file.mimetype)) {
      return cb(new security.HttpError(400, 'Only JPEG, PNG or WebP photos are allowed'));
    }
    cb(null, true);
  }
});

const ITEM_SELECT = `
  SELECT i.*,
         u.full_name AS reporter_name,
         o.name AS org_name,
         img.id AS image_id,
         img.width AS image_width,
         img.height AS image_height,
         img.phash AS phash
  FROM items i
  LEFT JOIN users u ON u.id = i.reporter_id
  LEFT JOIN organizations o ON o.id = i.org_id
  LEFT JOIN LATERAL (
    SELECT id, width, height, phash
    FROM item_images
    WHERE item_id = i.id
    ORDER BY created_at ASC
    LIMIT 1
  ) img ON true
`;

function firstIssue(error) {
  const flat = error.flatten?.();
  return flat?.fieldErrors ? Object.values(flat.fieldErrors).flat()[0] : 'Please check the details you entered.';
}

async function getItem(id) {
  const r = await db.query(`${ITEM_SELECT} WHERE i.id = $1`, [id]);
  return r.rows[0] || null;
}

async function candidateItems(kind, excludeId) {
  const r = await db.query(
    `${ITEM_SELECT}
     WHERE i.kind = $1 AND i.status = 'active' AND i.is_sample = false
       AND i.deleted_at IS NULL AND i.id <> $2
     ORDER BY i.created_at DESC
     LIMIT 300`,
    [kind, excludeId]
  );
  return r.rows;
}

async function informMatches(newItem) {
  try {
    const opposite = newItem.kind === 'lost' ? 'found' : 'lost';
    const candidates = await candidateItems(opposite, newItem.id);
    const ranked = newItem.kind === 'lost'
      ? matching.rankMatches(newItem, candidates, 45)
      : candidates
        .map((lost) => ({ item: lost, match: matching.scorePair(lost, newItem) }))
        .filter((x) => x.match.pct >= 45)
        .sort((a, b) => b.match.pct - a.match.pct);

    if (!ranked.length) return;

    const top = ranked.slice(0, 5);

    if (newItem.kind === 'lost') {
      await notify(newItem.reporter_id, {
        type: 'match',
        title: `${top.length} possible match${top.length === 1 ? '' : 'es'} found`,
        body: `We found possible matches for "${newItem.name}". Check why they match, then open an item to claim it.`,
        link: `#matches/${newItem.id}`,
        data: { itemId: newItem.id, count: top.length }
      });

      // Each finder gets a link to their own found report, because lost
      // reports and their match pages are private to the lost reporter.
      for (const match of top) {
        const reporter = match.item.reporter_id;
        if (!reporter || reporter === newItem.reporter_id) continue;
        await notify(reporter, {
          type: 'match',
          title: `Possible match for your found "${match.item.name}"`,
          body: `A newly reported lost item may match "${newItem.name}" (${match.match.pct}% indicator). This is not proof of ownership.`,
          link: `#matches/${match.item.id}`,
          data: { itemId: match.item.id, lostId: newItem.id, score: match.match.pct }
        });
      }
    } else {
      // Each lost reporter gets a link to their own lost report, not the best
      // match's report, so the notification is accurate for every recipient.
      for (const match of top) {
        const reporter = match.item.reporter_id;
        if (!reporter || reporter === newItem.reporter_id) continue;
        await notify(reporter, {
          type: 'match',
          title: `Possible match for your lost "${match.item.name}"`,
          body: `A found item reported as "${newItem.name}" may be yours (${match.match.pct}% indicator). This is not proof of ownership.`,
          link: `#matches/${match.item.id}`,
          data: { itemId: match.item.id, foundId: newItem.id, score: match.match.pct }
        });
      }
    }
  } catch (err) {
    console.error('Match notification failed:', err.message);
  }
}

/* ---------------- list & search ---------------- */

router.get('/', async (req, res) => {
  const limit = Math.min(Number(req.query.limit) || 24, 60);
  const offset = Math.max(Number(req.query.offset) || 0, 0);
  const q = String(req.query.q || '').trim().slice(0, 120);
  const category = String(req.query.category || '').trim().slice(0, 60);
  const kind = ['lost', 'found', 'all'].includes(req.query.kind) ? req.query.kind : 'found';
  const mine = req.query.mine === 'true' || req.query.mine === '1';
  const scope = String(req.query.scope || '');

  const where = ['i.deleted_at IS NULL'];
  const params = [];

  if (mine) {
    if (!req.user) return res.status(401).json({ error: 'Please sign in first.' });
    params.push(req.user.id);
    where.push(`i.reporter_id = $${params.length}`);
    if (kind !== 'all') { params.push(kind); where.push(`i.kind = $${params.length}`); }
  } else if (scope === 'org') {
    if (!req.user) return res.status(401).json({ error: 'Please sign in first.' });
    if (!security.isAdmin(req.user) && !security.isOrgStaff(req.user)) {
      return res.status(403).json({ error: 'Organization access only.' });
    }
    if (!security.isAdmin(req.user)) {
      params.push(req.user.orgId);
      where.push(`i.org_id = $${params.length}`);
    }
    if (kind !== 'all') { params.push(kind); where.push(`i.kind = $${params.length}`); }
    where.push(`i.is_sample = false`);
  } else if (security.isAdmin(req.user) && req.query.all === 'true') {
    if (kind !== 'all') { params.push(kind); where.push(`i.kind = $${params.length}`); }
  } else if (kind === 'found') {
    where.push(`i.kind = 'found'`, `i.status = 'active'`);
  } else if (kind === 'lost') {
    if (!req.user) return res.status(401).json({ error: 'Sign in to view lost reports.' });
    params.push(req.user.id);
    where.push(`i.kind = 'lost'`, `i.reporter_id = $${params.length}`);
  } else {
    if (!req.user) return res.status(401).json({ error: 'Sign in to view this list.' });
    params.push(req.user.id);
    where.push(`i.reporter_id = $${params.length}`);
  }

  if (q) {
    params.push(`%${q}%`);
    where.push(`(i.name ILIKE $${params.length} OR i.description ILIKE $${params.length}
                 OR i.brand ILIKE $${params.length} OR i.color ILIKE $${params.length}
                 OR i.location_text ILIKE $${params.length})`);
  }
  if (category) {
    params.push(category);
    where.push(`i.category = $${params.length}`);
  }

  params.push(limit, offset);
  const sql = `${ITEM_SELECT} WHERE ${where.join(' AND ')}
               ORDER BY (i.status = 'active') DESC, i.created_at DESC
               LIMIT $${params.length - 1} OFFSET $${params.length}`;

  const rows = await db.query(sql, params);
  const serialized = rows.rows.map(serializeItem);

  if (req.user) {
    const itemIds = serialized.map((i) => i.id);
    if (itemIds.length) {
      const reactionRows = await db.query(
        `SELECT item_id, reaction, count(*)::int AS count
         FROM item_reactions
         WHERE item_id = ANY($1::uuid[])
         GROUP BY item_id, reaction`,
        [itemIds]
      );
      const myReactions = await db.query(
        `SELECT item_id, reaction FROM item_reactions
         WHERE item_id = ANY($1::uuid[]) AND user_id = $2`,
        [itemIds, req.user.id]
      );
      const byItem = {};
      for (const r of reactionRows.rows) {
        if (!byItem[r.item_id]) byItem[r.item_id] = { likes: 0, dislikes: 0 };
        byItem[r.item_id][r.reaction] = r.count;
      }
      const mine = {};
      for (const r of myReactions.rows) mine[r.item_id] = r.reaction;
      for (const item of serialized) {
        item.reactions = { ...(byItem[item.id] || { likes: 0, dislikes: 0 }), mine: mine[item.id] || null };
      }
    }
  }

  res.json({ items: serialized, limit, offset });
});

/* ---------------- matches ---------------- */

router.get('/:id/matches', security.requireAuth, async (req, res) => {
  const found = await getItem(req.params.id);
  if (!found || found.deleted_at) return res.status(404).json({ error: 'Report not found.' });

  if (!security.canManageItem(req.user, found)) {
    return res.status(403).json({ error: 'You can only see matches for your own reports.' });
  }

  const opposite = found.kind === 'lost' ? 'found' : 'lost';
  const candidates = await candidateItems(opposite, found.id);

  const ranked = found.kind === 'lost'
    ? matching.rankMatches(found, candidates, 20)
    : candidates
      .map((lost) => ({ item: lost, match: matching.scorePair(lost, found) }))
      .filter((x) => x.match.pct >= 20)
      .sort((a, b) => b.match.pct - a.match.pct);

  const canSeePrivate = security.isAdmin(req.user);
  const matches = ranked.slice(0, 25).map(({ item: row, match }) => {
    const serialized = serializeItem(row);
    if (row.kind === 'lost' && !canSeePrivate) {
      // Never leak a lost reporter's private description/contact to a finder.
      return {
        item: {
          id: serialized.id,
          kind: 'lost',
          name: serialized.name,
          category: serialized.category,
          brand: serialized.brand,
          color: serialized.color,
          location: serialized.location,
          occurredAt: serialized.occurredAt,
          status: serialized.status,
          image: null
        },
        match
      };
    }
    return { item: serialized, match };
  });

  res.json({
    item: serializeItem(found),
    matches,
    disclaimer: 'Match scores are hints for humans. They are never proof of ownership and never approve a claim.'
  });
});

/* ---------------- single item ---------------- */

router.get('/:id', async (req, res) => {
  const row = await getItem(req.params.id);
  if (!row || row.deleted_at) return res.status(404).json({ error: 'Report not found.' });
  if (!security.canViewItem(req.user, row)) {
    return res.status(403).json({ error: 'You are not allowed to view this report.' });
  }

  if (req.user && row.reporter_id !== req.user.id && !row.is_sample) {
    db.query('UPDATE items SET view_count = view_count + 1 WHERE id = $1', [row.id]).catch(() => {});
  }

  let myClaim = null;
  if (req.user && row.kind === 'found' && !row.is_sample) {
    const claim = await db.query(
      `SELECT id, status, created_at, answer_matched FROM claims WHERE item_id = $1 AND claimant_id = $2`,
      [row.id, req.user.id]
    );
    if (claim.rowCount) myClaim = claim.rows[0];
  }

  const reactions = await getReactions(row.id, req.user ? req.user.id : null);

  res.json({
    item: serializeItem(row),
    canManage: security.canManageItem(req.user, row),
    myClaim,
    reactions,
    disclaimer: 'A report is not proof of ownership. Claims are checked by a human.'
  });
});

/* ---------------- create ---------------- */

const createSchema = z.object({
  kind: z.enum(['lost', 'found']),
  name: z.string().trim().min(2).max(140),
  category: z.string().trim().min(1).max(60).default('Other'),
  brand: z.string().trim().max(80).optional().default(''),
  color: z.string().trim().max(40).optional().default(''),
  description: z.string().trim().min(5).max(3000),
  location: z.string().trim().max(200).optional().default(''),
  lat: z.number().min(-90).max(90).nullable().optional(),
  lng: z.number().min(-180).max(180).nullable().optional(),
  occurredAt: z.string().datetime({ offset: true }).or(z.string().datetime()).optional(),
  storageLocation: z.string().trim().max(200).optional().default(''),
  verificationQuestion: z.string().trim().max(200).optional().default(''),
  verificationAnswer: z.string().trim().max(200).optional().default(''),
  hiddenFeature: z.string().trim().max(200).optional().default(''),
  orgId: z.string().uuid().nullable().optional(),
  photo: z.string().max(config.maxUploadMb * 1.4 * 1024 * 1024).optional().default('')
});

router.post('/', security.requireVerified, async (req, res) => {
  const parsed = createSchema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: firstIssue(parsed.error) });
  const data = parsed.data;

  if (data.kind === 'found' && (!data.verificationQuestion || !data.verificationAnswer)) {
    return res.status(400).json({
      error: 'For a found item, add a private verification question and its expected answer.'
    });
  }

  let orgId = null;
  if (data.orgId) {
    if (!security.isAdmin(req.user) && !(security.isOrgStaff(req.user) && req.user.orgId === data.orgId)) {
      return res.status(403).json({ error: 'You cannot post for that organization.' });
    }
    orgId = data.orgId;
  } else if (security.isOrgStaff(req.user) && req.user.orgId) {
    orgId = req.user.orgId;
  }

  const question = data.kind === 'found'
    ? data.verificationQuestion
    : (data.verificationQuestion || (data.hiddenFeature ? 'Hidden identifying feature' : ''));
  const answer = data.kind === 'found' ? data.verificationAnswer : data.hiddenFeature;
  const answerHash = answer ? await security.hashAnswer(answer) : null;

  const inserted = await db.query(
    `INSERT INTO items
       (kind, reporter_id, org_id, name, category, brand, color, description, location_text,
        lat, lng, occurred_at, storage_location, verification_question, verification_answer_hash)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)
     RETURNING id`,
    [
      data.kind, req.user.id, orgId, data.name, data.category, data.brand || null,
      data.color || null, data.description, data.location || null, data.lat ?? null,
      data.lng ?? null, data.occurredAt ? new Date(data.occurredAt) : new Date(),
      data.storageLocation || null, question || null, answerHash
    ]
  );

  const itemId = inserted.rows[0].id;

  try {
    if (data.photo) {
      await storage.saveDataUrlImage({
        dataUrl: data.photo,
        itemId,
        uploaderId: req.user.id,
        isPrivate: data.kind !== 'found'
      });
    }
  } catch (err) {
    await db.query('DELETE FROM items WHERE id = $1', [itemId]);
    return res.status(400).json({ error: err.message || 'Photo could not be saved.' });
  }

  const row = await getItem(itemId);
  await security.audit(req, `item.${data.kind}.create`, 'item', itemId, { name: data.name });

  // Matching runs after the response so a slow calculation cannot block the form.
  setImmediate(() => informMatches(row));

  res.status(201).json({ item: serializeItem(row), disclaimer: 'Match scores are indicators, not proof of ownership.' });
});

/* ---------------- update ---------------- */

router.patch('/:id', security.requireVerified, async (req, res) => {
  const row = await getItem(req.params.id);
  if (!row || row.deleted_at) return res.status(404).json({ error: 'Report not found.' });
  if (!security.canManageItem(req.user, row)) return res.status(403).json({ error: 'You cannot edit this report.' });

  const schema = z.object({
    name: z.string().trim().min(2).max(140).optional(),
    category: z.string().trim().min(1).max(60).optional(),
    brand: z.string().trim().max(80).optional(),
    color: z.string().trim().max(40).optional(),
    description: z.string().trim().min(5).max(3000).optional(),
    location: z.string().trim().max(200).optional(),
    lat: z.number().min(-90).max(90).nullable().optional(),
    lng: z.number().min(-180).max(180).nullable().optional(),
    occurredAt: z.string().datetime({ offset: true }).or(z.string().datetime()).optional(),
    storageLocation: z.string().trim().max(200).optional(),
    verificationQuestion: z.string().trim().max(200).optional(),
    verificationAnswer: z.string().trim().max(200).optional(),
    status: z.enum(['active', 'matched', 'claimed', 'returned', 'archived']).optional()
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: firstIssue(parsed.error) });
  const d = parsed.data;

  const isManager = security.isAdmin(req.user) || security.isOrgStaff(req.user);
  if (d.status && !isManager && !['active', 'archived'].includes(d.status)) {
    return res.status(403).json({ error: 'Only staff can set that status. Use the claim/handover flow.' });
  }

  const answerHash = d.verificationAnswer ? await security.hashAnswer(d.verificationAnswer) : null;

  await db.query(
    `UPDATE items SET
       name = COALESCE($2, name),
       category = COALESCE($3, category),
       brand = COALESCE($4, brand),
       color = COALESCE($5, color),
       description = COALESCE($6, description),
       location_text = COALESCE($7, location_text),
       lat = COALESCE($8, lat),
       lng = COALESCE($9, lng),
       occurred_at = COALESCE($10, occurred_at),
       storage_location = COALESCE($11, storage_location),
       verification_question = COALESCE($12, verification_question),
       verification_answer_hash = COALESCE($13, verification_answer_hash),
       status = COALESCE($14, status),
       updated_at = now()
     WHERE id = $1`,
    [
      row.id, d.name ?? null, d.category ?? null, d.brand ?? null, d.color ?? null,
      d.description ?? null, d.location ?? null, d.lat ?? null, d.lng ?? null,
      d.occurredAt ? new Date(d.occurredAt) : null, d.storageLocation ?? null,
      d.verificationQuestion ?? null, answerHash, d.status ?? null
    ]
  );

  if (d.status && d.status !== row.status) {
    const claimants = await db.query('SELECT claimant_id FROM claims WHERE item_id = $1', [row.id]);
    await notifyMany(claimants.rows.map((c) => c.claimant_id), {
      type: 'status',
      title: 'Item status changed',
      body: `"${row.name}" is now marked ${d.status}.`,
      link: row.kind === 'found' ? `#item/${row.id}` : `#mine`,
      data: { itemId: row.id, status: d.status }
    });
  }

  await security.audit(req, 'item.update', 'item', row.id, { fields: Object.keys(d) });
  res.json({ item: serializeItem(await getItem(row.id)) });
});

/* ---------------- delete ---------------- */

router.delete('/:id', security.requireVerified, async (req, res) => {
  const row = await getItem(req.params.id);
  if (!row || row.deleted_at) return res.status(404).json({ error: 'Report not found.' });
  if (!security.canManageItem(req.user, row)) return res.status(403).json({ error: 'You cannot delete this report.' });

  await db.query(`UPDATE items SET status = 'archived', deleted_at = now(), updated_at = now() WHERE id = $1`, [row.id]);
  await storage.deleteImagesForItem(row.id);

  const claimants = await db.query('SELECT claimant_id FROM claims WHERE item_id = $1', [row.id]);
  await notifyMany(claimants.rows.map((c) => c.claimant_id), {
    type: 'status',
    title: 'Report removed',
    body: 'A report you claimed was removed by its owner or an administrator.',
    link: '#alerts',
    data: { itemId: row.id }
  });

  await security.audit(req, 'item.delete', 'item', row.id, { name: row.name });
  res.json({ ok: true });
});

/* ---------------- image upload & delivery ---------------- */

router.post('/:id/image', security.requireVerified, upload.single('photo'), async (req, res) => {
  const row = await getItem(req.params.id);
  if (!row || row.deleted_at) return res.status(404).json({ error: 'Report not found.' });
  if (!security.canManageItem(req.user, row)) return res.status(403).json({ error: 'You cannot change this photo.' });
  if (!req.file) return res.status(400).json({ error: 'Choose a photo to upload.' });

  const existing = await db.query('SELECT * FROM item_images WHERE item_id = $1', [row.id]);
  for (const img of existing.rows) await storage.deleteImageRow(img);

  const saved = await storage.saveImageBuffer({
    buffer: req.file.buffer,
    itemId: row.id,
    uploaderId: req.user.id,
    originalName: req.file.originalname,
    isPrivate: row.kind !== 'found'
  });

  await security.audit(req, 'item.image.upload', 'item', row.id, { imageId: saved.id, bytes: req.file.size });
  res.status(201).json({ image: { id: saved.id, url: `/api/images/${saved.id}` } });
});

router.get('/:id/qr', async (req, res) => {
  const QR = require('qrcode');
  const row = await getItem(req.params.id);
  if (!row || row.deleted_at) return res.status(404).end();
  if (!security.canViewItem(req.user, row)) return res.status(403).end();

  const url = `${config.appUrl}/#item/${row.id}`;
  const png = await QR.toBuffer(url, { width: 280, margin: 1 });
  res.type('png').set('Cache-Control', 'no-store').send(png);
});

/* ---------------- reactions (like / dislike) ---------------- */

async function getReactions(itemId, userId) {
  const result = await db.query(
    `SELECT reaction, count(*)::int AS count
     FROM item_reactions
     WHERE item_id = $1
     GROUP BY reaction`,
    [itemId]
  );
  const likes = result.rows.find((r) => r.reaction === 'like') || { count: 0 };
  const dislikes = result.rows.find((r) => r.reaction === 'dislike') || { count: 0 };
  let mine = null;
  if (userId) {
    const me = await db.query(
      `SELECT reaction FROM item_reactions WHERE item_id = $1 AND user_id = $2`,
      [itemId, userId]
    );
    if (me.rowCount) mine = me.rows[0].reaction;
  }
  return { likes: likes.count, dislikes: dislikes.count, mine };
}

router.get('/:id/reactions', async (req, res) => {
  const row = await getItem(req.params.id);
  if (!row || row.deleted_at) return res.status(404).json({ error: 'Report not found.' });
  if (!security.canViewItem(req.user, row)) return res.status(403).json({ error: 'You are not allowed to view this report.' });
  const reactions = await getReactions(row.id, req.user ? req.user.id : null);
  res.json({ reactions });
});

router.post('/:id/like', security.requireAuth, async (req, res) => {
  const row = await getItem(req.params.id);
  if (!row || row.deleted_at) return res.status(404).json({ error: 'Report not found.' });
  if (!security.canViewItem(req.user, row)) return res.status(403).json({ error: 'You are not allowed to react to this report.' });
  const reactions = await setReaction(row.id, req.user.id, 'like');
  await security.audit(req, 'item.reaction.like', 'item', row.id);
  res.json({ ok: true, reactions });
});

router.post('/:id/dislike', security.requireAuth, async (req, res) => {
  const row = await getItem(req.params.id);
  if (!row || row.deleted_at) return res.status(404).json({ error: 'Report not found.' });
  if (!security.canViewItem(req.user, row)) return res.status(403).json({ error: 'You are not allowed to react to this report.' });
  const reactions = await setReaction(row.id, req.user.id, 'dislike');
  await security.audit(req, 'item.reaction.dislike', 'item', row.id);
  res.json({ ok: true, reactions });
});

router.delete('/:id/reaction', security.requireAuth, async (req, res) => {
  const row = await getItem(req.params.id);
  if (!row || row.deleted_at) return res.status(404).json({ error: 'Report not found.' });
  if (!security.canViewItem(req.user, row)) return res.status(403).json({ error: 'You are not allowed to react to this report.' });
  await db.query('DELETE FROM item_reactions WHERE item_id = $1 AND user_id = $2', [row.id, req.user.id]);
  await security.audit(req, 'item.reaction.remove', 'item', row.id);
  const reactions = await getReactions(row.id, req.user.id);
  res.json({ ok: true, reactions });
});

async function setReaction(itemId, userId, reaction) {
  await db.tx(async (client) => {
    await client.query(
      `INSERT INTO item_reactions (item_id, user_id, reaction, created_at, updated_at)
       VALUES ($1, $2, $3, now(), now())
       ON CONFLICT (item_id, user_id)
       DO UPDATE SET reaction = $3, updated_at = now()`,
      [itemId, userId, reaction]
    );
  });
  return getReactions(itemId, userId);
}

module.exports = { router, getItem, candidateItems, informMatches, ITEM_SELECT, getReactions };
