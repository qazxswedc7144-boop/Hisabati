import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import 'fake-indexeddb/auto';
import { db } from '../database/db';
import { syncEngine } from '../services/syncEngine.service';
import { googleDriveService } from '../services/googleDrive.service';
import { tenantService } from '../services/TenantService';
import { useTenantStore } from '@/shared/stores/tenantStore';
import * as crypto from '../utils/crypto';

type FaultMode = 'readback-network' | 'container-hash' | 'stale-revision';

describe('P0 Batch 2 — sync crash recovery and local ledger safety', () => {
  const accountId = 'p0-b2-sync-account';
  const transactionId = 'p0-b2-sync-transaction';
  const operationId = 'p0-b2-sync-operation';
  let uploadedContainer: any;

  beforeEach(async () => {
    vi.restoreAllMocks();
    uploadedContainer = null;
    await tenantService.initialize();
    useTenantStore.getState().setContext({
      activeOrganization: { id: 'p0-batch2-sync', name: 'P0 Batch 2 Sync' } as any,
    });

    await db.accounts.clear();
    await db.transactions.clear();
    await db.syncQueue.clear();
    await db.syncAuditLogs.clear();
    await db.settings.clear();
    await db.financialAuditLogs.clear();

    await db.settings.put({
      id: 'currency',
      key: 'currency',
      value: 'USD',
      updatedAt: new Date().toISOString(),
    });
    await db.settings.put({
      id: 'hisabati_sync_metadata',
      key: 'hisabati_sync_metadata',
      value: { lastRevision: 1 },
      updatedAt: new Date().toISOString(),
    });

    await db.accounts.put({
      id: accountId,
      name: 'Local Recovery Account',
      currency: 'USD',
      currentBalance: 12.34,
      currentBalanceMinor: 1234,
      totalDebit: 12.34,
      totalDebitMinor: 1234,
      totalCredit: 0,
      totalCreditMinor: 0,
      transactionCount: 1,
      archived: 0,
      createdAt: '2026-12-24T00:00:00.000Z',
      updatedAt: '2026-12-24T00:00:00.000Z',
    } as any);

    await db.transactions.put({
      id: transactionId,
      accountId,
      type: 'debit',
      amount: 12.34,
      amountMinor: 1234,
      currency: 'USD',
      date: '2026-12-24',
      operationId,
      status: 'posted',
      createdAt: '2026-12-24T00:00:00.000Z',
      updatedAt: '2026-12-24T00:00:00.000Z',
    } as any);
  });

  afterEach(() => {
    syncEngine.destroy();
    vi.restoreAllMocks();
  });

  const configureUploadAndFault = async (mode: FaultMode, retryCount = 0) => {
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: {
        onLine: true,
        locks: {
          request: async (_name: string, _options: any, callback: (lock: any) => Promise<any>) =>
            callback({ name: 'p0-batch2-test-lock' }),
        },
      },
    });

    const localTransaction = await db.transactions.get(transactionId);
    await db.syncQueue.add({
      id: 'p0-b2-sync-queue-item',
      entityType: 'transaction',
      entityId: transactionId,
      operation: 'CREATE',
      operationId,
      payload: localTransaction,
      createdAt: '2026-12-25T00:00:00.000Z',
      retryCount,
      status: 'pending',
    } as any);

    vi.spyOn(googleDriveService, 'isConnected').mockReturnValue(true);
    vi.spyOn(googleDriveService, 'listFiles').mockResolvedValue([
      { id: 'sync-file', name: 'hisabati_sync_state.json', metadata: { revision: 1 } } as any,
    ]);

    let downloadCount = 0;
    vi.spyOn(googleDriveService, 'downloadJsonFile').mockImplementation(async () => {
      downloadCount += 1;
      if (downloadCount === 1) {
        return {
          revision: 1,
          accounts: [],
          transactions: [],
          tombstones: [],
          settings: [],
        } as any;
      }

      if (mode === 'readback-network') {
        throw new Error('Injected readback network failure after upload');
      }
      if (mode === 'container-hash') {
        return {
          isEncrypted: true,
          algorithm: 'AES-GCM-256',
          iv: 'tampered-iv',
          data: 'tampered-ciphertext',
          version: 2,
        } as any;
      }
      return uploadedContainer;
    });

    const update = vi.spyOn(googleDriveService, 'updateJsonFile').mockImplementation(
      async (_id: string, _name: string, container: any) => {
        uploadedContainer = container;
        return { id: 'sync-file' } as any;
      },
    );

    if (mode === 'stale-revision') {
      vi.spyOn(crypto, 'decryptBackupPayload').mockResolvedValue({
        revision: 1,
        accounts: [await db.accounts.get(accountId)],
        transactions: [localTransaction],
        tombstones: [],
        settings: [],
      } as any);
    }

    return update;
  };

  const expectLocalLedgerPreserved = async () => {
    const account = await db.accounts.get(accountId);
    expect(account?.currentBalanceMinor).toBe(1234);
    expect(account?.totalDebitMinor).toBe(1234);
    expect(account?.transactionCount).toBe(1);
    expect(await db.transactions.get(transactionId)).toEqual(
      expect.objectContaining({ id: transactionId, amountMinor: 1234, operationId }),
    );
    expect(await db.transactions.where('operationId').equals(operationId).count()).toBe(1);
  };

  it('recovers the queue item after a readback network failure that occurs after upload', async () => {
    const update = await configureUploadAndFault('readback-network');

    await expect(syncEngine.performFullSync()).rejects.toThrow(/readback network failure/i);

    expect(update).toHaveBeenCalledTimes(1);
    const queueItem = await db.syncQueue.get('p0-b2-sync-queue-item');
    expect(queueItem?.status).toBe('pending');
    expect(queueItem?.retryCount).toBe(1);
    await expectLocalLedgerPreserved();
  });

  it('does not acknowledge an upload when the readback container hash differs', async () => {
    const update = await configureUploadAndFault('container-hash');

    await expect(syncEngine.performFullSync()).rejects.toThrow(/Container Hash Mismatch/);

    expect(update).toHaveBeenCalledTimes(1);
    const queueItem = await db.syncQueue.get('p0-b2-sync-queue-item');
    expect(queueItem?.status).toBe('pending');
    expect(queueItem?.retryCount).toBe(1);
    await expectLocalLedgerPreserved();
  });

  it('does not acknowledge a readback carrying an older revision', async () => {
    const update = await configureUploadAndFault('stale-revision');

    await expect(syncEngine.performFullSync()).rejects.toThrow(/Readback Integrity/);

    expect(update).toHaveBeenCalledTimes(1);
    const queueItem = await db.syncQueue.get('p0-b2-sync-queue-item');
    expect(queueItem?.status).toBe('pending');
    expect(queueItem?.retryCount).toBe(1);
    await expectLocalLedgerPreserved();
  });

  it('moves the queue item to failed at MAX_RETRIES without losing or duplicating local ledger data', async () => {
    const update = await configureUploadAndFault('readback-network', 4);

    await expect(syncEngine.performFullSync()).rejects.toThrow(/readback network failure/i);

    expect(update).toHaveBeenCalledTimes(1);
    const queueItem = await db.syncQueue.get('p0-b2-sync-queue-item');
    expect(queueItem?.status).toBe('failed');
    expect(queueItem?.retryCount).toBe(5);
    await expectLocalLedgerPreserved();
  });
});
