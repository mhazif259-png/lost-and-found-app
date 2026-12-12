#!/usr/bin/env node
/**
 * Development-only PostgreSQL helper.
 *
 * This starts a real PostgreSQL 17 server from the `embedded-postgres`
 * dev dependency, listening on 127.0.0.1:5433 with data in .pgdata/.
 * It is convenient for local development when PostgreSQL is not installed.
 *
 * For production use a normal PostgreSQL installation/service instead.
 *
 * Usage:
 *   node scripts/dev-db.js start
 *   node scripts/dev-db.js stop
 *   node scripts/dev-db.js status
 */
'use strict';

const { spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const root = path.resolve(__dirname, '..');
const bin = path.join(root, 'node_modules', '@embedded-postgres', 'windows-x64', 'native', 'bin');
const dataDir = path.join(root, '.pgdata');
const logFile = path.join(dataDir, 'server.log');
const PORT = process.env.DEV_PG_PORT || '5433';

function exists(p) {
  return fs.existsSync(p);
}

function run(exe, args, opts = {}) {
  const r = spawnSync(exe, args, { stdio: 'inherit', ...opts });
  if (r.status !== 0) process.exit(r.status || 1);
}

function init() {
  if (exists(dataDir)) return;
  console.log('Creating local PostgreSQL cluster in .pgdata (no admin needed)...');
  run(path.join(bin, 'initdb.exe'), [
    '-D', dataDir,
    '-U', 'postgres',
    '-A', 'trust',
    '--encoding=UTF8',
    '--no-locale'
  ]);
}

function start() {
  init();
  console.log(`Starting PostgreSQL on 127.0.0.1:${PORT} ...`);
  run(path.join(bin, 'pg_ctl.exe'), [
    '-D', dataDir,
    '-o', `-p ${PORT} -c listen_addresses=127.0.0.1`,
    '-l', logFile,
    'start'
  ]);
}

function stop() {
  run(path.join(bin, 'pg_ctl.exe'), ['-D', dataDir, 'stop', '-m', 'fast']);
}

function status() {
  const r = spawnSync(path.join(bin, 'pg_ctl.exe'), ['-D', dataDir, 'status'], { stdio: 'inherit' });
  process.exit(r.status || 0);
}

const cmd = process.argv[2] || 'start';
if (cmd === 'start') start();
else if (cmd === 'stop') stop();
else if (cmd === 'status') status();
else {
  console.error('Usage: node scripts/dev-db.js [start|stop|status]');
  process.exit(1);
}
