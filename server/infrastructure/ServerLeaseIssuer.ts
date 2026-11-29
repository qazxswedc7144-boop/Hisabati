import { OrganizationRole, CapabilityLease } from '../../src/shared/types/tenant.types';
import { LeaseCryptoShared } from '../../src/shared/utils/LeaseCryptoShared';

const SIGNING_KEY_ENV = 'HISABATI_LEASE_SIGNING_PRIVATE_JWK';
const ECDSA_ALGORITHM = { name: 'ECDSA', namedCurve: 'P-256' } as const;

/**
 * Server-side ECDSA signing. Production instances must load the same private
 * JWK from a server-only secret so independently scaled functions share trust.
 */
export class ServerLeaseIssuer {
  private static privateKey: CryptoKey | null = null;
  private static publicKey: CryptoKey | null = null;
  private static isInitialized = false;

  public static async initialize(): Promise<void> {
    if (this.isInitialized && this.privateKey && this.publicKey) return;

    try {
      const cryptoLib =
        typeof globalThis.crypto !== 'undefined'
          ? globalThis.crypto
          : (await import('crypto')).webcrypto;

      const configuredJwk = process.env[SIGNING_KEY_ENV];
      let privateKey: CryptoKey;
      let publicJwk: JsonWebKey;

      const requiresPersistentKey =
        process.env.NODE_ENV === 'production' ||
        process.env.VERCEL === '1' ||
        process.env.VERCEL_ENV === 'preview' ||
        process.env.VERCEL_ENV === 'production';

      if (requiresPersistentKey) {
        if (!configuredJwk) {
          throw new Error('SIGNING_KEY_NOT_CONFIGURED');
        }

        let jwk: JsonWebKey;
        try {
          jwk = JSON.parse(configuredJwk) as JsonWebKey;
        } catch {
          throw new Error('SIGNING_KEY_INVALID_JSON');
        }

        if (
          jwk.kty !== 'EC' ||
          jwk.crv !== 'P-256' ||
          typeof jwk.d !== 'string' ||
          typeof jwk.x !== 'string' ||
          typeof jwk.y !== 'string'
        ) {
          throw new Error('SIGNING_KEY_INVALID_JWK');
        }

        try {
          privateKey = await cryptoLib.subtle.importKey(
            'jwk',
            jwk,
            ECDSA_ALGORITHM,
            false,
            ['sign']
          );
        } catch {
          throw new Error('SIGNING_KEY_PAIR_MISMATCH');
        }

        // Never expose the private scalar or any private JWK metadata.
        publicJwk = {
          kty: 'EC',
          crv: 'P-256',
          x: jwk.x,
          y: jwk.y,
          ext: true,
          key_ops: ['verify'],
        };
      } else {
        // Ephemeral keys are permitted only outside production (tests/local dev).
        const keyPair = await cryptoLib.subtle.generateKey(
          ECDSA_ALGORITHM,
          true,
          ['sign', 'verify']
        );
        privateKey = keyPair.privateKey;
        publicJwk = await cryptoLib.subtle.exportKey('jwk', keyPair.publicKey);
      }

      const publicKey = await cryptoLib.subtle.importKey(
        'jwk',
        publicJwk,
        ECDSA_ALGORITHM,
        true,
        ['verify']
      );

      // Prove the configured public coordinates correspond to the private key.
      const challenge = new TextEncoder().encode('hisabati-lease-key-pair-check-v1');
      const signature = await cryptoLib.subtle.sign(
        { name: 'ECDSA', hash: { name: 'SHA-256' } },
        privateKey,
        challenge
      );
      const matches = await cryptoLib.subtle.verify(
        { name: 'ECDSA', hash: { name: 'SHA-256' } },
        publicKey,
        signature,
        challenge
      );
      if (!matches) throw new Error('SIGNING_KEY_PAIR_MISMATCH');

      this.privateKey = privateKey;
      this.publicKey = publicKey;
      LeaseCryptoShared.setPublicKeyJwk(publicJwk);
      this.isInitialized = true;
    } catch (err) {
      // Do not log secret material or the configured JWK.
      const code = err instanceof Error ? err.message : 'SIGNING_KEY_INITIALIZATION_FAILED';
      console.error('ServerLeaseIssuer: signing key initialization failed:', code);
      throw new Error(code.startsWith('SIGNING_KEY_') ? code : 'SIGNING_KEY_INITIALIZATION_FAILED');
    }
  }

  public static async getPublicKeyJwk(): Promise<JsonWebKey> {
    if (!this.isInitialized) await this.initialize();
    const jwk = LeaseCryptoShared.getPublicKeyJwk();
    if (!jwk) throw new Error('SIGNING_PUBLIC_KEY_UNAVAILABLE');
    return jwk;
  }

  public static buildCanonicalPayload(lease: Omit<CapabilityLease, 'integrityHash'>): string {
    return LeaseCryptoShared.buildCanonicalPayload(lease);
  }

  public static async issueLease(params: {
    organizationId: string;
    verifiedUid: string;
    verifiedRole: OrganizationRole;
    verifiedPermissions: string[];
    verificationRevision?: number;
    durationMs?: number;
  }): Promise<CapabilityLease> {
    if (!this.isInitialized) await this.initialize();
    if (!this.privateKey) throw new Error('SIGNING_PRIVATE_KEY_UNAVAILABLE');

    const now = Date.now();
    const duration = params.durationMs ?? 24 * 60 * 60 * 1000;
    const leaseId = `lease_${params.organizationId}_${params.verifiedUid}_${now}`;

    const draftLease = {
      leaseId,
      organizationId: params.organizationId,
      verifiedUid: params.verifiedUid,
      verifiedRole: params.verifiedRole,
      verifiedPermissions: [...params.verifiedPermissions],
      issuedAt: now,
      expiresAt: now + duration,
      verificationRevision: params.verificationRevision ?? 1,
      isRevoked: false,
      issuer: 'hisabati-auth-server',
      audience: params.organizationId,
    };

    const canonical = this.buildCanonicalPayload(draftLease);
    const cryptoLib =
      typeof globalThis.crypto !== 'undefined'
        ? globalThis.crypto
        : (await import('crypto')).webcrypto;
    const signatureBuffer = await cryptoLib.subtle.sign(
      { name: 'ECDSA', hash: { name: 'SHA-256' } },
      this.privateKey,
      new TextEncoder().encode(canonical)
    );

    return {
      ...draftLease,
      integrityHash: Buffer.from(signatureBuffer).toString('base64'),
    };
  }
}
