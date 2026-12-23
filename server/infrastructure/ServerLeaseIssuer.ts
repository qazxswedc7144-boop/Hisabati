import { OrganizationRole, CapabilityLease } from '../../src/shared/types/tenant.types';
import { LeaseCryptoShared } from '../../src/shared/utils/LeaseCryptoShared';

export class ServerLeaseIssuer {
  private static privateKey: CryptoKey | null = null;
  private static publicKey: CryptoKey | null = null;
  private static isInitialized = false;
  private static warnedAboutEphemeralKey = false;

  public static async initialize(): Promise<void> {
    if (this.isInitialized && this.privateKey && this.publicKey) {
      return;
    }

    const cryptoLib =
      typeof globalThis.crypto !== 'undefined'
        ? globalThis.crypto
        : (await import('crypto')).webcrypto;
    const configuredJwk = process.env.HISABATI_LEASE_PRIVATE_KEY_JWK;

    if (!configuredJwk) {
      if (process.env.NODE_ENV === 'production') {
        throw new Error('LEASE_PRIVATE_KEY_REQUIRED: HISABATI_LEASE_PRIVATE_KEY_JWK must be configured in production.');
      }

      if (!this.warnedAboutEphemeralKey) {
        console.warn(
          '[ServerLeaseIssuer] HISABATI_LEASE_PRIVATE_KEY_JWK is missing; using an ephemeral development/test key. Leases will not survive process restarts.'
        );
        this.warnedAboutEphemeralKey = true;
      }

      try {
        const keyPair = await cryptoLib.subtle.generateKey(
          { name: 'ECDSA', namedCurve: 'P-256' },
          true,
          ['sign', 'verify']
        );
        this.privateKey = keyPair.privateKey;
        this.publicKey = keyPair.publicKey;
        const publicJwk = await cryptoLib.subtle.exportKey('jwk', keyPair.publicKey);
        LeaseCryptoShared.setPublicKeyJwk({
          kty: 'EC',
          crv: 'P-256',
          x: publicJwk.x!,
          y: publicJwk.y!,
          ext: true,
          key_ops: ['verify'],
        });
        this.isInitialized = true;
        return;
      } catch {
        throw new Error('LEASE_KEY_INITIALIZATION_FAILED: Unable to generate a temporary development keypair.');
      }
    }

    let parsedJwk: JsonWebKey & { d?: string; x?: string; y?: string };
    try {
      parsedJwk = JSON.parse(configuredJwk);
    } catch {
      throw new Error('INVALID_LEASE_PRIVATE_KEY_JWK: HISABATI_LEASE_PRIVATE_KEY_JWK must contain valid JSON.');
    }

    if (
      parsedJwk.kty !== 'EC' ||
      parsedJwk.crv !== 'P-256' ||
      typeof parsedJwk.d !== 'string' || parsedJwk.d.trim().length === 0 ||
      typeof parsedJwk.x !== 'string' || parsedJwk.x.trim().length === 0 ||
      typeof parsedJwk.y !== 'string' || parsedJwk.y.trim().length === 0
    ) {
      throw new Error('INVALID_LEASE_PRIVATE_KEY_JWK: expected an EC P-256 private JWK with non-empty d, x, and y values.');
    }

    const publicJwk: JsonWebKey = {
      kty: 'EC',
      crv: 'P-256',
      x: parsedJwk.x.trim(),
      y: parsedJwk.y.trim(),
      ext: true,
      key_ops: ['verify'],
    };

    try {
      const privateJwk: JsonWebKey = {
        kty: 'EC',
        crv: 'P-256',
        d: parsedJwk.d!.trim(),
        x: parsedJwk.x!.trim(),
        y: parsedJwk.y!.trim(),
        key_ops: ['sign'],
      };
      const [privateKey, publicKey] = await Promise.all([
        cryptoLib.subtle.importKey(
          'jwk',
          privateJwk,
          { name: 'ECDSA', namedCurve: 'P-256' },
          false,
          ['sign']
        ),
        cryptoLib.subtle.importKey(
          'jwk',
          publicJwk,
          { name: 'ECDSA', namedCurve: 'P-256' },
          true,
          ['verify']
        ),
      ]);

      this.privateKey = privateKey;
      this.publicKey = publicKey;
      LeaseCryptoShared.setPublicKeyJwk(publicJwk);
      this.isInitialized = true;
    } catch {
      throw new Error('INVALID_LEASE_PRIVATE_KEY_JWK: key material could not be imported as an EC P-256 keypair.');
    }
  }

  public static async getPublicKeyJwk(): Promise<JsonWebKey> {
    if (!this.isInitialized) {
      await this.initialize();
    }
    return LeaseCryptoShared.getPublicKeyJwk()!;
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
    if (!this.isInitialized) {
      await this.initialize();
    }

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
    const dataBuffer = new TextEncoder().encode(canonical);
    const cryptoLib =
      typeof globalThis.crypto !== 'undefined'
        ? globalThis.crypto
        : (await import('crypto')).webcrypto;
    const signatureBuffer = await cryptoLib.subtle.sign(
      { name: 'ECDSA', hash: { name: 'SHA-256' } },
      this.privateKey!,
      dataBuffer
    );

    return {
      ...draftLease,
      integrityHash: Buffer.from(signatureBuffer).toString('base64'),
    };
  }
}
