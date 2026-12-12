'use strict';

const express = require('express');
const multer = require('multer');
const rateLimit = require('express-rate-limit');
const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const QR = require('qrcode');
const { z } = require('zod');
const db = require('../db');
const config = require('../config');
const security = require('../security');
const storage = require('../storage');
const { notify, notifyMany } = require('../notifications');
const realtime = require('../realtime');
const { claim: serializeClaim, message: serializeMessage } = require('../serializers');

const router = express.Router();

const CLAIM_SELECT = `
  SELECT c.*,
         cu.full_name AS claimant_name,
         cu.phone AS claimant_phone,
         i.name AS item_name,
         i.kind AS item_kind,
         i.status AS item_status,
         i.reporter_id AS item_reporter_id,
         i.org_id AS item_org_id,
         ru.full_name AS reporter_name,
         ru.phone AS reporter_phone,
         img.id AS item_image_id,
         h.id AS handover_id,
         h.scheduled_at AS handover_scheduled_at,
         h.location AS handover_location,
         h.completed_at AS handover_completed_at
  FROM claims c
  JOIN users cu ON cu.id = c.claimant_id
  JOIN items i ON i.id = c.item_id
  LEFT JOIN users ru ON ru.id = i.reporter_id
  LEFT JOIN LATERAL (
    SELECT id FROM item_images WHERE item_id = i.id ORDER BY created_at ASC LIMIT 1
  ) img ON true
  LEFT JOIN handovers h ON h.claim_id = c.id
`;

function firstIssue(error) {
  const flat = error.flatten?.();
  return flat?.fieldErrors ? Object.values(flat.fieldErrors).flat()[0] : 'Please check the details you entered.';
}

async function getClaim(id) {
  const r = await db.query(`${CLAIM_SELECT} WHERE c.id = $1`, [id]);
  return r.rows[0] || null;
}

function canViewClaim(user, row) {
  if (!user || !row) return false;
  if (security.isAdmin(user)) return true;
  if (row.claimant_id === user.id || row.item_reporter_id === user.id) return true;
  if (security.isOrgStaff(user) && row.item_org_id && row.item_org_id === user.orgId) return true;
  return false;
}

function canReviewClaim(user, row) {
  if (!user || !row) return false;
  if (security.isAdmin(user)) return true;
  if (row.item_reporter_id === user.id) return true;
  if (security.isOrgStaff(user) && row.item_org_id && row.item_org_id === user.orgId) return true;
  return false;
}

function makeHandoverCode() {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let raw = '';
  for (let i = 0; i < 8; i++) raw += alphabet[crypto.randomInt(0, alphabet.length)];
  return raw.slice(0, 4) + '-' + raw.slice(4);
}

const claimLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  limit: 20,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  message: { error: 'Too many claim attempts. Please try again later.' }
});

const messageLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: 30,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  message: { error: 'Too many messages. Slow down a little.' }
});

const handoverLimiter = rateLimit({
  windowMs: 10 * 60 * 1000,
  limit: 15,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  message: { error: 'Too many handover attempts. Please wait.' }
});

const handoverQrLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: 60,
  standardHeaders: 'draft-7',
  legacyHeaders: false
});

/**
 * Photo proof uploads: memory storage so Sharp can re-encode the image
 * securely before it is written outside the public folder.
 */
const proofUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: config.maxUploadMb * 1024 * 1024, files: 1 },
  fileFilter(req, file, cb) {
    if (!/^image\/(jpeg|jpg|png|webp)$/i.test(file.mimetype)) {
      return cb(new security.HttpError(400, 'Only JPEG, PNG or WebP photos are allowed'));
    }
    cb(null, true);
  }
});

/**
 * Only the claimant (the recipient who received the item) may upload a photo
 * proof of receipt, and only after the handover is complete.
 */
function canUploadPhotoProof(user, row) {
  if (!user || !row) return false;
  return row.claimant_id === user.id;
}

/* ---------------- submit claim ---------------- */

