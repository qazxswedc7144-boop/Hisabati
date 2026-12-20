import 'fake-indexeddb/auto';
import { db } from '../database/db';
import { syncEngine } from '../services/syncEngine.service';
import { googleDriveService } from '../services/googleDrive.service';
import { tenantService } from '../services/TenantService';
import { DATABASE_SCHEMA_VERSION } from '../database/schemaVersion';
import { FinancialTransactionEngine } from '../services/transactionEngine.service';
import { PendingSideEffectsWorker } from '../services/pendingSideEffects.worker';
import { AccountService } from '../services/account.service';

interface SyncQueueAtomicityResult {
  id: string;
  passed: boolean;
  message: string;
}

export class SyncQueueAtomicityTestSuite {
  static async runAll(): Promise<{
    total: number;
    passed: number;
    failed: number;
    results: SyncQueueAtomicityResult[];
  }> {
    const results: SyncQueueAtomicityResult[] = [];
    const testOperationIds = new Set<string>();
    const originalIsConnected = googleDriveService.isConnected.bind(googleDriveService);
    const prefix = `e2_atomic_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;

    const runTest = async (id: string, testFn: () => Promise<void>) => {
      try {
        await testFn();
        results.push({ id, passed: true, message: 'PASS' });
      } catch (error: any) {
        results.push({ id, passed: false, message: error?.message || String(error) });
      }
    };

    try {
      await tenantService.switchToLocalMode();
      // Prevent best-effort network sync from mutating queue rows during assertions.
      googleDriveService.isConnected = () => false;

      // T-S1: Sequential duplicate operationId returns the persisted queue item.
      await runTest('T-S1', async () => {
        const operationId = `${prefix}_sequential`;
        testOperationIds.add(operationId);
        const first = await syncEngine.enqueueMutation(
          'transaction', 'trx_e2_sequential', 'CREATE', { marker: 'first' }, operationId
        );

        const second = await syncEngine.enqueueMutation(
          'transaction', 'trx_e2_sequential', 'CREATE', { marker: 'second' }, operationId
        );

        const count = await db.syncQueue.where('operationId').equals(operationId).count();
        if (count !== 1) throw new Error(`Expected one queue row; found ${count}`);
        if (second.id !== first.id) throw new Error('Second call did not return the existing queue row');
        if (second.payload?.marker !== 'first') throw new Error('Existing row was replaced or mutated');
      });

      // T-S2: Concurrent duplicate operationId calls are serialized atomically.
      await runTest('T-S2', async () => {
        const operationId = `${prefix}_concurrent`;
        testOperationIds.add(operationId);
        const [first, second] = await Promise.all([
          syncEngine.enqueueMutation('transaction', 'trx_e2_concurrent', 'CREATE', { call: 1 }, operationId),
          syncEngine.enqueueMutation('transaction', 'trx_e2_concurrent', 'CREATE', { call: 2 }, operationId),
        ]);

        const rows = await db.syncQueue.where('operationId').equals(operationId).toArray();
        if (rows.length !== 1) throw new Error(`Expected one concurrent row; found ${rows.length}`);
        if (first.id !== second.id || first.id !== rows[0].id) {
          throw new Error('Concurrent calls did not resolve to the same persisted row');
        }
      });

      // T-S3: Distinct operationIds must not be treated as duplicates.
      await runTest('T-S3', async () => {
        const firstOpId = `${prefix}_distinct_a`;
        const secondOpId = `${prefix}_distinct_b`;
        testOperationIds.add(firstOpId);
        testOperationIds.add(secondOpId);
        const [first, second] = await Promise.all([
          syncEngine.enqueueMutation('transaction', 'trx_e2_distinct_a', 'CREATE', undefined, firstOpId),
          syncEngine.enqueueMutation('transaction', 'trx_e2_distinct_b', 'CREATE', undefined, secondOpId),
        ]);

        const firstCount = await db.syncQueue.where('operationId').equals(firstOpId).count();
        const secondCount = await db.syncQueue.where('operationId').equals(secondOpId).count();
        if (firstCount !== 1 || secondCount !== 1) {
          throw new Error(`Distinct operationIds were not both stored (a=${firstCount}, b=${secondCount})`);
        }
        if (first.id === second.id) throw new Error('Distinct operations unexpectedly share a queue row');
      });

      // T-S4: v14 is active with durable AI commands; syncQueue.operationId remains non-unique.
      await runTest('T-S4', async () => {
        if (DATABASE_SCHEMA_VERSION !== 14 || db.verno !== DATABASE_SCHEMA_VERSION) {
          throw new Error(`Expected Dexie v14 to match DATABASE_SCHEMA_VERSION; found db=${db.verno}, constant=${DATABASE_SCHEMA_VERSION}`);
        }
        const operationIdIndex = db.syncQueue.schema.indexes.find(index => index.name === 'operationId');
        if (!operationIdIndex) throw new Error('syncQueue.operationId index is missing');
        if (operationIdIndex.unique) throw new Error('syncQueue.operationId must remain non-unique; no unique index was authorized in ROUND 2-E.2');
      });

      // T-S6: A failed sync enqueue must be preserved in the durable pending-side-effects outbox.
      await runTest('T-S6', async () => {
        const entityId = `${prefix}_fallback_transaction`;
        const originalEnqueue = syncEngine.enqueueMutation;
        const engine = new FinancialTransactionEngine();
        try {
          (syncEngine as any).enqueueMutation = async () => {
            throw new Error('simulated sync queue failure');
          };

          await (engine as any).enqueueSyncMutation(
            'transaction',
            entityId,
            'CREATE',
            { marker: 'durable-fallback' },
            `${prefix}_fallback_operation`
          );

          const fallback = await db.pendingSideEffects
            .where('sourceId')
            .equals(entityId)
            .first();

          if (!fallback) throw new Error('Expected a durable pending side effect after enqueue failure');
          if (fallback.effectType !== 'SYNC_ENQUEUE') throw new Error('Unexpected fallback effect type');
          if (fallback.lastError !== 'simulated sync queue failure') {
            throw new Error(`Expected original enqueue error to be retained, got: ${fallback.lastError}`);
          }
          if (fallback.payload?.action !== 'CREATE') throw new Error('Fallback action was not retained');
          if (fallback.payload?.trx?.marker !== 'durable-fallback') throw new Error('Fallback transaction payload was not retained');
        } finally {
          (syncEngine as any).enqueueMutation = originalEnqueue;
          await db.pendingSideEffects.where('sourceId').equals(entityId).delete();
        }
      });

      // T-S7: Repeated failures retain the durable side effect and schedule a retry.
      await runTest('T-S7', async () => {
        const id = `${prefix}_retry_forever`;
        const originalEnqueue = syncEngine.enqueueMutation;
        const worker = new PendingSideEffectsWorker();
        await db.pendingSideEffects.put({
          id,
          sourceType: 'transaction',
          sourceId: `${prefix}_retry_transaction`,
          effectType: 'SYNC_ENQUEUE',
          payload: { action: 'CREATE', trx: { id: `${prefix}_retry_transaction` }, operationId: `${prefix}_retry_op` },
          createdAt: new Date().toISOString(),
          retries: 5,
          lastError: 'previous failure',
        });
        try {
          (syncEngine as any).enqueueMutation = async () => {
            throw new Error('still offline');
          };
          await worker.processPendingSideEffects();
          const retained = await db.pendingSideEffects.get(id);
          if (!retained) throw new Error('T-S7 failed: side effect was discarded after five retries');
          if (retained.retries !== 6) throw new Error(`T-S7 failed: expected retry 6, got ${retained.retries}`);
          if (retained.lastError !== 'still offline') throw new Error('T-S7 failed: latest error was not retained');
          if (!retained.nextAttemptAt || Date.parse(retained.nextAttemptAt) <= Date.now()) {
            throw new Error('T-S7 failed: next retry was not scheduled in the future');
          }
          if (!(worker as any).retryTimer) {
            throw new Error('T-S7 failed: worker did not schedule an in-session retry timer');
          }
        } finally {
          (syncEngine as any).enqueueMutation = originalEnqueue;
          await db.pendingSideEffects.delete(id);
        }
      });

      // T-S9: Account enqueue failures must be retained in the durable outbox.
      await runTest('T-S9', async () => {
        const entityId = `${prefix}_fallback_account`;
        const operationId = `${prefix}_fallback_account_op`;
        const originalEnqueue = syncEngine.enqueueMutation;
        try {
          (syncEngine as any).enqueueMutation = async () => {
            throw new Error('simulated account sync failure');
          };
          await (new AccountService() as any).enqueueSyncMutation(
            'account',
            entityId,
            'UPDATE',
            { archived: 1 },
            operationId
          );
          const fallback = await db.pendingSideEffects
            .where('sourceId')
            .equals(entityId)
            .first();
          if (!fallback) throw new Error('Account sync intent was not persisted');
          if (fallback.sourceType !== 'account' || fallback.effectType !== 'SYNC_ENQUEUE') {
            throw new Error('Unexpected account outbox record');
          }
          if (fallback.payload?.operationId !== operationId || fallback.payload?.action !== 'UPDATE') {
            throw new Error('Account outbox payload did not preserve operation identity');
          }
        } finally {
          (syncEngine as any).enqueueMutation = originalEnqueue;
          await db.pendingSideEffects.where('sourceId').equals(entityId).delete();
        }
      });

      // T-S8: Recovery must use the separately persisted operationId when entity payload lacks it.
      await runTest('T-S8', async () => {
        const id = `${prefix}_explicit_operation_id`;
        const sourceId = `${prefix}_explicit_operation_source`;
        const expectedOperationId = `${prefix}_explicit_operation_key`;
        const originalEnqueue = syncEngine.enqueueMutation;
        let capturedOperationId: string | undefined;
        await db.pendingSideEffects.put({
          id,
          sourceType: 'transaction',
          sourceId,
          effectType: 'SYNC_ENQUEUE',
          payload: { action: 'CREATE', trx: { marker: 'payload-without-operation-id' }, operationId: expectedOperationId },
          createdAt: new Date().toISOString(),
          retries: 0,
        });
        try {
          (syncEngine as any).enqueueMutation = async (
            _entityType: string,
            _entityId: string,
            _operation: string,
            _payload: unknown,
            operationId: string
          ) => {
            capturedOperationId = operationId;
          };
          const processed = await new PendingSideEffectsWorker().processPendingSideEffects();
          if (processed !== 1) throw new Error(`T-S8 failed: expected one recovered side effect, got ${processed}`);
          if (capturedOperationId !== expectedOperationId) {
            throw new Error(`T-S8 failed: expected persisted operationId ${expectedOperationId}, got ${capturedOperationId}`);
          }
          if (await db.pendingSideEffects.get(id)) {
            throw new Error('T-S8 failed: successfully enqueued side effect was not removed');
          }
        } finally {
          (syncEngine as any).enqueueMutation = originalEnqueue;
          await db.pendingSideEffects.delete(id);
        }
      });

      // T-S5: Pre-existing pending/processing rows are retained and no new row is added.
      await runTest('T-S5', async () => {
        const operationId = `${prefix}_existing_active`;
        testOperationIds.add(operationId);
        const pendingId = `${prefix}_pending`;
        const processingId = `${prefix}_processing`;

        await db.syncQueue.bulkAdd([
          {
            id: pendingId,
            entityType: 'transaction',
            entityId: 'trx_e2_existing_pending',
            operation: 'CREATE',
            operationId,
            payload: { marker: 'pending-before-call' },
            createdAt: new Date().toISOString(),
            retryCount: 0,
            status: 'pending',
          },
          {
            id: processingId,
            entityType: 'transaction',
            entityId: 'trx_e2_existing_processing',
            operation: 'UPDATE',
            operationId,
            payload: { marker: 'processing-before-call' },
            createdAt: new Date().toISOString(),
            retryCount: 1,
            status: 'processing',
          },
        ]);

        const returned = await syncEngine.enqueueMutation(
          'transaction', 'trx_e2_should_not_be_added', 'CREATE', { marker: 'new' }, operationId
        );
        const rows = await db.syncQueue.where('operationId').equals(operationId).toArray();

        if (rows.length !== 2) throw new Error(`Expected both existing rows to remain; found ${rows.length}`);
        if (!rows.some(row => row.id === pendingId && row.status === 'pending')) {
          throw new Error('Existing pending row was removed or changed');
        }
        if (!rows.some(row => row.id === processingId && row.status === 'processing')) {
          throw new Error('Existing processing row was removed or changed');
        }
        if (returned.id !== pendingId && returned.id !== processingId) {
          throw new Error('Call did not return one of the existing active rows');
        }
      });
    } finally {
      googleDriveService.isConnected = originalIsConnected;
      for (const operationId of testOperationIds) {
        await db.syncQueue.where('operationId').equals(operationId).delete();
      }
    }

    const passed = results.filter(result => result.passed).length;
    return {
      total: results.length,
      passed,
      failed: results.length - passed,
      results,
    };
  }
}
