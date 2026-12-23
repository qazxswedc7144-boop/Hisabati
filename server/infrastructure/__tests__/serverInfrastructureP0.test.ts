import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { webcrypto } from 'node:crypto';
import { getAdminFirestore, resolveFirebaseDatabaseId } from '../adminServer';
import { LeaseCryptoShared } from '../../../src/shared/utils/LeaseCryptoShared';

async function testPersistentLeaseKeyAcrossIndependentInstances() {
  const privateKeyPair = await webcrypto.subtle.generateKey(
    { name: 'ECDSA', namedCurve: 'P-256' },
    true,
    ['sign', 'verify']
  );
  const privateJwk = await webcrypto.subtle.exportKey('jwk', privateKeyPair.privateKey);
  process.env.HISABATI_LEASE_PRIVATE_KEY_JWK = JSON.stringify(privateJwk);
  process.env.NODE_ENV = 'test';

  const issuerOneSpecifier = '../ServerLeaseIssuer.ts?replica=one';
  const issuerTwoSpecifier = '../ServerLeaseIssuer.ts?replica=two';
  const issuerOneModule = await import(issuerOneSpecifier);
  const issuerTwoModule = await import(issuerTwoSpecifier);
  const IssuerOne = issuerOneModule.ServerLeaseIssuer;
  const IssuerTwo = issuerTwoModule.ServerLeaseIssuer;

  await IssuerOne.initialize();
  const lease = await IssuerOne.issueLease({
    organizationId: 'org_restart_test',
    verifiedUid: 'user_restart_test',
    verifiedRole: 'admin',
    verifiedPermissions: ['accounts:read'],
  });

  await IssuerTwo.initialize();
  const publicJwk = await IssuerTwo.getPublicKeyJwk();
  assert.equal(publicJwk.d, undefined, 'published public JWK must not contain private scalar d');

  const verificationKey = await webcrypto.subtle.importKey(
    'jwk',
    publicJwk,
    { name: 'ECDSA', namedCurve: 'P-256' },
    false,
    ['verify']
  );
  const canonicalPayload = IssuerTwo.buildCanonicalPayload(lease);
  const valid = await webcrypto.subtle.verify(
    { name: 'ECDSA', hash: 'SHA-256' },
    verificationKey,
    Buffer.from(lease.integrityHash, 'base64'),
    new TextEncoder().encode(canonicalPayload)
  );
  assert.equal(valid, true, 'second issuer instance must verify the first instance lease');
}

async function testProductionFailsClosedWithoutOrWithMalformedKey() {
  const originalNodeEnv = process.env.NODE_ENV;
  const originalKey = process.env.HISABATI_LEASE_PRIVATE_KEY_JWK;
  process.env.NODE_ENV = 'production';

  try {
    delete process.env.HISABATI_LEASE_PRIVATE_KEY_JWK;
    const missingSpecifier = `../ServerLeaseIssuer.ts?missing=${Date.now()}`;
    const missingModule = await import(missingSpecifier);
    await assert.rejects(
      missingModule.ServerLeaseIssuer.initialize(),
      /LEASE_PRIVATE_KEY_REQUIRED/
    );

    process.env.HISABATI_LEASE_PRIVATE_KEY_JWK = JSON.stringify({
      kty: 'EC',
      crv: 'P-256',
      x: 'not-empty',
      y: 'not-empty',
    });
    const malformedSpecifier = `../ServerLeaseIssuer.ts?malformed=${Date.now()}`;
    const malformedModule = await import(malformedSpecifier);
    await assert.rejects(
      malformedModule.ServerLeaseIssuer.initialize(),
      /INVALID_LEASE_PRIVATE_KEY_JWK/
    );
  } finally {
    if (originalNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = originalNodeEnv;
    if (originalKey === undefined) delete process.env.HISABATI_LEASE_PRIVATE_KEY_JWK;
    else process.env.HISABATI_LEASE_PRIVATE_KEY_JWK = originalKey;
  }
}

async function testNamedFirebaseDatabaseAndCjsSafeLoader() {
  const originalNodeEnv = process.env.NODE_ENV;
  const originalProjectId = process.env.FIREBASE_PROJECT_ID;
  const originalDatabaseId = process.env.FIREBASE_DATABASE_ID;
  const originalViteDatabaseId = process.env.VITE_FIREBASE_DATABASE_ID;

  try {
    process.env.NODE_ENV = 'test';
    process.env.FIREBASE_PROJECT_ID = 'hisabati-admin-loader-test';
    process.env.FIREBASE_DATABASE_ID = 'named-database-test';
    delete process.env.VITE_FIREBASE_DATABASE_ID;

    assert.equal(resolveFirebaseDatabaseId(), 'named-database-test');
    const firestore = getAdminFirestore() as any;
    assert.equal(firestore._databaseId.database, 'named-database-test');

    const adminSource = await readFile(
      resolve(process.cwd(), 'server/infrastructure/adminServer.ts'),
      'utf8'
    );
    assert.equal(adminSource.includes('import.meta'), false, 'CJS server source must not depend on import.meta');
    assert.match(adminSource, /createRequire\(resolve\(process\.cwd\(\), 'package\.json'\)\)/);
  } finally {
    if (originalNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = originalNodeEnv;
    if (originalProjectId === undefined) delete process.env.FIREBASE_PROJECT_ID;
    else process.env.FIREBASE_PROJECT_ID = originalProjectId;
    if (originalDatabaseId === undefined) delete process.env.FIREBASE_DATABASE_ID;
    else process.env.FIREBASE_DATABASE_ID = originalDatabaseId;
    if (originalViteDatabaseId === undefined) delete process.env.VITE_FIREBASE_DATABASE_ID;
    else process.env.VITE_FIREBASE_DATABASE_ID = originalViteDatabaseId;
  }
}

async function main() {
  await testPersistentLeaseKeyAcrossIndependentInstances();
  console.log('PASS CRIT-02: independent issuer instances share persistent signing key and verify leases');
  await testProductionFailsClosedWithoutOrWithMalformedKey();
  console.log('PASS CRIT-02: production rejects missing and malformed JWK');
  await testNamedFirebaseDatabaseAndCjsSafeLoader();
  console.log('PASS CRIT-01: named Firestore database selected; no import.meta in server loader');
}

main().catch((error) => {
  console.error('Server infrastructure P0 tests failed:', error);
  process.exitCode = 1;
});
