import { beforeEach, describe, expect, it, vi } from 'vitest';
import 'fake-indexeddb/auto';
import { db } from '../database/db';
import { tenantService } from '../services/TenantService';
import { pendingSideEffectsWorker } from '../services/pendingSideEffects.worker';
import { syncEngine } from '../services/syncEngine.service';
import { googleDriveService } from '../services/googleDrive.service';
import { useTenantStore } from '@/shared/stores/tenantStore';

describe('P0 Batch 2 — durable pending side effects', () => {
  beforeEach(async () => {
    vi.restoreAllMocks();
    await tenantService.initialize();
    useTenantStore.getState().setContext({
      activeOrganization: { id: 'p0-batch2-effects', name: 'P0 Batch 2 Effects' } as any,
    });
    await db.pendingSideEffects.clear();
    await db.syncQueue.clear();
  });

  it('processes a valid side effect and removes it only after enqueue succeeds', async () => {
    const enqueue = vi.spyOn(syncEngine, 'enqueueMutation').mockResolvedValue({ id: 'queue-1' } as any);
    await db.pendingSideEffects.add({
      id: 'pse-success',
      sourceType: 'transaction',
      sourceId: 'trx-success',
      effectType: 'SYNC_ENQUEUE',
      payload: {
        action: 'CREATE',
        trx: { id: 'trx-success', operationId: 'op-success', amountMinor: 1200 },
      },
      createdAt: '2026-12-25T00:00:00.000Z',
      retries: 0,
    } as any);

    expect(await pendingSideEffectsWorker.processPendingSideEffects()).toBe(1);
    expect(enqueue).toHaveBeenCalledWith(
      'transaction',
      'trx-success',
      'CREATE',
      { id: 'trx-success', operationId: 'op-success', amountMinor: 1200 },
      'op-success',
    );
    expect(await db.pendingSideEffects.get('pse-success')).toBeUndefined();
  });

  it('retains a transiently failed effect with incremented retry metadata, then retries it successfully', async () => {
    const enqueue = vi.spyOn(syncEngine, 'enqueueMutation')
      .mockRejectedValueOnce(new Error('temporary enqueue outage'))
      .mockResolvedValueOnce({ id: 'queue-recovered' } as any);

    await db.pendingSideEffects.add({
      id: 'pse-retry',
      sourceType: 'transaction',
      sourceId: 'trx-retry',
      effectType: 'SYNC_ENQUEUE',
      payload: {
        action: 'UPDATE',
        trx: { id: 'trx-retry', operationId: 'op-retry' },
      },
      createdAt: '2026-12-25T00:00:00.000Z',
      retries: 0,
    } as any);

    expect(await pendingSideEffectsWorker.processPendingSideEffects()).toBe(0);
    const retained = await db.pendingSideEffects.get('pse-retry');
    expect(retained?.retries).toBe(1);
    expect(retained?.lastError).toBe('temporary enqueue outage');
    expect(await db.syncQueue.count()).toBe(0);

    expect(await pendingSideEffectsWorker.processPendingSideEffects()).toBe(1);
    expect(await db.pendingSideEffects.get('pse-retry')).toBeUndefined();
    expect(enqueue).toHaveBeenCalledTimes(2);
  });

  it('does not create duplicate sync queue entries for repeated operationIds', async () => {
    vi.spyOn(googleDriveService, 'isConnected').mockReturnValue(false);
    const payload = {
      action: 'CREATE',
      trx: { id: 'trx-idempotent', operationId: 'op-side-effect-once', amountMinor: 500 },
    };

    await db.pendingSideEffects.bulkAdd([
      {
        id: 'pse-idempotent-a',
        sourceType: 'transaction',
        sourceId: 'trx-idempotent',
        effectType: 'SYNC_ENQUEUE',
        payload,
        createdAt: '2026-12-25T00:00:00.000Z',
        retries: 0,
      },
      {
        id: 'pse-idempotent-b',
        sourceType: 'transaction',
        sourceId: 'trx-idempotent',
        effectType: 'SYNC_ENQUEUE',
        payload,
        createdAt: '2026-12-25T00:00:01.000Z',
        retries: 0,
      },
    ] as any);

    expect(await pendingSideEffectsWorker.processPendingSideEffects()).toBe(2);
    expect(await db.pendingSideEffects.count()).toBe(0);
    expect(await db.syncQueue.where('operationId').equals('op-side-effect-once').count()).toBe(1);
  });
});
