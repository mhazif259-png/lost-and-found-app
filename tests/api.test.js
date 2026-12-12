<<<<<<< HEAD
'use strict';

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('child_process');
const path = require('path');
const sharp = require('sharp');
const { Client } = require('pg');
require('dotenv').config({ quiet: true });

const PORT = 3101;
const BASE = `http://127.0.0.1:${PORT}`;
const stamp = Date.now();
const adminEmail = `t${stamp}-admin@example.test`;
const finderEmail = `t${stamp}-finder@example.test`;
const claimantEmail = `t${stamp}-claimant@example.test`;
const PASSWORD = 'Test-Password-123!';

let child;
const created = { items: [], users: [] };

function client() {
  let cookie = '';
  let csrf = '';

  async function request(method, url, body, options = {}) {
    const headers = { ...(options.headers || {}) };
    if (cookie) headers.Cookie = cookie;
    if (csrf && !['GET', 'HEAD'].includes(method)) headers['X-CSRF-Token'] = csrf;
    if (body !== undefined) headers['Content-Type'] = 'application/json';

    const res = await fetch(BASE + url, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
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
    del: (url, body, options) => request('DELETE', url, body, options),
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

async function login(c, email) {
  const me = await c.get('/api/auth/me');
  assert.equal(me.status, 200);
  const r = await c.post('/api/auth/login', { email, password: PASSWORD });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  return r.data.user;
}

async function registerAndVerify(c, email, fullName) {
  const me = await c.get('/api/auth/me');
  assert.equal(me.status, 200);
  assert.ok(me.data.csrfToken);

  const reg = await c.post('/api/auth/register', {
    email, password: PASSWORD, fullName, city: 'Bengaluru'
  });
  assert.equal(reg.status, 201, JSON.stringify(reg.data));
  assert.ok(reg.data.devCode, 'development OTP should be returned when SMTP is absent');

  const verify = await c.post('/api/auth/verify', { email, code: reg.data.devCode });
  assert.equal(verify.status, 200, JSON.stringify(verify.data));
  assert.ok(verify.data.csrfToken);
  return verify.data.user;
}

before(async () => {
  child = spawn(process.execPath, ['server.js'], {
    cwd: path.join(__dirname, '..'),
    env: {
      ...process.env,
      PORT: String(PORT),
      NODE_ENV: 'test',
      ALLOW_DEV_OTP: 'true',
      ADMIN_EMAILS: adminEmail,
      SESSION_DAYS: '1'
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  child.stdout.on('data', (d) => process.stdout.write('[server] ' + d));
  child.stderr.on('data', (d) => process.stderr.write('[server] ' + d));
  await waitForServer();
});

after(async () => {
  const db = new Client({ connectionString: process.env.DATABASE_URL });
  await db.connect();
  for (const item of created.items) await db.query('DELETE FROM items WHERE id = $1', [item]);
  for (const user of created.users) await db.query('DELETE FROM users WHERE id = $1', [user]);
  await db.end();
  if (child) child.kill();
});

test('guest cannot make a state change without CSRF', async () => {
  const c = client();
  const r = await c.post('/api/auth/register', {
    email: `x${stamp}@example.test`, password: PASSWORD, fullName: 'No Token'
  });
  assert.equal(r.status, 403, JSON.stringify(r.data));
});

test('registration, OTP verification and login work', async () => {
  const finder = client();
  const user = await registerAndVerify(finder, finderEmail, 'Finder Test');
  created.users.push(user.id);
  assert.ok(user.roles.includes('finder'));
  assert.ok(user.emailVerified);

  const logout = await finder.post('/api/auth/logout');
  assert.equal(logout.status, 200);

  const user2 = await login(finder, finderEmail);
  assert.equal(user2.email, finderEmail);
});

test('found item, photo, search and private answer protection', async () => {
  const finder = client();
  await login(finder, finderEmail);

  const jpeg = await sharp({
    create: { width: 24, height: 24, channels: 3, background: '#335577' }
  }).jpeg().toBuffer();
  const dataUrl = 'data:image/jpeg;base64,' + jpeg.toString('base64');

  const createdRes = await finder.post('/api/items', {
    kind: 'found',
    name: `Test wallet ${stamp}`,
    category: 'Wallet',
    brand: 'TestBrand',
    color: 'black',
    description: 'Black wallet with a red stitch found near the test library.',
    location: 'Test Library, Bengaluru',
    occurredAt: new Date().toISOString(),
    storageLocation: 'Security desk',
    verificationQuestion: 'What colour is the stitch?',
    verificationAnswer: 'red',
    photo: dataUrl
  });
  assert.equal(createdRes.status, 201, JSON.stringify(createdRes.data));
  const item = createdRes.data.item;
  created.items.push(item.id);
  assert.ok(item.image && item.image.url);
  assert.equal(item.hasVerificationAnswer, true);

  const search = await finder.get(`/api/items?kind=found&q=${encodeURIComponent('Test wallet ' + stamp)}`);
  assert.equal(search.status, 200);
  assert.ok(search.data.items.some((x) => x.id === item.id));

  const image = await fetch(BASE + item.image.url);
  assert.equal(image.status, 200);
  assert.match(image.headers.get('content-type'), /image\/jpeg/);

  const claimant = client();
  const claimUser = await registerAndVerify(claimant, claimantEmail, 'Claimant Test');
  created.users.push(claimUser.id);

  const detail = await claimant.get(`/api/items/${item.id}`);
  assert.equal(detail.status, 200);
  assert.equal(detail.data.item.verificationQuestion, 'What colour is the stitch?');
  assert.equal(detail.data.item.verificationAnswer, undefined);
  assert.equal(detail.data.item.verificationAnswerHash, undefined);
});

test('lost reports stay private to their owner', async () => {
  const finder = client();
  await login(finder, finderEmail);

  const lostRes = await finder.post('/api/items', {
    kind: 'lost',
    name: `Test lost keys ${stamp}`,
    category: 'Keys',
    description: 'A small bunch of keys with a blue tag lost near the test library.',
    location: 'Test Library',
    occurredAt: new Date().toISOString()
  });
  assert.equal(lostRes.status, 201, JSON.stringify(lostRes.data));
  created.items.push(lostRes.data.item.id);

  const other = client();
  await login(other, claimantEmail);
  const forbidden = await other.get(`/api/items/${lostRes.data.item.id}`);
  assert.equal(forbidden.status, 403);
});

test('claim review is human, handover code completes only once', async () => {
  const finder = client();
  await login(finder, finderEmail);
  const claimant = client();
  await login(claimant, claimantEmail);

  const list = await finder.get(`/api/items?kind=found&q=${encodeURIComponent('Test wallet ' + stamp)}`);
  const item = list.data.items[0];
  assert.ok(item);

  const claimRes = await claimant.post(`/api/items/${item.id}/claims`, {
    answer: 'red',
    evidence: 'It has a red stitch and my initials inside.'
  });
  assert.equal(claimRes.status, 201, JSON.stringify(claimRes.data));
  assert.equal(claimRes.data.answerMatched, true);
  assert.equal(claimRes.data.claim.status, 'submitted');

  const claimId = claimRes.data.claim.id;
  const reward = await finder.patch(`/api/claims/${claimId}/review`, { decision: 'approve' });
  assert.equal(reward.status, 200, JSON.stringify(reward.data));
  assert.ok(reward.data.handoverCode);
  const code = reward.data.handoverCode;

  const handover = await claimant.get(`/api/claims/${claimId}/handover`);
  assert.equal(handover.status, 200);
  assert.equal(handover.data.handover.code, code);

  const qr = await fetch(BASE + `/api/claims/${claimId}/handover/qr`, {
    headers: { Cookie: claimant.cookie }
  });
  assert.equal(qr.status, 200);
  assert.match(qr.headers.get('content-type'), /image\/png/);
  assert.equal(qr.headers.get('cache-control'), 'no-store');

  const guestQr = await fetch(BASE + `/api/claims/${claimId}/handover/qr`);
  assert.equal(guestQr.status, 401);

  const wrong = await finder.post(`/api/claims/${claimId}/handover/complete`, { code: 'ZZZZ-ZZZZ' });
  assert.equal(wrong.status, 400);

  const complete = await finder.post(`/api/claims/${claimId}/handover/complete`, { code });
  assert.equal(complete.status, 200, JSON.stringify(complete.data));

  const detail = await finder.get(`/api/items/${item.id}`);
  assert.equal(detail.data.item.status, 'returned');

  const again = await finder.post(`/api/claims/${claimId}/handover/complete`, { code });
  assert.equal(again.status, 409);

  const notes = await claimant.get('/api/notifications');
  assert.equal(notes.status, 200);
  assert.ok(notes.data.notifications.some((n) => /returned|approved|handover/i.test(n.title + ' ' + (n.body || ''))));
});

test('messages work only for claim participants', async () => {
  const finder = client();
  await login(finder, finderEmail);
  const claimant = client();
  await login(claimant, claimantEmail);

  const claims = await claimant.get('/api/claims/mine');
  assert.equal(claims.status, 200);
  const claimId = claims.data.claims[0].id;

  const sent = await claimant.post(`/api/claims/${claimId}/messages`, { body: 'Hello, when can we meet?' });
  assert.equal(sent.status, 201, JSON.stringify(sent.data));

  const read = await finder.get(`/api/claims/${claimId}/messages`);
  assert.equal(read.status, 200);
  assert.ok(read.data.messages.some((m) => m.body === 'Hello, when can we meet?'));
});

test('profile updates and notification preferences are saved', async () => {
  const claimant = client();
  await login(claimant, claimantEmail);

  const updated = await claimant.patch('/api/auth/me', {
    fullName: 'Claimant Test Updated',
    phone: '9000000000',
    city: 'Mysuru',
    notificationPrefs: { matches: true, claims: true, status: true, handovers: true, email: false }
  });
  assert.equal(updated.status, 200, JSON.stringify(updated.data));
  assert.equal(updated.data.user.fullName, 'Claimant Test Updated');
  assert.equal(updated.data.user.city, 'Mysuru');
  assert.equal(updated.data.user.notificationPrefs.email, false);
});

test('notification preferences suppress claim alerts', async () => {
  const finder = client();
  await login(finder, finderEmail);
  const claimant = client();
  await login(claimant, claimantEmail);

  const off = await finder.patch('/api/auth/me', { notificationPrefs: { claims: false } });
  assert.equal(off.status, 200, JSON.stringify(off.data));

  const createdRes = await finder.post('/api/items', {
    kind: 'found',
    name: `Preference test item ${stamp}`,
    category: 'Bag',
    description: 'A blue bag used to test notification preferences.',
    location: 'Test Hall',
    occurredAt: new Date().toISOString(),
    storageLocation: 'Test desk',
    verificationQuestion: 'What colour is the bag?',
    verificationAnswer: 'blue'
  });
  assert.equal(createdRes.status, 201, JSON.stringify(createdRes.data));
  const itemId = createdRes.data.item.id;
  created.items.push(itemId);

  const claimRes = await claimant.post(`/api/items/${itemId}/claims`, {
    answer: 'blue',
    evidence: 'Blue bag with a broken zip.'
  });
  assert.equal(claimRes.status, 201, JSON.stringify(claimRes.data));

  const finderNotes = await finder.get('/api/notifications?limit=100');
  assert.equal(finderNotes.status, 200);
  assert.equal(
    finderNotes.data.notifications.some((n) => n.type === 'claim' && n.data?.itemId === itemId),
    false,
    'finder should not receive a claim notification while the preference is off'
  );

  const claimantNotes = await claimant.get('/api/notifications?limit=100');
  assert.ok(claimantNotes.data.notifications.some((n) => n.type === 'claim' && n.data?.itemId === itemId));

  const target = claimantNotes.data.notifications.find((n) => n.data?.itemId === itemId);
  const marked = await claimant.post('/api/notifications/read', { ids: [target.id] });
  assert.equal(marked.status, 200);
  const afterRead = await claimant.get('/api/notifications?limit=100');
  assert.ok(afterRead.data.notifications.find((n) => n.id === target.id).readAt);

  const removed = await claimant.del(`/api/notifications/${target.id}`);
  assert.equal(removed.status, 200);
  const afterDelete = await claimant.get('/api/notifications?limit=100');
  assert.equal(afterDelete.data.notifications.some((n) => n.id === target.id), false);

  const on = await finder.patch('/api/auth/me', { notificationPrefs: { claims: true } });
  assert.equal(on.status, 200);
});

test('admin role from ADMIN_EMAILS grants analytics and export', async () => {
  const admin = client();
  const user = await registerAndVerify(admin, adminEmail, 'Admin Test');
  created.users.push(user.id);
  assert.ok(user.roles.includes('administrator'));

  const analytics = await admin.get('/api/admin/analytics');
  assert.equal(analytics.status, 200, JSON.stringify(analytics.data));
  assert.ok(analytics.data.totals.lost_reports >= 1);
  assert.ok(analytics.data.totals.found_reports >= 1);

  const csv = await fetch(BASE + '/api/admin/export?type=reports', {
    headers: { Cookie: admin.cookie }
  });
  assert.equal(csv.status, 200);
  assert.match(csv.headers.get('content-type'), /text\/csv/);
  const text = await csv.text();
  assert.ok(text.includes('Report ID'));
});

test('non-admin cannot reach admin routes', async () => {
  const finder = client();
  await login(finder, finderEmail);
  const r = await finder.get('/api/admin/analytics');
  assert.equal(r.status, 403, JSON.stringify(r.data));
});

test('AI validation and QR endpoints behave safely', async () => {
  const me = await fetch(BASE + '/api/config').then((r) => r.json());
  assert.equal(me.qr, true, JSON.stringify(me));

  const qr = await fetch(BASE + '/api/qr?data=' + encodeURIComponent('https://example.com/x'));
  assert.equal(qr.status, 200);
  assert.match(qr.headers.get('content-type'), /image\/png/);

  const bad = await fetch(BASE + '/api/qr?data=' + encodeURIComponent('javascript:alert(1)'));
  assert.equal(bad.status, 400);

  const c = client();
  await c.get('/api/auth/me');
  const describe = await c.post('/api/describe', { image: 'data:text/html;base64,PHNjcmlwdD4=' });
  assert.equal(describe.status, 400);
});

test('real-time events stream is uncompressed SSE for signed-in users', async () => {
  const c = client();
  await login(c, finderEmail);

  const controller = new AbortController();
  try {
    const res = await fetch(BASE + '/api/events', {
      headers: { Cookie: c.cookie, Accept: 'text/event-stream' },
      signal: controller.signal
    });
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type'), /text\/event-stream/);
    assert.equal(res.headers.get('content-encoding'), null, 'SSE must not be gzip-compressed');

    const reader = res.body.getReader();
    const first = await reader.read();
    const text = new TextDecoder().decode(first.value);
    assert.match(text, /event: ready/);
    assert.match(text, /retry: 5000/);
    reader.cancel().catch(() => {});
  } finally {
    controller.abort();
  }
});

test('PWA assets are served with safe caching headers', async () => {
  const manifestRes = await fetch(BASE + '/manifest.webmanifest');
  assert.equal(manifestRes.status, 200);
  assert.match(manifestRes.headers.get('content-type'), /manifest\+json/);
  const manifest = await manifestRes.json();
  assert.equal(manifest.name, 'Lost & Found Application');
  assert.ok(manifest.icons.some((icon) => icon.sizes === '512x512'));

  const swRes = await fetch(BASE + '/sw.js');
  assert.equal(swRes.status, 200);
  assert.match(swRes.headers.get('content-type'), /javascript/);
  assert.match(swRes.headers.get('cache-control'), /no-cache/);
  const sw = await swRes.text();
  assert.ok(sw.includes("url.pathname.startsWith('/api/')"), 'service worker must never cache API responses');

  for (const icon of ['/icon.svg', '/icon-192.png', '/icon-512.png', '/icon-maskable-512.png']) {
    const res = await fetch(BASE + icon);
    assert.equal(res.status, 200, icon);
  }
});

test('matching explains possible matches and item QR is available', async () => {
  const finder = client();
  await login(finder, finderEmail);

  const jpeg = await sharp({
    create: { width: 32, height: 32, channels: 3, background: { r: 30, g: 60, b: 120 } }
  }).jpeg().toBuffer();

  const foundRes = await finder.post('/api/items', {
    kind: 'found',
    name: `Blue backpack ${stamp}`,
    category: 'Bag',
    brand: 'SkyBrand',
    color: 'blue',
    description: 'Blue backpack with a notebook and a small keychain found at the north gate.',
    location: 'North Gate, Test Campus',
    occurredAt: new Date().toISOString(),
    storageLocation: 'Gate desk',
    verificationQuestion: 'What keychain is attached?',
    verificationAnswer: 'star',
    photo: 'data:image/jpeg;base64,' + jpeg.toString('base64')
  });
  assert.equal(foundRes.status, 201, JSON.stringify(foundRes.data));
  const foundItem = foundRes.data.item;
  created.items.push(foundItem.id);

  const qrRes = await fetch(BASE + `/api/items/${foundItem.id}/qr`, { headers: { Cookie: finder.cookie } });
  assert.equal(qrRes.status, 200);
  assert.match(qrRes.headers.get('content-type'), /image\/png/);

  // Upload a replacement photo through the multipart endpoint.
  const form = new FormData();
  form.append('photo', new Blob([jpeg], { type: 'image/jpeg' }), 'photo.jpg');
  const uploadRes = await fetch(BASE + `/api/items/${foundItem.id}/image`, {
    method: 'POST',
    headers: { Cookie: finder.cookie, 'X-CSRF-Token': finder.csrf },
    body: form
  });
  const uploadData = await uploadRes.json();
  assert.equal(uploadRes.status, 201, JSON.stringify(uploadData));
  assert.ok(uploadData.image?.url);

  const lostRes = await finder.post('/api/items', {
    kind: 'lost',
    name: `Blue backpack ${stamp}`,
    category: 'Bag',
    brand: 'SkyBrand',
    color: 'blue',
    description: 'Lost my blue backpack with a notebook near the north gate.',
    location: 'North Gate, Test Campus',
    occurredAt: new Date().toISOString()
  });
  assert.equal(lostRes.status, 201, JSON.stringify(lostRes.data));
  created.items.push(lostRes.data.item.id);

  const matches = await finder.get(`/api/items/${lostRes.data.item.id}/matches`);
  assert.equal(matches.status, 200, JSON.stringify(matches.data));
  const match = matches.data.matches.find((m) => m.item.id === foundItem.id);
  assert.ok(match, 'expected the similar found item to appear as a match');
  assert.ok(match.match.pct >= 45);
  assert.ok(Array.isArray(match.match.reasons));
  assert.ok(match.match.reasons.length > 0);
  assert.match(matches.data.disclaimer, /proof of ownership/i);

  // When a *found* report is created, each matching lost reporter should be
  // notified with a link to their own lost report.
  const otherFinder = client();
  await login(otherFinder, claimantEmail);
  const secondFound = await otherFinder.post('/api/items', {
    kind: 'found',
    name: `Blue backpack ${stamp}`,
    category: 'Bag',
    brand: 'SkyBrand',
    color: 'blue',
    description: 'Found a blue backpack with a notebook near the north gate.',
    location: 'North Gate, Test Campus',
    occurredAt: new Date().toISOString(),
    storageLocation: 'Gate desk',
    verificationQuestion: 'What is inside?',
    verificationAnswer: 'notebook'
  });
  assert.equal(secondFound.status, 201, JSON.stringify(secondFound.data));
  created.items.push(secondFound.data.item.id);

  let matchNote;
  for (let attempt = 0; attempt < 20 && !matchNote; attempt++) {
    await new Promise((r) => setTimeout(r, 150));
    const notes = await finder.get('/api/notifications?limit=100');
    matchNote = notes.data.notifications.find((n) => n.type === 'match' && n.link === `#matches/${lostRes.data.item.id}`);
  }
  assert.ok(matchNote, 'the lost reporter should receive a match notification linking to their own report');
  assert.match(matchNote.title, /Blue backpack/);
});

test('password reset with an emailed code changes the password', async () => {
  const resetEmail = `t${stamp}-reset@example.test`;
  const c = client();
  const user = await registerAndVerify(c, resetEmail, 'Reset Test');
  created.users.push(user.id);

  const logout = await c.post('/api/auth/logout');
  assert.equal(logout.status, 200);
  const fresh = await c.get('/api/auth/me');
  assert.equal(fresh.status, 200);
  assert.ok(fresh.data.csrfToken);

  const forgot = await c.post('/api/auth/password/forgot', { email: resetEmail });
  assert.equal(forgot.status, 200, JSON.stringify(forgot.data));
  assert.ok(forgot.data.devCode, 'development reset code should be returned');

  const reset = await c.post('/api/auth/password/reset', {
    email: resetEmail,
    code: forgot.data.devCode,
    newPassword: 'New-Password-456!'
  });
  assert.equal(reset.status, 200, JSON.stringify(reset.data));

  const oldLogin = await c.post('/api/auth/login', { email: resetEmail, password: PASSWORD });
  assert.equal(oldLogin.status, 401);

  const newLogin = await c.post('/api/auth/login', { email: resetEmail, password: 'New-Password-456!' });
  assert.equal(newLogin.status, 200, JSON.stringify(newLogin.data));
});

test('changing a password signs out other devices but keeps the current one', async () => {
  const email = `t${stamp}-sessions@example.test`;
  const first = client();
  const user = await registerAndVerify(first, email, 'Session Test');
  created.users.push(user.id);

  const second = client();
  await login(second, email);

  const changed = await first.post('/api/auth/password/change', {
    currentPassword: PASSWORD,
    newPassword: 'Changed-Password-789!'
  });
  assert.equal(changed.status, 200, JSON.stringify(changed.data));

  const otherMe = await second.get('/api/auth/me');
  assert.equal(otherMe.status, 200);
  assert.equal(otherMe.data.user, null, 'the other device session should be signed out');

  const currentMe = await first.get('/api/auth/me');
  assert.equal(currentMe.status, 200);
  assert.equal(currentMe.data.user.email, email, 'the current device should stay signed in');
});

test('account deletion removes personal data and blocks future login', async () => {
  const deleteEmail = `t${stamp}-delete@example.test`;
  const c = client();
  const user = await registerAndVerify(c, deleteEmail, 'Delete Test');
  created.users.push(user.id);

  const lostRes = await c.post('/api/items', {
    kind: 'lost',
    name: `Delete test item ${stamp}`,
    category: 'Other',
    description: 'A report used to test account deletion and archiving.',
    location: 'Test campus',
    occurredAt: new Date().toISOString()
  });
  assert.equal(lostRes.status, 201, JSON.stringify(lostRes.data));
  created.items.push(lostRes.data.item.id);

  const wrong = await c.del('/api/auth/me', { password: 'not-the-password' });
  assert.equal(wrong.status, 400);

  const deleted = await c.del('/api/auth/me', { password: PASSWORD });
  assert.equal(deleted.status, 200, JSON.stringify(deleted.data));

  const other = client();
  await other.get('/api/auth/me');
  const login = await other.post('/api/auth/login', { email: deleteEmail, password: PASSWORD });
  assert.equal(login.status, 401);
});


=======
'use strict';

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('child_process');
const path = require('path');
const sharp = require('sharp');
const { Client } = require('pg');
require('dotenv').config({ quiet: true });

const PORT = 3101;
const BASE = `http://127.0.0.1:${PORT}`;
const stamp = Date.now();
const adminEmail = `t${stamp}-admin@example.test`;
const finderEmail = `t${stamp}-finder@example.test`;
const claimantEmail = `t${stamp}-claimant@example.test`;
const PASSWORD = 'Test-Password-123!';

let child;
const created = { items: [], users: [] };

function client() {
  let cookie = '';
  let csrf = '';

  async function request(method, url, body, options = {}) {
    const headers = { ...(options.headers || {}) };
    if (cookie) headers.Cookie = cookie;
    if (csrf && !['GET', 'HEAD'].includes(method)) headers['X-CSRF-Token'] = csrf;
    if (body !== undefined) headers['Content-Type'] = 'application/json';

    const res = await fetch(BASE + url, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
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
    del: (url, body, options) => request('DELETE', url, body, options),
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

async function login(c, email) {
  const me = await c.get('/api/auth/me');
  assert.equal(me.status, 200);
  const r = await c.post('/api/auth/login', { email, password: PASSWORD });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  return r.data.user;
}

async function registerAndVerify(c, email, fullName) {
  const me = await c.get('/api/auth/me');
  assert.equal(me.status, 200);
  assert.ok(me.data.csrfToken);

  const reg = await c.post('/api/auth/register', {
    email, password: PASSWORD, fullName, city: 'Bengaluru'
  });
  assert.equal(reg.status, 201, JSON.stringify(reg.data));
  assert.ok(reg.data.devCode, 'development OTP should be returned when SMTP is absent');

  const verify = await c.post('/api/auth/verify', { email, code: reg.data.devCode });
  assert.equal(verify.status, 200, JSON.stringify(verify.data));
  assert.ok(verify.data.csrfToken);
  return verify.data.user;
}

before(async () => {
  child = spawn(process.execPath, ['server.js'], {
    cwd: path.join(__dirname, '..'),
    env: {
      ...process.env,
      PORT: String(PORT),
      NODE_ENV: 'test',
      ALLOW_DEV_OTP: 'true',
      ADMIN_EMAILS: adminEmail,
      SESSION_DAYS: '1'
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  child.stdout.on('data', (d) => process.stdout.write('[server] ' + d));
  child.stderr.on('data', (d) => process.stderr.write('[server] ' + d));
  await waitForServer();
});

after(async () => {
  const db = new Client({ connectionString: process.env.DATABASE_URL });
  await db.connect();
  for (const item of created.items) await db.query('DELETE FROM items WHERE id = $1', [item]);
  for (const user of created.users) await db.query('DELETE FROM users WHERE id = $1', [user]);
  await db.end();
  if (child) child.kill();
});

test('guest cannot make a state change without CSRF', async () => {
  const c = client();
  const r = await c.post('/api/auth/register', {
    email: `x${stamp}@example.test`, password: PASSWORD, fullName: 'No Token'
  });
  assert.equal(r.status, 403, JSON.stringify(r.data));
});

test('registration, OTP verification and login work', async () => {
  const finder = client();
  const user = await registerAndVerify(finder, finderEmail, 'Finder Test');
  created.users.push(user.id);
  assert.ok(user.roles.includes('finder'));
  assert.ok(user.emailVerified);

  const logout = await finder.post('/api/auth/logout');
  assert.equal(logout.status, 200);

  const user2 = await login(finder, finderEmail);
  assert.equal(user2.email, finderEmail);
});

test('found item, photo, search and private answer protection', async () => {
  const finder = client();
  await login(finder, finderEmail);

  const jpeg = await sharp({
    create: { width: 24, height: 24, channels: 3, background: '#335577' }
  }).jpeg().toBuffer();
  const dataUrl = 'data:image/jpeg;base64,' + jpeg.toString('base64');

  const createdRes = await finder.post('/api/items', {
    kind: 'found',
    name: `Test wallet ${stamp}`,
    category: 'Wallet',
    brand: 'TestBrand',
    color: 'black',
    description: 'Black wallet with a red stitch found near the test library.',
    location: 'Test Library, Bengaluru',
    occurredAt: new Date().toISOString(),
    storageLocation: 'Security desk',
    verificationQuestion: 'What colour is the stitch?',
    verificationAnswer: 'red',
    photo: dataUrl
  });
  assert.equal(createdRes.status, 201, JSON.stringify(createdRes.data));
  const item = createdRes.data.item;
  created.items.push(item.id);
  assert.ok(item.image && item.image.url);
  assert.equal(item.hasVerificationAnswer, true);

  const search = await finder.get(`/api/items?kind=found&q=${encodeURIComponent('Test wallet ' + stamp)}`);
  assert.equal(search.status, 200);
  assert.ok(search.data.items.some((x) => x.id === item.id));

  const image = await fetch(BASE + item.image.url);
  assert.equal(image.status, 200);
  assert.match(image.headers.get('content-type'), /image\/jpeg/);

  const claimant = client();
  const claimUser = await registerAndVerify(claimant, claimantEmail, 'Claimant Test');
  created.users.push(claimUser.id);

  const detail = await claimant.get(`/api/items/${item.id}`);
  assert.equal(detail.status, 200);
  assert.equal(detail.data.item.verificationQuestion, 'What colour is the stitch?');
  assert.equal(detail.data.item.verificationAnswer, undefined);
  assert.equal(detail.data.item.verificationAnswerHash, undefined);
});

test('lost reports stay private to their owner', async () => {
  const finder = client();
  await login(finder, finderEmail);

  const lostRes = await finder.post('/api/items', {
    kind: 'lost',
    name: `Test lost keys ${stamp}`,
    category: 'Keys',
    description: 'A small bunch of keys with a blue tag lost near the test library.',
    location: 'Test Library',
    occurredAt: new Date().toISOString()
  });
  assert.equal(lostRes.status, 201, JSON.stringify(lostRes.data));
  created.items.push(lostRes.data.item.id);

  const other = client();
  await login(other, claimantEmail);
  const forbidden = await other.get(`/api/items/${lostRes.data.item.id}`);
  assert.equal(forbidden.status, 403);
});

test('claim review is human, handover code completes only once', async () => {
  const finder = client();
  await login(finder, finderEmail);
  const claimant = client();
  await login(claimant, claimantEmail);

  const list = await finder.get(`/api/items?kind=found&q=${encodeURIComponent('Test wallet ' + stamp)}`);
  const item = list.data.items[0];
  assert.ok(item);

  const claimRes = await claimant.post(`/api/items/${item.id}/claims`, {
    answer: 'red',
    evidence: 'It has a red stitch and my initials inside.'
  });
  assert.equal(claimRes.status, 201, JSON.stringify(claimRes.data));
  assert.equal(claimRes.data.answerMatched, true);
  assert.equal(claimRes.data.claim.status, 'submitted');

  const claimId = claimRes.data.claim.id;
  const reward = await finder.patch(`/api/claims/${claimId}/review`, { decision: 'approve' });
  assert.equal(reward.status, 200, JSON.stringify(reward.data));
  assert.ok(reward.data.handoverCode);
  const code = reward.data.handoverCode;

  const handover = await claimant.get(`/api/claims/${claimId}/handover`);
  assert.equal(handover.status, 200);
  assert.equal(handover.data.handover.code, code);

  const qr = await fetch(BASE + `/api/claims/${claimId}/handover/qr`, {
    headers: { Cookie: claimant.cookie }
  });
  assert.equal(qr.status, 200);
  assert.match(qr.headers.get('content-type'), /image\/png/);
  assert.equal(qr.headers.get('cache-control'), 'no-store');

  const guestQr = await fetch(BASE + `/api/claims/${claimId}/handover/qr`);
  assert.equal(guestQr.status, 401);

  const wrong = await finder.post(`/api/claims/${claimId}/handover/complete`, { code: 'ZZZZ-ZZZZ' });
  assert.equal(wrong.status, 400);

  const complete = await finder.post(`/api/claims/${claimId}/handover/complete`, { code });
  assert.equal(complete.status, 200, JSON.stringify(complete.data));

  const detail = await finder.get(`/api/items/${item.id}`);
  assert.equal(detail.data.item.status, 'returned');

  const again = await finder.post(`/api/claims/${claimId}/handover/complete`, { code });
  assert.equal(again.status, 409);

  const notes = await claimant.get('/api/notifications');
  assert.equal(notes.status, 200);
  assert.ok(notes.data.notifications.some((n) => /returned|approved|handover/i.test(n.title + ' ' + (n.body || ''))));
});

test('messages work only for claim participants', async () => {
  const finder = client();
  await login(finder, finderEmail);
  const claimant = client();
  await login(claimant, claimantEmail);

  const claims = await claimant.get('/api/claims/mine');
  assert.equal(claims.status, 200);
  const claimId = claims.data.claims[0].id;

  const sent = await claimant.post(`/api/claims/${claimId}/messages`, { body: 'Hello, when can we meet?' });
  assert.equal(sent.status, 201, JSON.stringify(sent.data));

  const read = await finder.get(`/api/claims/${claimId}/messages`);
  assert.equal(read.status, 200);
  assert.ok(read.data.messages.some((m) => m.body === 'Hello, when can we meet?'));
});

test('profile updates and notification preferences are saved', async () => {
  const claimant = client();
  await login(claimant, claimantEmail);

  const updated = await claimant.patch('/api/auth/me', {
    fullName: 'Claimant Test Updated',
    phone: '9000000000',
    city: 'Mysuru',
    notificationPrefs: { matches: true, claims: true, status: true, handovers: true, email: false }
  });
  assert.equal(updated.status, 200, JSON.stringify(updated.data));
  assert.equal(updated.data.user.fullName, 'Claimant Test Updated');
  assert.equal(updated.data.user.city, 'Mysuru');
  assert.equal(updated.data.user.notificationPrefs.email, false);
});

test('notification preferences suppress claim alerts', async () => {
  const finder = client();
  await login(finder, finderEmail);
  const claimant = client();
  await login(claimant, claimantEmail);

  const off = await finder.patch('/api/auth/me', { notificationPrefs: { claims: false } });
  assert.equal(off.status, 200, JSON.stringify(off.data));

  const createdRes = await finder.post('/api/items', {
    kind: 'found',
    name: `Preference test item ${stamp}`,
    category: 'Bag',
    description: 'A blue bag used to test notification preferences.',
    location: 'Test Hall',
    occurredAt: new Date().toISOString(),
    storageLocation: 'Test desk',
    verificationQuestion: 'What colour is the bag?',
    verificationAnswer: 'blue'
  });
  assert.equal(createdRes.status, 201, JSON.stringify(createdRes.data));
  const itemId = createdRes.data.item.id;
  created.items.push(itemId);

  const claimRes = await claimant.post(`/api/items/${itemId}/claims`, {
    answer: 'blue',
    evidence: 'Blue bag with a broken zip.'
  });
  assert.equal(claimRes.status, 201, JSON.stringify(claimRes.data));

  const finderNotes = await finder.get('/api/notifications?limit=100');
  assert.equal(finderNotes.status, 200);
  assert.equal(
    finderNotes.data.notifications.some((n) => n.type === 'claim' && n.data?.itemId === itemId),
    false,
    'finder should not receive a claim notification while the preference is off'
  );

  const claimantNotes = await claimant.get('/api/notifications?limit=100');
  assert.ok(claimantNotes.data.notifications.some((n) => n.type === 'claim' && n.data?.itemId === itemId));

  const target = claimantNotes.data.notifications.find((n) => n.data?.itemId === itemId);
  const marked = await claimant.post('/api/notifications/read', { ids: [target.id] });
  assert.equal(marked.status, 200);
  const afterRead = await claimant.get('/api/notifications?limit=100');
  assert.ok(afterRead.data.notifications.find((n) => n.id === target.id).readAt);

  const removed = await claimant.del(`/api/notifications/${target.id}`);
  assert.equal(removed.status, 200);
  const afterDelete = await claimant.get('/api/notifications?limit=100');
  assert.equal(afterDelete.data.notifications.some((n) => n.id === target.id), false);

  const on = await finder.patch('/api/auth/me', { notificationPrefs: { claims: true } });
  assert.equal(on.status, 200);
});

test('admin role from ADMIN_EMAILS grants analytics and export', async () => {
  const admin = client();
  const user = await registerAndVerify(admin, adminEmail, 'Admin Test');
  created.users.push(user.id);
  assert.ok(user.roles.includes('administrator'));

  const analytics = await admin.get('/api/admin/analytics');
  assert.equal(analytics.status, 200, JSON.stringify(analytics.data));
  assert.ok(analytics.data.totals.lost_reports >= 1);
  assert.ok(analytics.data.totals.found_reports >= 1);

  const csv = await fetch(BASE + '/api/admin/export?type=reports', {
    headers: { Cookie: admin.cookie }
  });
  assert.equal(csv.status, 200);
  assert.match(csv.headers.get('content-type'), /text\/csv/);
  const text = await csv.text();
  assert.ok(text.includes('Report ID'));
});

test('non-admin cannot reach admin routes', async () => {
  const finder = client();
  await login(finder, finderEmail);
  const r = await finder.get('/api/admin/analytics');
  assert.equal(r.status, 403, JSON.stringify(r.data));
});

test('AI validation and QR endpoints behave safely', async () => {
  const me = await fetch(BASE + '/api/config').then((r) => r.json());
  assert.equal(me.qr, true, JSON.stringify(me));

  const qr = await fetch(BASE + '/api/qr?data=' + encodeURIComponent('https://example.com/x'));
  assert.equal(qr.status, 200);
  assert.match(qr.headers.get('content-type'), /image\/png/);

  const bad = await fetch(BASE + '/api/qr?data=' + encodeURIComponent('javascript:alert(1)'));
  assert.equal(bad.status, 400);

  const c = client();
  await c.get('/api/auth/me');
  const describe = await c.post('/api/describe', { image: 'data:text/html;base64,PHNjcmlwdD4=' });
  assert.equal(describe.status, 400);
});

test('real-time events stream is uncompressed SSE for signed-in users', async () => {
  const c = client();
  await login(c, finderEmail);

  const controller = new AbortController();
  try {
    const res = await fetch(BASE + '/api/events', {
      headers: { Cookie: c.cookie, Accept: 'text/event-stream' },
      signal: controller.signal
    });
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type'), /text\/event-stream/);
    assert.equal(res.headers.get('content-encoding'), null, 'SSE must not be gzip-compressed');

    const reader = res.body.getReader();
    const first = await reader.read();
    const text = new TextDecoder().decode(first.value);
    assert.match(text, /event: ready/);
    assert.match(text, /retry: 5000/);
    reader.cancel().catch(() => {});
  } finally {
    controller.abort();
  }
});

test('PWA assets are served with safe caching headers', async () => {
  const manifestRes = await fetch(BASE + '/manifest.webmanifest');
  assert.equal(manifestRes.status, 200);
  assert.match(manifestRes.headers.get('content-type'), /manifest\+json/);
  const manifest = await manifestRes.json();
  assert.equal(manifest.name, 'Lost & Found Application');
  assert.ok(manifest.icons.some((icon) => icon.sizes === '512x512'));

  const swRes = await fetch(BASE + '/sw.js');
  assert.equal(swRes.status, 200);
  assert.match(swRes.headers.get('content-type'), /javascript/);
  assert.match(swRes.headers.get('cache-control'), /no-cache/);
  const sw = await swRes.text();
  assert.ok(sw.includes("url.pathname.startsWith('/api/')"), 'service worker must never cache API responses');

  for (const icon of ['/icon.svg', '/icon-192.png', '/icon-512.png', '/icon-maskable-512.png']) {
    const res = await fetch(BASE + icon);
    assert.equal(res.status, 200, icon);
  }
});

test('matching explains possible matches and item QR is available', async () => {
  const finder = client();
  await login(finder, finderEmail);

  const jpeg = await sharp({
    create: { width: 32, height: 32, channels: 3, background: { r: 30, g: 60, b: 120 } }
  }).jpeg().toBuffer();

  const foundRes = await finder.post('/api/items', {
    kind: 'found',
    name: `Blue backpack ${stamp}`,
    category: 'Bag',
    brand: 'SkyBrand',
    color: 'blue',
    description: 'Blue backpack with a notebook and a small keychain found at the north gate.',
    location: 'North Gate, Test Campus',
    occurredAt: new Date().toISOString(),
    storageLocation: 'Gate desk',
    verificationQuestion: 'What keychain is attached?',
    verificationAnswer: 'star',
    photo: 'data:image/jpeg;base64,' + jpeg.toString('base64')
  });
  assert.equal(foundRes.status, 201, JSON.stringify(foundRes.data));
  const foundItem = foundRes.data.item;
  created.items.push(foundItem.id);

  const qrRes = await fetch(BASE + `/api/items/${foundItem.id}/qr`, { headers: { Cookie: finder.cookie } });
  assert.equal(qrRes.status, 200);
  assert.match(qrRes.headers.get('content-type'), /image\/png/);

  // Upload a replacement photo through the multipart endpoint.
  const form = new FormData();
  form.append('photo', new Blob([jpeg], { type: 'image/jpeg' }), 'photo.jpg');
  const uploadRes = await fetch(BASE + `/api/items/${foundItem.id}/image`, {
    method: 'POST',
    headers: { Cookie: finder.cookie, 'X-CSRF-Token': finder.csrf },
    body: form
  });
  const uploadData = await uploadRes.json();
  assert.equal(uploadRes.status, 201, JSON.stringify(uploadData));
  assert.ok(uploadData.image?.url);

  const lostRes = await finder.post('/api/items', {
    kind: 'lost',
    name: `Blue backpack ${stamp}`,
    category: 'Bag',
    brand: 'SkyBrand',
    color: 'blue',
    description: 'Lost my blue backpack with a notebook near the north gate.',
    location: 'North Gate, Test Campus',
    occurredAt: new Date().toISOString()
  });
  assert.equal(lostRes.status, 201, JSON.stringify(lostRes.data));
  created.items.push(lostRes.data.item.id);

  const matches = await finder.get(`/api/items/${lostRes.data.item.id}/matches`);
  assert.equal(matches.status, 200, JSON.stringify(matches.data));
  const match = matches.data.matches.find((m) => m.item.id === foundItem.id);
  assert.ok(match, 'expected the similar found item to appear as a match');
  assert.ok(match.match.pct >= 45);
  assert.ok(Array.isArray(match.match.reasons));
  assert.ok(match.match.reasons.length > 0);
  assert.match(matches.data.disclaimer, /proof of ownership/i);

  // When a *found* report is created, each matching lost reporter should be
  // notified with a link to their own lost report.
  const otherFinder = client();
  await login(otherFinder, claimantEmail);
  const secondFound = await otherFinder.post('/api/items', {
    kind: 'found',
    name: `Blue backpack ${stamp}`,
    category: 'Bag',
    brand: 'SkyBrand',
    color: 'blue',
    description: 'Found a blue backpack with a notebook near the north gate.',
    location: 'North Gate, Test Campus',
    occurredAt: new Date().toISOString(),
    storageLocation: 'Gate desk',
    verificationQuestion: 'What is inside?',
    verificationAnswer: 'notebook'
  });
  assert.equal(secondFound.status, 201, JSON.stringify(secondFound.data));
  created.items.push(secondFound.data.item.id);

  let matchNote;
  for (let attempt = 0; attempt < 20 && !matchNote; attempt++) {
    await new Promise((r) => setTimeout(r, 150));
    const notes = await finder.get('/api/notifications?limit=100');
    matchNote = notes.data.notifications.find((n) => n.type === 'match' && n.link === `#matches/${lostRes.data.item.id}`);
  }
  assert.ok(matchNote, 'the lost reporter should receive a match notification linking to their own report');
  assert.match(matchNote.title, /Blue backpack/);
});

test('password reset with an emailed code changes the password', async () => {
  const resetEmail = `t${stamp}-reset@example.test`;
  const c = client();
  const user = await registerAndVerify(c, resetEmail, 'Reset Test');
  created.users.push(user.id);

  const logout = await c.post('/api/auth/logout');
  assert.equal(logout.status, 200);
  const fresh = await c.get('/api/auth/me');
  assert.equal(fresh.status, 200);
  assert.ok(fresh.data.csrfToken);

  const forgot = await c.post('/api/auth/password/forgot', { email: resetEmail });
  assert.equal(forgot.status, 200, JSON.stringify(forgot.data));
  assert.ok(forgot.data.devCode, 'development reset code should be returned');

  const reset = await c.post('/api/auth/password/reset', {
    email: resetEmail,
    code: forgot.data.devCode,
    newPassword: 'New-Password-456!'
  });
  assert.equal(reset.status, 200, JSON.stringify(reset.data));

  const oldLogin = await c.post('/api/auth/login', { email: resetEmail, password: PASSWORD });
  assert.equal(oldLogin.status, 401);

  const newLogin = await c.post('/api/auth/login', { email: resetEmail, password: 'New-Password-456!' });
  assert.equal(newLogin.status, 200, JSON.stringify(newLogin.data));
});

test('changing a password signs out other devices but keeps the current one', async () => {
  const email = `t${stamp}-sessions@example.test`;
  const first = client();
  const user = await registerAndVerify(first, email, 'Session Test');
  created.users.push(user.id);

  const second = client();
  await login(second, email);

  const changed = await first.post('/api/auth/password/change', {
    currentPassword: PASSWORD,
    newPassword: 'Changed-Password-789!'
  });
  assert.equal(changed.status, 200, JSON.stringify(changed.data));

  const otherMe = await second.get('/api/auth/me');
  assert.equal(otherMe.status, 200);
  assert.equal(otherMe.data.user, null, 'the other device session should be signed out');

  const currentMe = await first.get('/api/auth/me');
  assert.equal(currentMe.status, 200);
  assert.equal(currentMe.data.user.email, email, 'the current device should stay signed in');
});

test('account deletion removes personal data and blocks future login', async () => {
  const deleteEmail = `t${stamp}-delete@example.test`;
  const c = client();
  const user = await registerAndVerify(c, deleteEmail, 'Delete Test');
  created.users.push(user.id);

  const lostRes = await c.post('/api/items', {
    kind: 'lost',
    name: `Delete test item ${stamp}`,
    category: 'Other',
    description: 'A report used to test account deletion and archiving.',
    location: 'Test campus',
    occurredAt: new Date().toISOString()
  });
  assert.equal(lostRes.status, 201, JSON.stringify(lostRes.data));
  created.items.push(lostRes.data.item.id);

  const wrong = await c.del('/api/auth/me', { password: 'not-the-password' });
  assert.equal(wrong.status, 400);

  const deleted = await c.del('/api/auth/me', { password: PASSWORD });
  assert.equal(deleted.status, 200, JSON.stringify(deleted.data));

  const other = client();
  await other.get('/api/auth/me');
  const login = await other.post('/api/auth/login', { email: deleteEmail, password: PASSWORD });
  assert.equal(login.status, 401);
});


>>>>>>> 7f67cac3302621413a9861e2dfbc03dd1cd4d254
