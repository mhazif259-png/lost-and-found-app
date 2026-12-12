'use strict';

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('child_process');
const path = require('path');
const sharp = require('sharp');
require('dotenv').config({ quiet: true });

const PORT = 3102;
const BASE = `http://127.0.0.1:${PORT}`;
const stamp = Date.now();
const finderEmail = `t${stamp}-proof-finder@example.test`;
const claimantEmail = `t${stamp}-proof-claimant@example.test`;
const strangerEmail = `t${stamp}-proof-stranger@example.test`;
const adminEmail = `t${stamp}-proof-admin@example.test`;
const PASSWORD = 'Test-Password-123!';

function emailFor(base, suffix) {
  return base.replace('@', `${suffix}@`);
}

let child;
const created = { items: [], users: [] };

function client() {
  let cookie = '';
  let csrf = '';

  async function request(method, url, body, options = {}) {
    const headers = { ...(options.headers || {}) };
    if (cookie) headers.Cookie = cookie;
    if (csrf && !['GET', 'HEAD'].includes(method)) headers['X-CSRF-Token'] = csrf;
    const isForm = body instanceof FormData;
    if (body !== undefined && !isForm) headers['Content-Type'] = 'application/json';

    const res = await fetch(BASE + url, {
      method,
      headers,
      body: body === undefined ? undefined : (isForm ? body : JSON.stringify(body)),
      redirect: 'manual'
    });

    const setCookies = res.headers.getSetCookie ? res.headers.getSetCookie() : [];
    for (const line of setCookies) {
      const pair = line.split(';')[0];
      if (pair.startsWith('lf.sid=')) cookie = pair;
    }

    const text = await res.text();
    let data = {};
    try { data = text ? JSON.parse(text) : {}; } catch { data = { raw: text }; }
    if (data.csrfToken) csrf = data.csrfToken;
    return { status: res.status, data, headers: res.headers };
  }

  return {
    get: (url, options) => request('GET', url, undefined, options),
    post: (url, body, options) => request('POST', url, body, options),
    patch: (url, body, options) => request('PATCH', url, body, options),
    get csrf() { return csrf; },
    set csrf(v) { csrf = v; },
    get cookie() { return cookie; }
  };
}

