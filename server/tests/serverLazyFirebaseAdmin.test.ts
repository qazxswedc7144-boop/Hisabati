import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';

/**
 * Importing the Express application must not initialize Firebase Admin.
 *
 * An intentionally malformed service-account value makes eager initialization
 * fail immediately if server.ts calls initFirebaseAdmin() while being imported.
 * The application module should still load; protected Firebase operations are
 * responsible for triggering Admin initialization later.
 */
const child = spawnSync(
  process.execPath,
  [
    '--import',
    'tsx',
    '--input-type=module',
    '-e',
    `const server = await import('./server.ts');
if (typeof server.createApp !== 'function') {
  throw new Error('server.ts did not export createApp');
}`,
  ],
  {
    cwd: process.cwd(),
    encoding: 'utf8',
    timeout: 30_000,
    env: {
      ...process.env,
      NODE_ENV: 'production',
      FIREBASE_SERVICE_ACCOUNT: '{',
      FIREBASE_PROJECT_ID: '',
    },
  }
);

assert.equal(
  child.error,
  undefined,
  `Could not execute isolated server import: ${child.error?.message ?? 'unknown error'}`
);
assert.equal(
  child.status,
  0,
  [
    'Importing server.ts must not initialize Firebase Admin.',
    `Exit status: ${child.status}`,
    child.stdout,
    child.stderr,
  ].filter(Boolean).join('\n')
);

console.log('✓ server.ts imports without eagerly initializing Firebase Admin');