router.post('/items/:id/claims', security.requireVerified, claimLimiter, async (req, res) => {
  const schema = z.object({
    answer: z.string().trim().max(500).optional().default(''),
    evidence: z.string().trim().max(2000).optional().default('')
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: firstIssue(parsed.error) });

  const item = await db.query(
    `SELECT id, kind, status, reporter_id, name, org_id, verification_question,
            verification_answer_hash, is_sample
     FROM items WHERE id = $1 AND deleted_at IS NULL`,
    [req.params.id]
  );

  if (!item.rowCount) return res.status(404).json({ error: 'Report not found.' });
  const row = item.rows[0];
  if (row.kind !== 'found') return res.status(400).json({ error: 'Only found items can be claimed.' });
  if (row.is_sample) return res.status(400).json({ error: 'Sample items cannot be claimed.' });
  if (row.status !== 'active') return res.status(409).json({ error: 'This item is not open for claims.' });
  if (row.reporter_id === req.user.id) return res.status(400).json({ error: 'You cannot claim an item you reported.' });

  const existing = await db.query('SELECT id FROM claims WHERE item_id = $1 AND claimant_id = $2', [row.id, req.user.id]);
  if (existing.rowCount) return res.status(409).json({ error: 'You already submitted a claim for this item.' });

  if (row.verification_answer_hash && !parsed.data.answer) {
    return res.status(400).json({ error: 'Answer the finder\'s private question.' });
  }

  const answerMatched = row.verification_answer_hash
    ? await security.verifyAnswer(parsed.data.answer, row.verification_answer_hash)
    : null;
  const answerHash = parsed.data.answer ? await security.hashAnswer(parsed.data.answer) : null;

  const inserted = await db.query(
    `INSERT INTO claims (item_id, claimant_id, answer_hash, answer_matched, evidence, status)
     VALUES ($1, $2, $3, $4, $5, 'submitted')
     RETURNING id`,
    [row.id, req.user.id, answerHash, answerMatched, parsed.data.evidence || null]
  );

  await security.audit(req, 'claim.submit', 'claim', inserted.rows[0].id, {
    itemId: row.id,
    answerMatched
  });

  await notify(row.reporter_id, {
    type: 'claim',
    title: 'A new claim was submitted',
    body: `Someone submitted a claim for "${row.name}". Review the claim, but never rely on a match score alone.`,
    link: `#claim/${inserted.rows[0].id}`,
    data: { claimId: inserted.rows[0].id, itemId: row.id }
  });

  await notify(req.user.id, {
    type: 'claim',
    title: 'Claim submitted',
    body: `Your claim for "${row.name}" is waiting for the reporter to review it.`,
    link: `#claim/${inserted.rows[0].id}`,
    data: { claimId: inserted.rows[0].id, itemId: row.id }
  });

  res.status(201).json({
    claim: serializeClaim(await getClaim(inserted.rows[0].id)),
    answerMatched,
    message: 'Claim submitted for human review. An answer match is not automatic approval.'
  });
});

/* ---------------- my claims ---------------- */

router.get('/claims/mine', security.requireAuth, async (req, res) => {
  const r = await db.query(`${CLAIM_SELECT} WHERE c.claimant_id = $1 ORDER BY c.created_at DESC`, [req.user.id]);
  res.json({ claims: r.rows.map(serializeClaim) });
});

/* ---------------- claims for an item (owner/staff) ---------------- */

router.get('/items/:id/claims', security.requireAuth, async (req, res) => {
  const item = await db.query('SELECT id, reporter_id, org_id FROM items WHERE id = $1 AND deleted_at IS NULL', [req.params.id]);
  if (!item.rowCount) return res.status(404).json({ error: 'Report not found.' });
  const row = item.rows[0];
  const allowed = security.isAdmin(req.user) || row.reporter_id === req.user.id ||
    (security.isOrgStaff(req.user) && row.org_id === req.user.orgId);
  if (!allowed) return res.status(403).json({ error: 'Only the reporter or staff can see claims.' });

  const r = await db.query(`${CLAIM_SELECT} WHERE c.item_id = $1 ORDER BY c.created_at DESC`, [row.id]);
  res.json({ claims: r.rows.map(serializeClaim) });
});

/* ---------------- single claim ---------------- */