async function waitForServer() {
  for (let i = 0; i < 60; i++) {
    try {
      const r = await fetch(BASE + '/api/health');
      if (r.ok) return;
    } catch { /* not ready */ }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error('Server did not start');
}

async function registerAndVerify(c, email, fullName) {
  await c.get('/api/auth/me');
  const reg = await c.post('/api/auth/register', {
    email, password: PASSWORD, fullName, city: 'Bengaluru'
  });
  assert.equal(reg.status, 201, JSON.stringify(reg.data));
  assert.ok(reg.data.devCode, 'development OTP should be returned');
  const verify = await c.post('/api/auth/verify', { email, code: reg.data.devCode });
  assert.equal(verify.status, 200, JSON.stringify(verify.data));
  return verify.data.user;
}

async function login(c, email) {
  const r = await c.post('/api/auth/login', { email, password: PASSWORD });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  return r.data.user;
}

async function jpegBuffer() {
  return sharp({
    create: { width: 32, height: 32, channels: 3, background: '#335577' }
  }).jpeg().toBuffer();
}

before(async () => {
  child = spawn(process.execPath, ['server.js'], {
    cwd: path.join(__dirname, '..'),
    env: {
      ...process.env,
      PORT: String(PORT),
      NODE_ENV: 'test',
      ALLOW_DEV_OTP: 'true',
      ADMIN_EMAILS: `${finderEmail},${adminEmail}`,
      SESSION_DAYS: '1'
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  child.stdout.on('data', (d) => process.stdout.write('[server] ' + d));
  child.stderr.on('data', (d) => process.stderr.write('[server] ' + d));
  await waitForServer();
});

after(async () => {
  const { Client } = require('pg');
  const db = new Client({ connectionString: process.env.DATABASE_URL });
  await db.connect();
  for (const item of created.items) await db.query('DELETE FROM items WHERE id = $1', [item]);
  for (const user of created.users) await db.query('DELETE FROM users WHERE id = $1', [user]);
  await db.end();
  if (child) child.kill();
});

test('photo proof: full recipient upload flow after completed handover', async () => {
  const finder = client();
  await registerAndVerify(finder, finderEmail, 'Finder Proof');
  created.users.push((await finder.get('/api/auth/me')).data.user.id);
  await login(finder, finderEmail);

  const claimant = client();
  await registerAndVerify(claimant, claimantEmail, 'Claimant Proof');
  created.users.push((await claimant.get('/api/auth/me')).data.user.id);
  await login(claimant, claimantEmail);

  const jpeg = await jpegBuffer();
  const dataUrl = 'data:image/jpeg;base64,' + jpeg.toString('base64');

  // Finder reports a found item.
  const createdRes = await finder.post('/api/items', {
    kind: 'found',
    name: `Proof wallet ${stamp}`,
    category: 'Wallet',
    brand: 'TestBrand',
    color: 'black',
    description: 'A black wallet used for photo proof testing.',
    location: 'Test Library',
    occurredAt: new Date().toISOString(),
    storageLocation: 'Desk',
    verificationQuestion: 'What colour is the stitch?',
    verificationAnswer: 'red',
    photo: dataUrl
  });
  assert.equal(createdRes.status, 201, JSON.stringify(createdRes.data));
  const item = createdRes.data.item;
  created.items.push(item.id);

  // Claimant submits a claim.
  const claimRes = await claimant.post(`/api/items/${item.id}/claims`, {
    answer: 'red',
    evidence: 'It is my wallet.'
  });
  assert.equal(claimRes.status, 201, JSON.stringify(claimRes.data));
  const claimId = claimRes.data.claim.id;

  // Finder approves the claim.
  const review = await finder.patch(`/api/claims/${claimId}/review`, { decision: 'approve' });
  assert.equal(review.status, 200, JSON.stringify(review.data));
  const code = review.data.handoverCode;

  // Finder completes the handover.
  const complete = await finder.post(`/api/claims/${claimId}/handover/complete`, { code });
  assert.equal(complete.status, 200, JSON.stringify(complete.data));

  // Claim detail now shows completed handover but no proof yet.
  let detail = await claimant.get(`/api/claims/${claimId}`);
  assert.equal(detail.status, 200);
  assert.equal(detail.data.photoProof, null);
  assert.equal(detail.data.claim.status, 'completed');

  // Claimant uploads a photo proof.
  const form = new FormData();
  form.append('photo', new Blob([jpeg], { type: 'image/jpeg' }), 'proof.jpg');
  const upload = await claimant.post(`/api/claims/${claimId}/handover/photo-proof`, form, {
    headers: { 'X-CSRF-Token': claimant.csrf }
  });
  assert.equal(upload.status, 201, JSON.stringify(upload.data));
  assert.ok(upload.data.photoProof);
  assert.ok(upload.data.photoProof.url);
  assert.ok(upload.data.photoProof.submittedAt);

  // Claim detail now shows the photo proof.
  detail = await claimant.get(`/api/claims/${claimId}`);
  assert.equal(detail.status, 200);
  assert.ok(detail.data.photoProof);
  assert.equal(detail.data.photoProof.url, `/api/claims/${claimId}/handover/photo-proof/image`);

  // The proof metadata endpoint works.
  const meta = await claimant.get(`/api/claims/${claimId}/handover/photo-proof`);
  assert.equal(meta.status, 200);
  assert.ok(meta.data.photoProof);

  // The proof image is served privately to the claimant.
  const image = await fetch(BASE + detail.data.photoProof.url, { headers: { Cookie: claimant.cookie } });
  assert.equal(image.status, 200);
  assert.match(image.headers.get('content-type'), /image\/jpeg/);
  assert.match(image.headers.get('cache-control'), /private/);

  // The finder (handover participant) can view the proof image too.
  const finderImage = await fetch(BASE + detail.data.photoProof.url, { headers: { Cookie: finder.cookie } });
  assert.equal(finderImage.status, 200);
});

test('photo proof: only the recipient (claimant) can upload', async () => {
  const finder = client();
  await registerAndVerify(finder, emailFor(finderEmail, '2'), 'Finder Proof 2');
  await login(finder, emailFor(finderEmail, '2'));
  const claimant = client();
  await registerAndVerify(claimant, emailFor(claimantEmail, '2'), 'Claimant Proof 2');
  await login(claimant, emailFor(claimantEmail, '2'));

  const jpeg = await jpegBuffer();
  const dataUrl = 'data:image/jpeg;base64,' + jpeg.toString('base64');

  const createdRes = await finder.post('/api/items', {
    kind: 'found',
    name: `Proof item 2 ${stamp}`,
    category: 'Bag',
    brand: 'B',
    color: 'blue',
    description: 'Proof item 2 description.',
    location: 'Place 2',
    occurredAt: new Date().toISOString(),
    storageLocation: 'Desk 2',
    verificationQuestion: 'Q?',
    verificationAnswer: 'A',
    photo: dataUrl
  });
  assert.equal(createdRes.status, 201);
  const item = createdRes.data.item;
  created.items.push(item.id);

  const claimRes = await claimant.post(`/api/items/${item.id}/claims`, { answer: 'A' });
  assert.equal(claimRes.status, 201);
  const claimId = claimRes.data.claim.id;

  const review = await finder.patch(`/api/claims/${claimId}/review`, { decision: 'approve' });
  const code = review.data.handoverCode;
  await finder.post(`/api/claims/${claimId}/handover/complete`, { code });

  // The finder (not the recipient) tries to upload photo proof -> forbidden.
  const form = new FormData();
  form.append('photo', new Blob([jpeg], { type: 'image/jpeg' }), 'proof.jpg');
  const upload = await finder.post(`/api/claims/${claimId}/handover/photo-proof`, form, {
    headers: { 'X-CSRF-Token': finder.csrf }
  });
  assert.equal(upload.status, 403, JSON.stringify(upload.data));
});

test('photo proof: cannot upload before handover is complete', async () => {
  const finder = client();
  await registerAndVerify(finder, emailFor(finderEmail, '3'), 'Finder Proof 3');
  await login(finder, emailFor(finderEmail, '3'));
  const claimant = client();
  await registerAndVerify(claimant, emailFor(claimantEmail, '3'), 'Claimant Proof 3');
  await login(claimant, emailFor(claimantEmail, '3'));

  const jpeg = await jpegBuffer();
  const dataUrl = 'data:image/jpeg;base64,' + jpeg.toString('base64');

  const createdRes = await finder.post('/api/items', {
    kind: 'found',
    name: `Proof item 3 ${stamp}`,
    category: 'Bag',
    brand: 'B',
    color: 'blue',
    description: 'Proof item 3 description.',
    location: 'Place 3',
    occurredAt: new Date().toISOString(),
    storageLocation: 'Desk 3',
    verificationQuestion: 'Q?',
    verificationAnswer: 'A',
    photo: dataUrl
  });
  assert.equal(createdRes.status, 201);
  const item = createdRes.data.item;
  created.items.push(item.id);

  const claimRes = await claimant.post(`/api/items/${item.id}/claims`, { answer: 'A' });
  assert.equal(claimRes.status, 201);
  const claimId = claimRes.data.claim.id;

  await finder.patch(`/api/claims/${claimId}/review`, { decision: 'approve' });

  // Handover not yet completed -> upload rejected.
  const form = new FormData();
  form.append('photo', new Blob([jpeg], { type: 'image/jpeg' }), 'proof.jpg');
  const upload = await claimant.post(`/api/claims/${claimId}/handover/photo-proof`, form, {
    headers: { 'X-CSRF-Token': claimant.csrf }
  });
  assert.equal(upload.status, 409, JSON.stringify(upload.data));
});

test('photo proof: rejects invalid file types', async () => {
  const finder = client();
  await registerAndVerify(finder, emailFor(finderEmail, '4'), 'Finder Proof 4');
  await login(finder, emailFor(finderEmail, '4'));
  const claimant = client();
  await registerAndVerify(claimant, emailFor(claimantEmail, '4'), 'Claimant Proof 4');
  await login(claimant, emailFor(claimantEmail, '4'));

  const jpeg = await jpegBuffer();
  const dataUrl = 'data:image/jpeg;base64,' + jpeg.toString('base64');

  const createdRes = await finder.post('/api/items', {
    kind: 'found',
    name: `Proof item 4 ${stamp}`,
    category: 'Bag',
    brand: 'B',
    color: 'blue',
    description: 'Proof item 4 description.',
    location: 'Place 4',
    occurredAt: new Date().toISOString(),
    storageLocation: 'Desk 4',
    verificationQuestion: 'Q?',
    verificationAnswer: 'A',
    photo: dataUrl
  });
  assert.equal(createdRes.status, 201);
  const item = createdRes.data.item;
  created.items.push(item.id);

  const claimRes = await claimant.post(`/api/items/${item.id}/claims`, { answer: 'A' });
  assert.equal(claimRes.status, 201);
  const claimId = claimRes.data.claim.id;

  const review = await finder.patch(`/api/claims/${claimId}/review`, { decision: 'approve' });
  assert.equal(review.status, 200, JSON.stringify(review.data));
  const code = review.data.handoverCode;
  const complete = await finder.post(`/api/claims/${claimId}/handover/complete`, { code });
  assert.equal(complete.status, 200, JSON.stringify(complete.data));

  // Upload a text file disguised as photo.
  const form = new FormData();
  form.append('photo', new Blob(['not an image'], { type: 'text/plain' }), 'proof.txt');
  const upload = await claimant.post(`/api/claims/${claimId}/handover/photo-proof`, form, {
    headers: { 'X-CSRF-Token': claimant.csrf }
  });
  assert.equal(upload.status, 400, JSON.stringify(upload.data));
});

test('photo proof: stranger cannot view the proof image', async () => {
  const finder = client();
  await registerAndVerify(finder, emailFor(finderEmail, '5'), 'Finder Proof 5');
  await login(finder, emailFor(finderEmail, '5'));
  const claimant = client();
  await registerAndVerify(claimant, emailFor(claimantEmail, '5'), 'Claimant Proof 5');
  await login(claimant, emailFor(claimantEmail, '5'));

  const jpeg = await jpegBuffer();
  const dataUrl = 'data:image/jpeg;base64,' + jpeg.toString('base64');

  const createdRes = await finder.post('/api/items', {
    kind: 'found',
    name: `Proof item 5 ${stamp}`,
    category: 'Bag',
    brand: 'B',
    color: 'blue',
    description: 'Proof item 5 description.',
    location: 'Place 5',
    occurredAt: new Date().toISOString(),
    storageLocation: 'Desk 5',
    verificationQuestion: 'Q?',
    verificationAnswer: 'A',
    photo: dataUrl
  });
  assert.equal(createdRes.status, 201);
  const item = createdRes.data.item;
  created.items.push(item.id);

  const claimRes = await claimant.post(`/api/items/${item.id}/claims`, { answer: 'A' });
  assert.equal(claimRes.status, 201);
  const claimId = claimRes.data.claim.id;

  const review = await finder.patch(`/api/claims/${claimId}/review`, { decision: 'approve' });
  assert.equal(review.status, 200, JSON.stringify(review.data));
  const code = review.data.handoverCode;
  const complete = await finder.post(`/api/claims/${claimId}/handover/complete`, { code });
  assert.equal(complete.status, 200, JSON.stringify(complete.data));

  const form = new FormData();
  form.append('photo', new Blob([jpeg], { type: 'image/jpeg' }), 'proof.jpg');
  const upload = await claimant.post(`/api/claims/${claimId}/handover/photo-proof`, form, {
    headers: { 'X-CSRF-Token': claimant.csrf }
  });
  assert.equal(upload.status, 201, JSON.stringify(upload.data));

  const detail = await claimant.get(`/api/claims/${claimId}`);
  assert.equal(detail.status, 200);
  assert.ok(detail.data.photoProof, 'photo proof should be present');
  const proofUrl = detail.data.photoProof.url;

  // A stranger (not a participant, not admin) cannot view the proof image.
  const stranger = client();
  await registerAndVerify(stranger, strangerEmail, 'Stranger');
  await login(stranger, strangerEmail);
  const strangerImage = await fetch(BASE + proofUrl, { headers: { Cookie: stranger.cookie } });
  assert.equal(strangerImage.status, 403);

  // Stranger cannot fetch the proof metadata either.
  const strangerMeta = await stranger.get(`/api/claims/${claimId}/handover/photo-proof`);
  assert.equal(strangerMeta.status, 403);
});

test('photo proof: admin can view the proof image', async () => {
  const adminEmail = `t${stamp}-proof-admin@example.test`;
  const admin = client();
  await registerAndVerify(admin, adminEmail, 'Admin Proof');
  await login(admin, adminEmail);
  assert.ok((await admin.get('/api/auth/me')).data.user.roles.includes('administrator'));

  const finder = client();
  await registerAndVerify(finder, emailFor(finderEmail, '6'), 'Finder Proof 6');
  await login(finder, emailFor(finderEmail, '6'));
  const claimant = client();
  await registerAndVerify(claimant, emailFor(claimantEmail, '6'), 'Claimant Proof 6');
  await login(claimant, emailFor(claimantEmail, '6'));

  const jpeg = await jpegBuffer();
  const dataUrl = 'data:image/jpeg;base64,' + jpeg.toString('base64');

  const createdRes = await finder.post('/api/items', {
    kind: 'found',
    name: `Proof item 6 ${stamp}`,
    category: 'Bag',
    brand: 'B',
    color: 'blue',
    description: 'Proof item 6 description.',
    location: 'Place 6',
    occurredAt: new Date().toISOString(),
    storageLocation: 'Desk 6',
    verificationQuestion: 'Q?',
    verificationAnswer: 'A',
    photo: dataUrl
  });
  assert.equal(createdRes.status, 201);
  const item = createdRes.data.item;
  created.items.push(item.id);

  const claimRes = await claimant.post(`/api/items/${item.id}/claims`, { answer: 'A' });
  assert.equal(claimRes.status, 201);
  const claimId = claimRes.data.claim.id;

  const review = await finder.patch(`/api/claims/${claimId}/review`, { decision: 'approve' });
  assert.equal(review.status, 200, JSON.stringify(review.data));
  const code = review.data.handoverCode;
  const complete = await finder.post(`/api/claims/${claimId}/handover/complete`, { code });
  assert.equal(complete.status, 200, JSON.stringify(complete.data));

  const form = new FormData();
  form.append('photo', new Blob([jpeg], { type: 'image/jpeg' }), 'proof.jpg');
  const upload = await claimant.post(`/api/claims/${claimId}/handover/photo-proof`, form, {
    headers: { 'X-CSRF-Token': claimant.csrf }
  });
  assert.equal(upload.status, 201, JSON.stringify(upload.data));

  const detail = await claimant.get(`/api/claims/${claimId}`);
  assert.equal(detail.status, 200);
  assert.ok(detail.data.photoProof, 'photo proof should be present');
  const proofUrl = detail.data.photoProof.url;

  const adminImage = await fetch(BASE + proofUrl, { headers: { Cookie: admin.cookie } });
  assert.equal(adminImage.status, 200);
});
