'use strict';

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('child_process');
const path = require('path');
require('dotenv').config({ quiet: true });

const PORT = 3102;
const BASE = `http://127.0.0.1:${PORT}`;
const stamp = Date.now();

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

async function registerAndVerify(c, email, fullName) {
  const me = await c.get('/api/auth/me');
  assert.equal(me.status, 200);

  const reg = await c.post('/api/auth/register', {
    email, password: 'Test-Password-123!', fullName, city: 'Bengaluru'
  });
  assert.equal(reg.status, 201, JSON.stringify(reg.data));
  assert.ok(reg.data.devCode, 'development OTP should be returned');

  const verify = await c.post('/api/auth/verify', { email, code: reg.data.devCode });
  assert.equal(verify.status, 200, JSON.stringify(verify.data));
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
      ADMIN_EMAILS: `t${stamp}-admin@example.test`,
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

test('like and dislike buttons work, counts update, duplicates prevented, reaction can change', async () => {
  const owner = client();
  const ownerUser = await registerAndVerify(owner, `t${stamp}-owner@example.test`, 'Item Owner');
  created.users.push(ownerUser.id);

  const foundItem = await owner.post('/api/items', {
    kind: 'found',
    name: `Reaction test item ${stamp}`,
    category: 'Wallet',
    description: 'A wallet used to test like and dislike reactions.',
    location: 'Test Hall',
    occurredAt: new Date().toISOString(),
    storageLocation: 'Desk',
    verificationQuestion: 'What colour is the wallet?',
    verificationAnswer: 'black'
  });
  assert.equal(foundItem.status, 201, JSON.stringify(foundItem.data));
  const itemId = foundItem.data.item.id;
  created.items.push(itemId);

  // Guest cannot react (no auth / no CSRF token — CSRF is checked first,
  // consistent with the existing app behaviour for unauthenticated state changes).
  const guest = client();
  const guestLike = await guest.post(`/api/items/${itemId}/like`);
  assert.equal(guestLike.status, 403, JSON.stringify(guestLike.data));

  // Another user reacts.
  const reactor = client();
  const reactorUser = await registerAndVerify(reactor, `t${stamp}-reactor@example.test`, 'Reactor');
  created.users.push(reactorUser.id);

  // Initial reactions: zero.
  let reactions = await reactor.get(`/api/items/${itemId}/reactions`);
  assert.equal(reactions.status, 200);
  assert.equal(reactions.data.reactions.likes, 0);
  assert.equal(reactions.data.reactions.dislikes, 0);
  assert.equal(reactions.data.reactions.mine, null);

  // Like the item.
  let like = await reactor.post(`/api/items/${itemId}/like`);
  assert.equal(like.status, 200, JSON.stringify(like.data));
  assert.equal(like.data.reactions.likes, 1);
  assert.equal(like.data.reactions.mine, 'like');

  // Reactions endpoint reflects the like.
  reactions = await reactor.get(`/api/items/${itemId}/reactions`);
  assert.equal(reactions.data.reactions.likes, 1);
  assert.equal(reactions.data.reactions.mine, 'like');

  // Liking again does not duplicate (still 1 like).
  like = await reactor.post(`/api/items/${itemId}/like`);
  assert.equal(like.status, 200);
  assert.equal(like.data.reactions.likes, 1);
  assert.equal(like.data.reactions.mine, 'like');

  // Change reaction from like to dislike.
  const dislike = await reactor.post(`/api/items/${itemId}/dislike`);
  assert.equal(dislike.status, 200, JSON.stringify(dislike.data));
  assert.equal(dislike.data.reactions.likes, 0);
  assert.equal(dislike.data.reactions.dislikes, 1);
  assert.equal(dislike.data.reactions.mine, 'dislike');

  // Change back from dislike to like.
  like = await reactor.post(`/api/items/${itemId}/like`);
  assert.equal(like.status, 200);
  assert.equal(like.data.reactions.likes, 1);
  assert.equal(like.data.reactions.dislikes, 0);
  assert.equal(like.data.reactions.mine, 'like');

  // Remove the reaction.
  const removed = await reactor.del(`/api/items/${itemId}/reaction`);
  assert.equal(removed.status, 200);
  assert.equal(removed.data.reactions.likes, 0);
  assert.equal(removed.data.reactions.mine, null);

  // Item detail also includes reactions.
  const detail = await reactor.get(`/api/items/${itemId}`);
  assert.equal(detail.status, 200);
  assert.equal(detail.data.reactions.likes, 0);
  assert.equal(detail.data.reactions.mine, null);
});

test('two users can have different reactions on the same item', async () => {
  const owner = client();
  const ownerUser = await registerAndVerify(owner, `t${stamp}-owner2@example.test`, 'Item Owner 2');
  created.users.push(ownerUser.id);

  const foundItem = await owner.post('/api/items', {
    kind: 'found',
    name: `Two-user reaction item ${stamp}`,
    category: 'Bag',
    description: 'A bag to test separate user reactions.',
    location: 'Test Hall',
    occurredAt: new Date().toISOString(),
    storageLocation: 'Desk',
    verificationQuestion: 'What is inside?',
    verificationAnswer: 'keys'
  });
  assert.equal(foundItem.status, 201);
  const itemId = foundItem.data.item.id;
  created.items.push(itemId);

  const u1 = client();
  const u1User = await registerAndVerify(u1, `t${stamp}-u1@example.test`, 'User 1');
  created.users.push(u1User.id);

  const u2 = client();
  const u2User = await registerAndVerify(u2, `t${stamp}-u2@example.test`, 'User 2');
  created.users.push(u2User.id);

  await u1.post(`/api/items/${itemId}/like`);
  await u2.post(`/api/items/${itemId}/dislike`);

  const reactions = await u1.get(`/api/items/${itemId}/reactions`);
  assert.equal(reactions.status, 200);
  assert.equal(reactions.data.reactions.likes, 1);
  assert.equal(reactions.data.reactions.dislikes, 1);
  assert.equal(reactions.data.reactions.mine, 'like');
});