router.get('/claims/:id', security.requireAuth, async (req, res) => {
  const row = await getClaim(req.params.id);
  if (!row) return res.status(404).json({ error: 'Claim not found.' });
  if (!canViewClaim(req.user, row)) return res.status(403).json({ error: 'You cannot view this claim.' });

  // Contact sharing between claim participants (owner and finder).
  // Both parties in a claim can see each other's phone and email so they
  // can arrange the handover. Never exposed publicly to unrelated users.
  const isParticipant = security.isAdmin(req.user) || row.claimant_id === req.user.id || row.item_reporter_id === req.user.id;

  let claimantContact = null;
  let reporterContact = null;
  if (isParticipant) {
    if (row.claimant_phone) claimantContact = { phone: row.claimant_phone, name: row.claimant_name };
    if (row.reporter_phone) reporterContact = { phone: row.reporter_phone, name: row.reporter_name };
  }

  // Photo proof of the completed handover (visible to participants + admins).
  let photoProof = null;
  if (row.handover_id && row.handover_completed_at) {
    const proof = await storage.getProofByHandover(row.handover_id);
    if (proof) {
      photoProof = {
        id: proof.id,
        submittedAt: proof.submitted_at,
        url: `/api/claims/${req.params.id}/handover/photo-proof/image`,
        width: proof.width,
        height: proof.height
      };
    }
  }

  res.json({
    claim: serializeClaim(row),
    canReview: canReviewClaim(req.user, row),
    isClaimant: row.claimant_id === req.user.id,
    isReporter: row.item_reporter_id === req.user.id,
    claimantContact,
    reporterContact,
    finderPhone: reporterContact?.phone || null,
    finderName: reporterContact?.name || null,
    photoProof
  });
});

router.delete('/claims/:id', security.requireAuth, async (req, res) => {
  const row = await getClaim(req.params.id);
  if (!row) return res.status(404).json({ error: 'Claim not found.' });
  if (row.claimant_id !== req.user.id && !security.isAdmin(req.user)) {
    return res.status(403).json({ error: 'You cannot withdraw this claim.' });
  }
  if (!['submitted'].includes(row.status)) {
    return res.status(409).json({ error: 'Only a claim that is still waiting can be withdrawn.' });
  }
  await db.query('DELETE FROM claims WHERE id = $1', [row.id]);
  await security.audit(req, 'claim.withdraw', 'claim', row.id, { itemId: row.item_id });
  res.json({ ok: true });
});

/* ---------------- review (human decision only) ---------------- */

router.patch('/claims/:id/review', security.requireVerified, async (req, res) => {
  const schema = z.object({
    decision: z.enum(['approve', 'reject']),
    note: z.string().trim().max(1000).optional().default('')
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: firstIssue(parsed.error) });

  const row = await getClaim(req.params.id);
  if (!row) return res.status(404).json({ error: 'Claim not found.' });
  if (!canReviewClaim(req.user, row)) return res.status(403).json({ error: 'Only the reporter or staff can review this claim.' });
  if (row.status !== 'submitted') return res.status(409).json({ error: 'This claim was already reviewed.' });

  const item = await db.query('SELECT id, name, status, reporter_id, kind FROM items WHERE id = $1', [row.item_id]);
  if (!item.rowCount) return res.status(404).json({ error: 'Report not found.' });
  if (item.rows[0].status !== 'active') return res.status(409).json({ error: 'This item is no longer open.' });

  if (parsed.data.decision === 'reject') {
    await db.query(
      `UPDATE claims SET status = 'rejected', reviewed_by = $2, reviewed_at = now(), decision_note = $3, updated_at = now()
       WHERE id = $1`,
      [row.id, req.user.id, parsed.data.note || null]
    );
    await security.audit(req, 'claim.reject', 'claim', row.id, { itemId: row.item_id });
    await notify(row.claimant_id, {
      type: 'claim',
      title: 'Claim not approved',
      body: `The claim for "${row.item_name}" was not approved.${parsed.data.note ? ' Note: ' + parsed.data.note : ''}`,
      link: `#claim/${row.id}`,
      data: { claimId: row.id, itemId: row.item_id }
    });
    return res.json({ ok: true, status: 'rejected' });
  }

  const code = makeHandoverCode();
  const codeHash = await bcrypt.hash(code.replace('-', ''), 10);
  const codeEnc = security.encryptSecret(code);

  await db.tx(async (client) => {
    await client.query(
      `UPDATE claims SET status = 'approved', reviewed_by = $2, reviewed_at = now(), decision_note = $3, updated_at = now()
       WHERE id = $1`,
      [row.id, req.user.id, parsed.data.note || null]
    );
    await client.query(
      `INSERT INTO handovers (claim_id, item_id, code_hash, code_enc)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (claim_id) DO NOTHING`,
      [row.id, row.item_id, codeHash, codeEnc]
    );
    await client.query(`UPDATE items SET status = 'claimed', updated_at = now() WHERE id = $1`, [row.item_id]);

    // Other waiting claims are closed with a neutral notification.
    const others = await client.query(
      `SELECT id, claimant_id FROM claims WHERE item_id = $1 AND id <> $2 AND status = 'submitted'`,
      [row.item_id, row.id]
    );
    await client.query(
      `UPDATE claims SET status = 'rejected', reviewed_by = $2, reviewed_at = now(),
         decision_note = 'Another claim was approved for this item.', updated_at = now()
       WHERE item_id = $1 AND id <> $2 AND status = 'submitted'`,
      [row.item_id, row.id]
    );
    for (const other of others.rows) {
      setImmediate(() => notify(other.claimant_id, {
        type: 'claim',
        title: 'Claim not approved',
        body: `Another claim was approved for "${row.item_name}".`,
        link: `#claim/${other.id}`,
        data: { claimId: other.id, itemId: row.item_id }
      }));
    }
  });

  await security.audit(req, 'claim.approve', 'claim', row.id, { itemId: row.item_id });

  const participants = [
    { id: row.claimant_id, other: 'reporter' },
    { id: row.item_reporter_id, other: 'claimant' }
  ].filter((p) => p.id);

  await Promise.all(participants.map((p) => notify(p.id, {
    type: 'handover',
    title: 'Claim approved — handover code ready',
    body: `Your handover code for "${row.item_name}" is ${code}. Share it only when you meet in a public place.`,
    link: `#claim/${row.id}`,
    data: { claimId: row.id, itemId: row.item_id, handoverCode: code }
  })));

  res.json({
    ok: true,
    status: 'approved',
    handoverCode: code,
    message: 'Approved by a human. Meet in a public place and complete the handover with the code.'
  });
});

