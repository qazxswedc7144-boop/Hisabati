import { db } from '../database/db';
import { syncEngine } from './syncEngine.service';
import { PendingSideEffect } from '@/shared/types';

export class PendingSideEffectsWorker {
  private isProcessing = false;

  /**
   * Process all pending side effects in chronological order.
   * Retries indefinitely with capped exponential backoff. Deletes only on success.
   */
  public async processPendingSideEffects(): Promise<number> {
    if (this.isProcessing) {
      return 0;
    }

    this.isProcessing = true;
    let processedCount = 0;

    try {
      if (!db.pendingSideEffects) {
        return 0;
      }

      // Fetch pending effects ordered chronologically by createdAt
      const pendingList: PendingSideEffect[] = await db.pendingSideEffects
        .orderBy('createdAt')
        .toArray();

      for (const item of pendingList) {
        // A failed financial side effect is durable work, not disposable poison.
        // Respect its retry schedule while retaining it until enqueue succeeds.
        if (item.nextAttemptAt && Date.parse(item.nextAttemptAt) > Date.now()) {
          continue;
        }

        try {
          if (item.effectType === 'SYNC_ENQUEUE') {
            const operation = (item.payload?.action as 'CREATE' | 'UPDATE' | 'DELETE') || 'CREATE';
            const entityPayload = item.payload?.trx || item.payload?.account || item.payload;
            // Prefer the separately persisted idempotency key. Older payloads may
            // only carry it inside the entity; sourceId is the final legacy fallback.
            const opId = item.payload?.operationId || entityPayload?.operationId || item.sourceId;

            await syncEngine.enqueueMutation(
              item.sourceType,
              item.sourceId,
              operation,
              entityPayload,
              opId
            );
          }
          // Successfully handled effect
          await db.pendingSideEffects.delete(item.id);
          processedCount++;
        } catch (err: any) {
          const nextRetries = (item.retries || 0) + 1;
          // 1m, 2m, 4m... capped at 24h. Never discard the durable intent.
          const delayMs = Math.min(60_000 * (2 ** Math.min(nextRetries - 1, 11)), 24 * 60 * 60 * 1000);
          const nextAttemptAt = new Date(Date.now() + delayMs).toISOString();
          await db.pendingSideEffects.update(item.id, {
            retries: nextRetries,
            lastError: err?.message || String(err),
            nextAttemptAt,
          });
        }
      }

      console.info(`Processed ${processedCount} pending side effects`);
    } catch (error) {
      console.warn('[PendingSideEffectsWorker] Error processing pending side effects:', error);
    } finally {
      this.isProcessing = false;
    }

    return processedCount;
  }
}

export const pendingSideEffectsWorker = new PendingSideEffectsWorker();
export const processPendingSideEffects = () => pendingSideEffectsWorker.processPendingSideEffects();
