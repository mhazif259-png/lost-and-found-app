'use strict';

/**
 * Server-Sent Events (SSE) push channel.
 * Keeps real-time updates simple, dependency-free and compatible with sessions.
 */

const clients = new Map(); // userId -> Set<res>

function subscribe(userId, res) {
  if (!clients.has(userId)) clients.set(userId, new Set());
  clients.get(userId).add(res);

  res.write(`retry: 5000\n`);
  res.write(`event: ready\ndata: ${JSON.stringify({ ok: true })}\n\n`);

  const heartbeat = setInterval(() => {
    try { res.write(': heartbeat\n\n'); } catch { /* ignore */ }
  }, 25000);

  const remove = () => {
    clearInterval(heartbeat);
    const set = clients.get(userId);
    if (set) {
      set.delete(res);
      if (!set.size) clients.delete(userId);
    }
  };

  res.on('close', remove);
  res.on('error', remove);
}

function publish(userId, event, payload) {
  const set = clients.get(String(userId));
  if (!set) return;
  const frame = `event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`;
  for (const res of set) {
    try { res.write(frame); } catch { /* closed */ }
  }
}

function count() {
  let n = 0;
  for (const set of clients.values()) n += set.size;
  return n;
}

module.exports = { subscribe, publish, count };