/* ---------------- handover ---------------- */

router.get('/claims/:id/handover', security.requireAuth, async (req, res) => {
  const row = await getClaim(req.params.id);
  if (!row) return res.status(404).json({ error: 'Claim not found.' });
  if (!canViewClaim(req.user, row)) return res.status(403).json({ error: 'You cannot view this handover.' });
  if (!row.handover_id) return res.status(404).json({ error: 'No handover yet. The claim must be approved first.' });

  const h = await db.query('SELECT * FROM handovers WHERE id = $1', [row.handover_id]);
  const handover = h.rows[0];

  let code = null;
  if (row.claimant_id === req.user.id || row.item_reporter_id === req.user.id || security.isAdmin(req.user)) {
    try { code = security.decryptSecret(handover.code_enc); } catch { code = null; }
  }

  res.set('Cache-Control', 'no-store');
  res.json({
    handover: {
      id: handover.id,
      claimId: handover.claim_id,
      scheduledAt: handover.scheduled_at,
      location: handover.location,
      completedAt: handover.completed_at,
      code
    }
  });
});

/**
 * QR version of the handover code, for in-person scanning.
 * Only the claimant, the reporter and admins can see the code at all.
 */
router.get('/claims/:id/handover/qr', security.requireAuth, handoverQrLimiter, async (req, res) => {
  const row = await getClaim(req.params.id);
  if (!row) return res.status(404).json({ error: 'Claim not found.' });
  if (!canViewClaim(req.user, row)) return res.status(403).json({ error: 'You cannot view this handover.' });
  if (!row.handover_id) return res.status(404).json({ error: 'No handover yet. The claim must be approved first.' });

  const allowedToSeeCode = row.claimant_id === req.user.id || row.item_reporter_id === req.user.id || security.isAdmin(req.user);
  if (!allowedToSeeCode) return res.status(403).json({ error: 'Only the claimant, reporter or staff can see the handover code.' });

  const h = await db.query('SELECT code_enc FROM handovers WHERE id = $1', [row.handover_id]);
  if (!h.rowCount) return res.status(404).json({ error: 'Handover not found.' });

  let code;
  try {
    code = security.decryptSecret(h.rows[0].code_enc);
  } catch {
    return res.status(500).json({ error: 'The handover code could not be read.' });
  }

  const png = await QR.toBuffer(code, { width: 260, margin: 1, errorCorrectionLevel: 'M' });
  res.set('Cache-Control', 'no-store');
  res.type('png').send(png);
});

