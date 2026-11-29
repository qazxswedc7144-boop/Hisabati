import assert from 'node:assert/strict';
import http from 'node:http';
import app from '../../api/[...path]';

const server = http.createServer(app);

const listen = (instance: http.Server): Promise<number> =>
  new Promise((resolve, reject) => {
    instance.once('error', reject);
    instance.listen(0, '127.0.0.1', () => {
      const address = instance.address();
      if (!address || typeof address === 'string') {
        reject(new Error('Test server did not bind to a TCP port.'));
        return;
      }
      resolve(address.port);
    });
  });

const close = (instance: http.Server): Promise<void> =>
  new Promise((resolve, reject) => {
    instance.close((error) => (error ? reject(error) : resolve()));
  });

const port = await listen(server);

try {
  const baseUrl = `http://127.0.0.1:${port}`;

  const health = await fetch(`${baseUrl}/api/health`);
  assert.equal(health.status, 200, 'health endpoint should be served through the Vercel adapter');
  assert.equal((await health.json() as { status: string }).status, 'ok');
  assert.equal(health.headers.get('x-content-type-options'), 'nosniff');

  const protectedLease = await fetch(`${baseUrl}/api/tenant/issue-lease`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ organizationId: 'org-test' }),
  });
  assert.equal(protectedLease.status, 401, 'lease issuance must remain protected by Firebase authentication');

  const unknown = await fetch(`${baseUrl}/api/route-that-does-not-exist`);
  assert.equal(unknown.status, 404, 'unknown API paths must not fall through to a static SPA response');
} finally {
  await close(server);
}

console.log('Vercel API entrypoint HTTP regression tests passed.');
