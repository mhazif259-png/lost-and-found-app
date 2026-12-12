'use strict';

/**
 * Entry point kept at the original location so existing instructions
 * (`npm start`) still work. The real application lives in src/app.js.
 */
const { start } = require('./src/app');

start().catch((err) => {
  console.error('Failed to start:', err);
  process.exit(1);
});
