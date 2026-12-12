#!/usr/bin/env node
/**
 * Creates the application database if it does not exist yet.
 * Reads DATABASE_URL from .env. Safe to run repeatedly.
 */
'use strict';
require('dotenv').config({ quiet: true });
const { Client } = require('pg');

(async () => {
  const url = process.env.DATABASE_URL;
  if (!url) {
    console.error('DATABASE_URL is not set in .env');
    process.exit(1);
  }

  const target = new URL(url);
  const dbName = decodeURIComponent(target.pathname.replace(/^\//, ''));
  if (!dbName) {
    console.error('DATABASE_URL has no database name');
    process.exit(1);
  }

  const adminUrl = new URL(url);
  adminUrl.pathname = '/postgres';

  const client = new Client({ connectionString: adminUrl.toString() });
  await client.connect();
  const found = await client.query('SELECT 1 FROM pg_database WHERE datname = $1', [dbName]);
  if (found.rowCount === 0) {
    const safe = dbName.replace(/"/g, '""');
    await client.query(`CREATE DATABASE "${safe}"`);
    console.log(`Created database ${dbName}`);
  } else {
    console.log(`Database ${dbName} already exists`);
  }
  await client.end();
})().catch((err) => {
  console.error('Could not create database:', err.message);
  process.exit(1);
});
