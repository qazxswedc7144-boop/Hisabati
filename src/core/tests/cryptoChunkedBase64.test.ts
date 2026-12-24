import { decryptBackupPayload, encryptBackupPayload } from '../utils/crypto';

export interface CryptoChunkedBase64TestResult {
  id: string;
  title: string;
  passed: boolean;
  error?: string;
  durationMs: number;
}

export interface CryptoChunkedBase64TestSummary {
  total: number;
  passed: number;
  failed: number;
  durationMs: number;
  results: CryptoChunkedBase64TestResult[];
}

function createPayloadWithExactJsonBytes(size: number): { data: string } {
  const jsonOverhead = JSON.stringify({ data: '' }).length;
  const payload = { data: 'x'.repeat(size - jsonOverhead) };
  const actualSize = new TextEncoder().encode(JSON.stringify(payload)).length;

  if (actualSize !== size) {
    throw new Error(`Expected ${size} UTF-8 bytes but generated ${actualSize}.`);
  }

  return payload;
}

export class CryptoChunkedBase64TestSuite {
  public static async runAll(): Promise<CryptoChunkedBase64TestSummary> {
    const startedAt = performance.now();
    const results: CryptoChunkedBase64TestResult[] = [];

    const roundTrip = async (id: string, title: string, payload: unknown) => {
      const start = performance.now();
      try {
        const expectedJson = JSON.stringify(payload);
        const { cipherText, iv } = await encryptBackupPayload(payload);
        const decrypted = await decryptBackupPayload(cipherText, iv);
        const actualJson = JSON.stringify(decrypted);

        if (actualJson !== expectedJson) {
          throw new Error('Decrypted JSON does not exactly match the original payload.');
        }

        results.push({ id, title, passed: true, durationMs: performance.now() - start });
      } catch (error: unknown) {
        results.push({
          id,
          title,
          passed: false,
          error: error instanceof Error ? error.message : String(error),
          durationMs: performance.now() - start,
        });
      }
    };

    await roundTrip('CRIT-04-01', 'Empty JSON payload round-trip', {});
    await roundTrip('CRIT-04-02', 'Base64 chunk boundary minus one byte (32KB - 1)', createPayloadWithExactJsonBytes(0x8000 - 1));
    await roundTrip('CRIT-04-03', 'Base64 chunk boundary (32KB)', createPayloadWithExactJsonBytes(0x8000));
    await roundTrip('CRIT-04-04', 'Base64 chunk boundary plus one byte (32KB + 1)', createPayloadWithExactJsonBytes(0x8000 + 1));
    await roundTrip('CRIT-04-05', 'Large backup round-trip (600KB JSON)', createPayloadWithExactJsonBytes(600 * 1024));

    const passed = results.filter((result) => result.passed).length;
    const failed = results.length - passed;

    return {
      total: results.length,
      passed,
      failed,
      durationMs: performance.now() - startedAt,
      results,
    };
  }
}