router.patch('/claims/:id/handover', security.requireVerified, async (req, res) => {
  const schema = z.object({
    scheduledAt: z.string().datetime({ offset: true }).or(z.string().datetime()).nullable().optional(),
    location: z.string().trim().max(200).nullable().optional()
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: firstIssue(parsed.error) });

  const row = await getClaim(req.params.id);
  if (!row) return res.status(404).json({ error: 'Claim not found.' });
  if (!canReviewClaim(req.user, row)) return res.status(403).json({ error: 'Only the reporter or staff can schedule the handover.' });
  if (!row.handover_id) return res.status(409).json({ error: 'Approve the claim first.' });
  if (row.handover_completed_at) return res.status(409).json({ error: 'This handover is already complete.' });

  await db.query(
    `UPDATE handovers SET scheduled_at = $2, location = $3 WHERE id = $1`,
    [row.handover_id, parsed.data.scheduledAt ? new Date(parsed.data.scheduledAt) : null, parsed.data.location ?? null]
  );

  await notify(row.claimant_id, {
    type: 'handover',
    title: 'Handover time proposed',
    body: `A handover for "${row.item_name}" was scheduled. Check the time and public meeting place in the app.`,
    link: `#claim/${row.id}`,
    data: { claimId: row.id }
  });

  await security.audit(req, 'handover.schedule', 'handover', row.handover_id, { claimId: row.id });
  res.json({ ok: true });
});

router.post('/claims/:id/handover/complete', security.requireVerified, handoverLimiter, async (req, res) => {
  const schema = z.object({ code: z.string().trim().min(4).max(20) });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: 'Enter the handover code.' });

  const row = await getClaim(req.params.id);
  if (!row) return res.status(404).json({ error: 'Claim not found.' });
  if (!canReviewClaim(req.user, row)) return res.status(403).json({ error: 'Only the reporter or staff can complete the handover.' });
  if (!row.handover_id) return res.status(409).json({ error: 'No handover is ready for this claim.' });
  if (row.handover_completed_at) return res.status(409).json({ error: 'This handover is already complete.' });

  const h = await db.query('SELECT * FROM handovers WHERE id = $1', [row.handover_id]);
  const handover = h.rows[0];
  const normalized = parsed.data.code.trim().toUpperCase().replace(/\s/g, '').replace(/-/g, '');
  const ok = await bcrypt.compare(normalized, handover.code_hash);
  if (!ok) {
    await security.audit(req, 'handover.code.failed', 'handover', handover.id, { claimId: row.id });
    return res.status(400).json({ error: 'That handover code is not correct.' });
  }

  await db.tx(async (client) => {
    await client.query(`UPDATE handovers SET completed_at = now(), completed_by = $2 WHERE id = $1`, [handover.id, req.user.id]);
    await client.query(`UPDATE claims SET status = 'completed', updated_at = now() WHERE id = $1`, [row.id]);
    await client.query(`UPDATE items SET status = 'returned', updated_at = now() WHERE id = $1`, [row.item_id]);
  });

  await security.audit(req, 'handover.complete', 'handover', handover.id, { claimId: row.id, itemId: row.item_id });
  await notifyMany([row.claimant_id, row.item_reporter_id], {
    type: 'handover',
    title: 'Item returned successfully',
    body: `The handover for "${row.item_name}" is complete. Thank you for using Lost & Found.`,
    link: `#claim/${row.id}`,
    data: { claimId: row.id, itemId: row.item_id }
  });

  res.json({ ok: true, message: 'Handover complete. The item is marked as returned.' });
});

/* ---------------- handover photo proof ---------------- */

/**
 * Upload a photo showing the received item.
 * Only the claimant (recipient) can upload, and only after the handover is
 * complete. The image is re-encoded with Sharp and stored privately outside
 * the public folder, linked to the handover and claim.
 */
router.post('/claims/:id/handover/photo-proof', security.requireVerified, proofUpload.single('photo'), handoverLimiter, async (req, res) => {
  const row = await getClaim(req.params.id);
  if (!row) return res.status(404).json({ error: 'Claim not found.' });
  if (!canViewClaim(req.user, row)) return res.status(403).json({ error: 'You cannot view this claim.' });
  if (!row.handover_id) return res.status(404).json({ error: 'No handover yet. The claim must be approved first.' });
  if (!row.handover_completed_at) return res.status(409).json({ error: 'The handover must be completed before uploading photo proof.' });
  if (!canUploadPhotoProof(req.user, row)) return res.status(403).json({ error: 'Only the recipient can upload photo proof.' });
  if (!req.file) return res.status(400).json({ error: 'Choose a photo to upload.' });

  const h = await db.query('SELECT * FROM handovers WHERE id = $1', [row.handover_id]);
  const handover = h.rows[0];
  if (!handover) return res.status(404).json({ error: 'Handover not found.' });

  try {
    const saved = await storage.saveProofImageBuffer({
      buffer: req.file.buffer,
      handoverId: handover.id,
      claimId: row.id,
      uploaderId: req.user.id,
      originalName: req.file.originalname
    });

    await security.audit(req, 'handover.photo-proof.upload', 'handover', handover.id, {
      claimId: row.id,
      proofId: saved.id,
      bytes: req.file.size
    });

    const proof = await storage.getProofRow(saved.id);
    res.status(201).json({
      ok: true,
      photoProof: {
        id: proof.id,
        submittedAt: proof.submitted_at,
        url: `/api/claims/${row.id}/handover/photo-proof/image`
      },
      message: 'Photo proof submitted.'
    });
  } catch (err) {
    return res.status(400).json({ error: err.message || 'Photo proof could not be saved.' });
  }
});

