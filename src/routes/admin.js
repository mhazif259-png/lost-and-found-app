'use strict';

const express = require('express');
const { z } = require('zod');
const db = require('../db');
const security = require('../security');
const storage = require('../storage');
const { item: serializeItem, claim: serializeClaim } = require('../serializers');

const router = express.Router();

router.use(security.requireAuth, security.requireRole('administrator'));

function firstIssue(error) {
  const flat = error.flatten?.();
  return flat?.fieldErrors ? Object.values(flat.fieldErrors).flat()[0] : 'Please check the values.';
}

function csvCell(value) {
  const s = value == null ? '' : String(value);
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

function csv(rows, columns) {
  const header = columns.map((c) => csvCell(c.label)).join(',');
  const body = rows.map((row) => columns.map((c) => csvCell(c.value(row))).join(',')).join('\r\n');
  return '\uFEFF' + header + '\r\n' + body + '\r\n';
}

/* ---------------- analytics ---------------- */

router.get('/analytics', async (req, res) => {
  const counts = await db.query(`
    SELECT
      (SELECT count(*)::int FROM items WHERE kind = 'lost' AND deleted_at IS NULL AND is_sample = false) AS lost_reports,
      (SELECT count(*)::int FROM items WHERE kind = 'found' AND deleted_at IS NULL AND is_sample = false) AS found_reports,
      (SELECT count(*)::int FROM items WHERE status = 'returned') AS items_returned,
      (SELECT count(*)::int FROM claims WHERE status = 'submitted') AS pending_claims,
      (SELECT count(*)::int FROM claims WHERE status IN ('approved', 'completed')) AS approved_claims,
      (SELECT count(*)::int FROM claims WHERE status = 'completed') AS successful_handovers,
      (SELECT count(*)::int FROM handovers WHERE completed_at IS NOT NULL) AS handovers_completed,
      (SELECT count(*)::int FROM users WHERE deleted_at IS NULL AND status = 'active') AS users,
      (SELECT count(*)::int FROM users WHERE email_verified_at IS NOT NULL AND deleted_at IS NULL) AS verified_users,
      (SELECT count(*)::int FROM organizations) AS organizations,
      (SELECT count(*)::int FROM notifications) AS notifications,
      (SELECT count(*)::int FROM audit_logs) AS audit_events
  `);

  const daily = await db.query(`
    SELECT d::date AS day,
      (SELECT count(*)::int FROM items WHERE kind = 'lost' AND created_at::date = d::date) AS lost,
      (SELECT count(*)::int FROM items WHERE kind = 'found' AND created_at::date = d::date) AS found,
      (SELECT count(*)::int FROM claims WHERE created_at::date = d::date) AS claims
    FROM generate_series(current_date - interval '13 days', current_date, interval '1 day') d
    ORDER BY day
  `);

  const statuses = await db.query(`
    SELECT status, count(*)::int AS count FROM items WHERE deleted_at IS NULL GROUP BY status ORDER BY status
  `);

  res.json({
    totals: counts.rows[0],
    daily: daily.rows,
    itemStatuses: statuses.rows,
    successfulMatches: counts.rows[0].approved_claims
  });
});

/* ---------------- users ---------------- */

router.get('/users', async (req, res) => {
  const q = String(req.query.q || '').trim().slice(0, 120);
  const limit = Math.min(Number(req.query.limit) || 50, 100);
  const offset = Math.max(Number(req.query.offset) || 0, 0);
  const params = [];
  let where = 'u.deleted_at IS NULL';

  if (q) {
    params.push(`%${q}%`);
    where += ` AND (u.email ILIKE $${params.length} OR u.full_name ILIKE $${params.length})`;
  }
  if (req.query.status && ['active', 'suspended', 'deleted'].includes(req.query.status)) {
    params.push(req.query.status);
    where += ` AND u.status = $${params.length}`;
  }

  params.push(limit, offset);
  const r = await db.query(
    `SELECT u.id, u.email, u.full_name, u.phone, u.city, u.status,
            u.email_verified_at, u.created_at, u.last_login_at, u.org_id, o.name AS org_name,
            COALESCE(json_agg(r.key ORDER BY r.key) FILTER (WHERE r.key IS NOT NULL), '[]') AS roles
     FROM users u
     LEFT JOIN organizations o ON o.id = u.org_id
     LEFT JOIN user_roles ur ON ur.user_id = u.id
     LEFT JOIN roles r ON r.id = ur.role_id
     WHERE ${where}
     GROUP BY u.id, o.name
     ORDER BY u.created_at DESC
     LIMIT $${params.length - 1} OFFSET $${params.length}`,
    params
  );

  const total = await db.query(`SELECT count(*)::int AS n FROM users u WHERE ${where}`, params.slice(0, -2));

  res.json({ users: r.rows, total: total.rows[0].n });
});

router.patch('/users/:id', async (req, res) => {
  const schema = z.object({
    status: z.enum(['active', 'suspended']).optional(),
    orgId: z.string().uuid().nullable().optional(),
    roles: z.array(z.enum(['user', 'finder', 'administrator', 'org_staff'])).max(4).optional()
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: firstIssue(parsed.error) });
  const { status, orgId, roles } = parsed.data;

  const target = await db.query('SELECT id, email FROM users WHERE id = $1 AND deleted_at IS NULL', [req.params.id]);
  if (!target.rowCount) return res.status(404).json({ error: 'User not found.' });
  if (target.rows[0].id === req.user.id && status === 'suspended') {
    return res.status(400).json({ error: 'You cannot suspend your own account.' });
  }
  if (roles && target.rows[0].id === req.user.id && !roles.includes('administrator')) {
    return res.status(400).json({ error: 'You cannot remove your own administrator role.' });
  }
  if (roles?.includes('org_staff') && !orgId) {
    const current = await db.query('SELECT org_id FROM users WHERE id = $1', [target.rows[0].id]);
    if (!orgId && !current.rows[0].org_id) {
      return res.status(400).json({ error: 'Choose an organization before adding the org_staff role.' });
    }
  }

  await db.tx(async (client) => {
    if (status) {
      await client.query('UPDATE users SET status = $2, updated_at = now() WHERE id = $1', [target.rows[0].id, status]);
      if (status === 'suspended') {
        await client.query(`DELETE FROM sessions WHERE sess->>'userId' = $1`, [target.rows[0].id]);
      }
    }
    if (orgId !== undefined) {
      await client.query('UPDATE users SET org_id = $2, updated_at = now() WHERE id = $1', [target.rows[0].id, orgId]);
    }
    if (roles) {
      await client.query('DELETE FROM user_roles WHERE user_id = $1', [target.rows[0].id]);
      for (const role of roles) {
        await client.query(
          `INSERT INTO user_roles (user_id, role_id) SELECT $1, id FROM roles WHERE key = $2`,
          [target.rows[0].id, role]
        );
      }
    }
  });

  await security.audit(req, 'admin.user.update', 'user', target.rows[0].id, { status, orgId, roles });
  res.json({ ok: true });
});

router.post('/users/:id/verify', async (req, res) => {
  const r = await db.query(
    `UPDATE users SET email_verified_at = COALESCE(email_verified_at, now()) WHERE id = $1 AND deleted_at IS NULL RETURNING id`,
    [req.params.id]
  );
  if (!r.rowCount) return res.status(404).json({ error: 'User not found.' });
  await security.audit(req, 'admin.user.verify', 'user', req.params.id);
  res.json({ ok: true });
});

/* ---------------- reports & claims ---------------- */

router.get('/reports', async (req, res) => {
  const limit = Math.min(Number(req.query.limit) || 50, 100);
  const offset = Math.max(Number(req.query.offset) || 0, 0);
  const params = [];
  const where = ['i.deleted_at IS NULL'];
  if (['lost', 'found'].includes(req.query.kind)) {
    params.push(req.query.kind);
    where.push(`i.kind = $${params.length}`);
  }
  if (['active', 'matched', 'claimed', 'returned', 'archived'].includes(req.query.status)) {
    params.push(req.query.status);
    where.push(`i.status = $${params.length}`);
  }
  const q = String(req.query.q || '').trim();
  if (q) {
    params.push(`%${q}%`);
    where.push(`(i.name ILIKE $${params.length} OR i.location_text ILIKE $${params.length})`);
  }
  params.push(limit, offset);

  const r = await db.query(
    `SELECT i.*, u.full_name AS reporter_name, u.email AS reporter_email,
            o.name AS org_name,
            img.id AS image_id, img.width AS image_width, img.height AS image_height
     FROM items i
     LEFT JOIN users u ON u.id = i.reporter_id
     LEFT JOIN organizations o ON o.id = i.org_id
     LEFT JOIN LATERAL (
       SELECT id, width, height FROM item_images WHERE item_id = i.id ORDER BY created_at ASC LIMIT 1
     ) img ON true
     WHERE ${where.join(' AND ')}
     ORDER BY i.created_at DESC
     LIMIT $${params.length - 1} OFFSET $${params.length}`,
    params
  );

  res.json({
    reports: r.rows.map((row) => ({
      ...serializeItem(row),
      reporterEmail: row.reporter_email
    })),
    limit,
    offset
  });
});

router.get('/claims', async (req, res) => {
  const limit = Math.min(Number(req.query.limit) || 50, 100);
  const offset = Math.max(Number(req.query.offset) || 0, 0);
  const params = [];
  let where = '1=1';
  if (['submitted', 'approved', 'rejected', 'cancelled', 'completed'].includes(req.query.status)) {
    params.push(req.query.status);
    where = `c.status = $1`;
  }
  params.push(limit, offset);

  const r = await db.query(
    `SELECT c.*, cu.full_name AS claimant_name, cu.email AS claimant_email,
            i.name AS item_name, i.kind AS item_kind, i.status AS item_status,
            i.reporter_id AS item_reporter_id, i.org_id AS item_org_id,
            img.id AS item_image_id,
            h.id AS handover_id, h.scheduled_at AS handover_scheduled_at,
            h.location AS handover_location, h.completed_at AS handover_completed_at
     FROM claims c
     JOIN users cu ON cu.id = c.claimant_id
     JOIN items i ON i.id = c.item_id
     LEFT JOIN LATERAL (SELECT id FROM item_images WHERE item_id = i.id ORDER BY created_at ASC LIMIT 1) img ON true
     LEFT JOIN handovers h ON h.claim_id = c.id
     WHERE ${where}
     ORDER BY c.created_at DESC
     LIMIT $${params.length - 1} OFFSET $${params.length}`,
    params
  );

  res.json({
    claims: r.rows.map((row) => ({ ...serializeClaim(row), claimantEmail: row.claimant_email })),
    limit,
    offset
  });
});

/* ---------------- audit log ---------------- */

router.get('/audit', async (req, res) => {
  const limit = Math.min(Number(req.query.limit) || 100, 200);
  const r = await db.query(
    `SELECT a.*, u.full_name AS actor_name, u.email AS actor_email
     FROM audit_logs a LEFT JOIN users u ON u.id = a.actor_id
     ORDER BY a.created_at DESC LIMIT $1`,
    [limit]
  );
  res.json({ logs: r.rows });
});

/* ---------------- exports ---------------- */

router.get('/export', async (req, res) => {
  const type = String(req.query.type || 'reports');
  let rows;
  let columns;
  let filename;

  if (type === 'claims') {
    const r = await db.query(
      `SELECT c.id, c.status, c.created_at, c.answer_matched, c.decision_note,
              cu.full_name AS claimant_name, cu.email AS claimant_email,
              i.name AS item_name, i.kind AS item_kind
       FROM claims c JOIN users cu ON cu.id = c.claimant_id JOIN items i ON i.id = c.item_id
       ORDER BY c.created_at DESC`
    );
    rows = r.rows;
    filename = 'claims.csv';
    columns = [
      { label: 'Claim ID', value: (x) => x.id },
      { label: 'Item', value: (x) => x.item_name },
      { label: 'Item kind', value: (x) => x.item_kind },
      { label: 'Claimant', value: (x) => x.claimant_name },
      { label: 'Claimant email', value: (x) => x.claimant_email },
      { label: 'Status', value: (x) => x.status },
      { label: 'Answer matched (not proof)', value: (x) => x.answer_matched },
      { label: 'Decision note', value: (x) => x.decision_note },
      { label: 'Created', value: (x) => x.created_at?.toISOString?.() || x.created_at }
    ];
  } else if (type === 'users') {
    const r = await db.query(
      `SELECT u.id, u.email, u.full_name, u.phone, u.city, u.status, u.email_verified_at,
              u.created_at, o.name AS org_name,
              COALESCE(json_agg(r.key ORDER BY r.key) FILTER (WHERE r.key IS NOT NULL), '[]') AS roles
       FROM users u LEFT JOIN organizations o ON o.id = u.org_id
       LEFT JOIN user_roles ur ON ur.user_id = u.id LEFT JOIN roles r ON r.id = ur.role_id
       WHERE u.deleted_at IS NULL GROUP BY u.id, o.name ORDER BY u.created_at DESC`
    );
    rows = r.rows;
    filename = 'users.csv';
    columns = [
      { label: 'User ID', value: (x) => x.id },
      { label: 'Name', value: (x) => x.full_name },
      { label: 'Email', value: (x) => x.email },
      { label: 'Phone', value: (x) => x.phone },
      { label: 'City', value: (x) => x.city },
      { label: 'Roles', value: (x) => x.roles.join('; ') },
      { label: 'Organization', value: (x) => x.org_name },
      { label: 'Status', value: (x) => x.status },
      { label: 'Email verified', value: (x) => Boolean(x.email_verified_at) },
      { label: 'Created', value: (x) => x.created_at?.toISOString?.() || x.created_at }
    ];
  } else {
    const r = await db.query(
      `SELECT i.id, i.kind, i.name, i.category, i.color, i.brand, i.location_text,
              i.status, i.occurred_at, i.created_at, u.email AS reporter_email, o.name AS org_name
       FROM items i LEFT JOIN users u ON u.id = i.reporter_id
       LEFT JOIN organizations o ON o.id = i.org_id
       WHERE i.deleted_at IS NULL ORDER BY i.created_at DESC`
    );
    rows = r.rows;
    filename = 'reports.csv';
    columns = [
      { label: 'Report ID', value: (x) => x.id },
      { label: 'Kind', value: (x) => x.kind },
      { label: 'Name', value: (x) => x.name },
      { label: 'Category', value: (x) => x.category },
      { label: 'Colour', value: (x) => x.color },
      { label: 'Brand', value: (x) => x.brand },
      { label: 'Location', value: (x) => x.location_text },
      { label: 'Status', value: (x) => x.status },
      { label: 'Occurred', value: (x) => x.occurred_at?.toISOString?.() || x.occurred_at },
      { label: 'Created', value: (x) => x.created_at?.toISOString?.() || x.created_at },
      { label: 'Reporter email', value: (x) => x.reporter_email },
      { label: 'Organization', value: (x) => x.org_name }
    ];
  }

  await security.audit(req, 'admin.export', null, null, { type });
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
  res.send(csv(rows, columns));
});

/* ---------------- organizations ---------------- */

router.get('/organizations', async (req, res) => {
  const r = await db.query(
    `SELECT o.*, (SELECT count(*)::int FROM users u WHERE u.org_id = o.id) AS member_count,
            (SELECT count(*)::int FROM items i WHERE i.org_id = o.id AND i.deleted_at IS NULL) AS report_count
     FROM organizations o ORDER BY o.name`
  );
  res.json({ organizations: r.rows });
});

router.post('/organizations', async (req, res) => {
  const schema = z.object({
    name: z.string().trim().min(2).max(120),
    kind: z.enum(['college', 'company', 'campus', 'public', 'other']).default('other'),
    city: z.string().trim().max(80).optional().default(''),
    domain: z.string().trim().max(120).optional().default('')
  });
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: firstIssue(parsed.error) });
  try {
    const r = await db.query(
      `INSERT INTO organizations (name, kind, city, domain) VALUES ($1,$2,$3,$4) RETURNING *`,
      [parsed.data.name, parsed.data.kind, parsed.data.city || null, parsed.data.domain || null]
    );
    await security.audit(req, 'admin.org.create', 'organization', r.rows[0].id);
    res.status(201).json({ organization: r.rows[0] });
  } catch (err) {
    if (err.code === '23505') return res.status(409).json({ error: 'An organization with that name already exists.' });
    throw err;
  }
});

