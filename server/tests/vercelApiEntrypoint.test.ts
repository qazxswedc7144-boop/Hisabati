import assert from 'node:assert/strict';
import http from 'node:http';
import healthApp from '../../api/[...path]';
import publicKeyApp from '../../api/tenant/public-key';
import verifyMembershipApp from '../../api/tenant/verify-membership';
import issueLeaseApp from '../../api/tenant/issue-lease';

const servers = [
  http.createServer(healthApp),
  http.createServer(publicKeyApp),
  http.createServer(verifyMembershipApp),
  http.createServer(issueLeaseApp),
];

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

const ports = await Promise.all(servers.map(listen));

try {
  const health = await fetch(`http://127.0.0.1:${ports[0]}/api/health`);
  assert.equal(health.status, 200, 'health endpoint should be served through the Vercel adapter');
  assert.equal((await health.json() as { status: string }).status, 'ok');
  assert.equal(health.headers.get('x-content-type-options'), 'nosniff');

  const publicKey = await fetch(`http://127.0.0.1:${ports[1]}/api/tenant/public-key`);
  assert.equal(publicKey.status, 200, 'nested public-key route should be exposed by its explicit Vercel function');
  const publicKeyBody = await publicKey.json() as { success: boolean; publicKeyJwk?: JsonWebKey };
  assert.equal(publicKeyBody.success, true);
  assert.ok(publicKeyBody.publicKeyJwk, 'public key endpoint should return a JWK');

  const membership = await fetch(`http://127.0.0.1:${ports[2]}/api/tenant/verify-membership`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ organizationId: 'org-test' }),
  });
  assert.equal(membership.status, 400, 'membership route should validate a missing ID token before attempting Firebase verification');

  const protectedLease = await fetch(`http://127.0.0.1:${ports[3]}/api/tenant/issue-lease`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ organizationId: 'org-test' }),
  });
  assert.equal(protectedLease.status, 401, 'lease issuance must remain protected by Firebase authentication');

  const unknown = await fetch(`http://127.0.0.1:${ports[0]}/api/route-that-does-not-exist`);
  assert.equal(unknown.status, 404, 'unknown API paths must not fall through to a static SPA response');
} finally {
  await Promise.all(servers.map(close));
}

console.log('Vercel API entrypoint HTTP regression tests passed.');