/**
 * Return photo proof metadata. Visible to claim participants and admins only.
 */
router.get('/claims/:id/handover/photo-proof', security.requireAuth, async (req, res) => {
  const row = await getClaim(req.params.id);
  if (!row) return res.status(404).json({ error: 'Claim not found.' });
  if (!canViewClaim(req.user, row)) return res.status(403).json({ error: 'You cannot view this claim.' });
  if (!row.handover_id) return res.status(404).json({ error: 'No handover yet.' });

  const proof = await storage.getProofByHandover(row.handover_id);
  if (!proof) return res.status(404).json({ error: 'No photo proof has been submitted.' });

  res.json({
    photoProof: {
      id: proof.id,
      submittedAt: proof.submitted_at,
      url: `/api/claims/${row.id}/handover/photo-proof/image`,
      width: proof.width,
      height: proof.height
    }
  });
});

/**
 * Serve the photo proof image privately.
 * The file lives outside the public folder and is served only after an
 * authorization check, so private image URLs are never exposed publicly.
 */
router.get('/claims/:id/handover/photo-proof/image', security.requireAuth, async (req, res) => {
  const row = await getClaim(req.params.id);
  if (!row) return res.status(404).end();
  if (!canViewClaim(req.user, row)) return res.status(403).end();
  if (!row.handover_id) return res.status(404).end();

  const proof = await storage.getProofByHandover(row.handover_id);
  if (!proof) return res.status(404).end();

  const fs = require('fs');
  const fullPath = storage.absolutePath(proof.storage_key);
  if (!fullPath || !fs.existsSync(fullPath)) return res.status(404).end();

  res.set('Content-Type', proof.mime || 'image/jpeg');
  res.set('X-Content-Type-Options', 'nosniff');
  res.set('Cache-Control', 'private, no-store');
  res.sendFile(fullPath);
});

/* ---------------- private messages ---------------- */

router.get('/claims/:id/messages', security.requireAuth, async (req, res) => {
  const row = await getClaim(req.params.id);
  if (!row) return res.status(404).json({ error: 'Claim not found.' });
  if (!canViewClaim(req.user, row)) return res.status(403).json({ error: 'You cannot read these messages.' });

  const r = await db.query(
    `SELECT m.*, u.full_name AS sender_name
     FROM messages m JOIN users u ON u.id = m.sender_id
     WHERE m.claim_id = $1 ORDER BY m.created_at ASC`,
    [row.id]
  );
  res.json({ messages: r.rows.map(serializeMessage) });
});

router.post('/claims/:id/messages', security.requireVerified, messageLimiter, async (req, res) => {
  const schema = z.object({ body: z.string().trim().min(1).max(2000) });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: 'Write a message first.' });

  const row = await getClaim(req.params.id);
  if (!row) return res.status(404).json({ error: 'Claim not found.' });
  if (!canViewClaim(req.user, row)) return res.status(403).json({ error: 'You cannot message on this claim.' });

  const inserted = await db.query(
    `INSERT INTO messages (claim_id, sender_id, body) VALUES ($1,$2,$3) RETURNING id, created_at`,
    [row.id, req.user.id, parsed.data.body]
  );

  const result = await db.query(
    `SELECT m.*, u.full_name AS sender_name FROM messages m JOIN users u ON u.id = m.sender_id WHERE m.id = $1`,
    [inserted.rows[0].id]
  );
  const message = serializeMessage(result.rows[0]);

  const recipients = [row.claimant_id, row.item_reporter_id].filter((id) => id && id !== req.user.id);
  for (const id of recipients) realtime.publish(id, 'message', { claimId: row.id, message });

  res.status(201).json({ message });
});

module.exports = { router, getClaim, canViewClaim, canReviewClaim };