router.delete('/organizations/:id', async (req, res) => {
  const r = await db.query('DELETE FROM organizations WHERE id = $1 RETURNING id', [req.params.id]);
  if (!r.rowCount) return res.status(404).json({ error: 'Organization not found.' });
  await security.audit(req, 'admin.org.delete', 'organization', req.params.id);
  res.json({ ok: true });
});

/* ---------------- retention ---------------- */

router.post('/retention/cleanup', async (req, res) => {
  const execute = req.query.execute === 'true';
  const days = Math.min(Math.max(Number(req.query.days) || 365, 30), 3650);
  const cutoff = new Date(Date.now() - days * 86400000);

  const expired = await db.query(
    `SELECT count(*)::int AS n FROM items
     WHERE deleted_at IS NOT NULL AND deleted_at < $1`,
    [cutoff]
  );
  const oldNotifications = await db.query(
    `SELECT count(*)::int AS n FROM notifications WHERE created_at < $1`,
    [cutoff]
  );
  const oldAudit = await db.query(
    `SELECT count(*)::int AS n FROM audit_logs WHERE created_at < $1`,
    [new Date(Date.now() - 730 * 86400000)]
  );

  if (execute) {
    const rows = await db.query(
      `SELECT id FROM items WHERE deleted_at IS NOT NULL AND deleted_at < $1`,
      [cutoff]
    );
    for (const row of rows.rows) {
      await storage.deleteImagesForItem(row.id);
      await db.query('DELETE FROM items WHERE id = $1', [row.id]);
    }
    await db.query('DELETE FROM notifications WHERE created_at < $1', [cutoff]);
    await db.query('DELETE FROM audit_logs WHERE created_at < $1', [new Date(Date.now() - 730 * 86400000)]);
    await security.audit(req, 'admin.retention.execute', null, null, { days, items: rows.rowCount });
  }

  res.json({
    execute,
    days,
    wouldDelete: {
      archivedReports: expired.rows[0].n,
      notifications: oldNotifications.rows[0].n,
      auditEventsOlderThan730Days: oldAudit.rows[0].n
    },
    message: execute ? 'Cleanup complete.' : 'Dry run only. Add ?execute=true to delete.'
  });
});

module.exports = router;
