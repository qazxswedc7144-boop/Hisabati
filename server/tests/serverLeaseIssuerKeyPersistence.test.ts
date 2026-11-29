import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { webcrypto } from 'node:crypto';

const envName = 'HISABATI_LEASE_SIGNING_PRIVATE_JWK';
const fixture = {
  kty: 'EC',
  crv: 'P-256',
  x: 'AAU20Cc0abVnZKUKMxknVtfu53U1IqBDSgFtXYVijww',
  y: 'l-R0-RXRm5gTyYOeO7C_qkSfSFP2Q1YFw446z9wVDRg',
  d: 'XhSuLHa0EyMsb4h0Halblt7Qmjd9FB6NJltsY86voag',
};
const issuerUrl = pathToFileURL(resolve('server/infrastructure/ServerLeaseIssuer.ts')).href;
const childBase = `import { ServerLeaseIssuer } from ${JSON.stringify(issuerUrl)};\n`;

function runChild(code: string, env: NodeJS.ProcessEnv): string {
  return execFileSync(
    process.execPath,
    ['--import', 'tsx/esm', '--input-type=module', '-e', childBase + code],
    { cwd: process.cwd(), env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }
  ).trim();
}

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

async function main() {
  const baseEnv = { ...process.env, NODE_ENV: 'production' };
  delete baseEnv[envName];

  for (const [label, value, expected] of [
    ['missing', undefined, 'SIGNING_KEY_NOT_CONFIGURED'],
    ['malformed', '{not-json', 'SIGNING_KEY_INVALID_JSON'],
    ['wrong-pair', JSON.stringify({ ...fixture, x: 'zNR_rJa1PsqnnIPDqLtAavKBJV_1vsiPyIW7qGgxSHw', y: '2XecBWsJElMWtFmsbr2JZpeewbqUGYvOnExSQsFoWhQ' }), 'SIGNING_KEY_PAIR_MISMATCH'],
  ] as const) {
    const env = { ...baseEnv };
    if (value !== undefined) env[envName] = value;
    const code = `try { await ServerLeaseIssuer.initialize(); process.exit(3); } catch (error) { if (error.message === ${JSON.stringify(expected)}) process.exit(0); console.error(error.message); process.exit(4); }`;
    let completed = false;
    try {
      runChild(code, env);
      completed = true;
    } catch (error: any) {
      if (error?.status !== 0) {
        throw new Error(`Production ${label} key check failed unexpectedly: ${error?.stderr?.toString() || error?.message}`);
      }
    }
    assert(completed, `Expected production ${label} key configuration to be rejected`);
  }

  const keyEnv = { ...baseEnv, [envName]: JSON.stringify(fixture) };
  const childCode = `
    await ServerLeaseIssuer.initialize();
    const lease = await ServerLeaseIssuer.issueLease({
      organizationId: 'org_cross_process',
      verifiedUid: 'user_cross_process',
      verifiedRole: 'admin',
      verifiedPermissions: ['accounts:read']
    });
    process.stdout.write(JSON.stringify(lease));
  `;
  const lease = JSON.parse(runChild(childCode, keyEnv));

  process.env.NODE_ENV = 'production';
  process.env[envName] = JSON.stringify(fixture);
  const { ServerLeaseIssuer } = await import('../infrastructure/ServerLeaseIssuer');
  await ServerLeaseIssuer.initialize();
  const publicJwk = await ServerLeaseIssuer.getPublicKeyJwk();

  assert(publicJwk.kty === 'EC' && publicJwk.crv === 'P-256', 'Public key must be an EC P-256 JWK');
  assert(publicJwk.x === fixture.x && publicJwk.y === fixture.y, 'Public coordinates must match the configured private JWK');
  assert(!('d' in publicJwk), 'Public JWK must never expose the private scalar');

  const publicKey = await webcrypto.subtle.importKey(
    'jwk',
    publicJwk,
    { name: 'ECDSA', namedCurve: 'P-256' },
    false,
    ['verify']
  );
  const { integrityHash, ...unsignedLease } = lease;
  const canonical = [
    unsignedLease.leaseId,
    unsignedLease.organizationId,
    unsignedLease.verifiedUid,
    unsignedLease.verifiedRole,
    [...unsignedLease.verifiedPermissions].sort().join(','),
    unsignedLease.issuedAt.toString(),
    unsignedLease.expiresAt.toString(),
    unsignedLease.verificationRevision.toString(),
    unsignedLease.issuer || 'hisabati-auth-server',
    unsignedLease.audience || unsignedLease.organizationId,
  ].join('|');
  const valid = await webcrypto.subtle.verify(
    { name: 'ECDSA', hash: { name: 'SHA-256' } },
    publicKey,
    Buffer.from(integrityHash, 'base64'),
    new TextEncoder().encode(canonical)
  );
  assert(valid, 'A lease signed in a separate process must verify with this process public key');

  console.log('ServerLeaseIssuer key persistence tests passed: missing/malformed/mismatched production keys rejected; cross-process signature verified.');
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
