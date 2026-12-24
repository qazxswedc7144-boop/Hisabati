import 'fake-indexeddb/auto';
import { db } from '../database/db';
import { accountService } from '../services/account.service';
import { rbacGuard } from '../services/rbac/RBACGuard.service';
import { transactionEngine } from '../services/transactionEngine.service';

export class High02RbacLedgerTestSuite {
  static async runAll(): Promise<{
    total: number;
    passed: number;
    failed: number;
    results: Array<{ title: string; passed: boolean; error?: string }>;
  }> {
    const results: Array<{ title: string; passed: boolean; error?: string }> = [];
    const originalActor = rbacGuard.getActiveActor();
    const suffix = `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const ownerActor = {
      id: `high02-owner-${suffix}`,
      name: 'HIGH-02 Test Owner',
      role: 'owner' as const,
      email: 'high02-owner@hisabati.test',
    };
    const accountantActor = {
      id: `high02-accountant-${suffix}`,
      name: 'HIGH-02 Test Accountant',
      role: 'accountant' as const,
      email: 'high02-accountant@hisabati.test',
    };
    const viewerActor = {
      id: `high02-viewer-${suffix}`,
      name: 'HIGH-02 Test Viewer',
      role: 'viewer' as const,
      email: 'high02-viewer@hisabati.test',
    };

    const accountIds: string[] = [];
    const transactionIds: string[] = [];
    const doubleEntryOperationId = `high02-journal-${suffix}`;

    try {
      rbacGuard.setActiveActor(ownerActor);
      const accountOne = await accountService.createAccount({
        name: `HIGH02 Ledger A ${suffix}`,
        category: 'customer',
        currency: 'YER',
      });
      accountIds.push(accountOne.id);

      const accountTwo = await accountService.createAccount({
        name: `HIGH02 Ledger B ${suffix}`,
        category: 'customer',
        currency: 'YER',
      });
      accountIds.push(accountTwo.id);

      const now = new Date().toISOString();
      const draftId = `high02-draft-${suffix}`;
      transactionIds.push(draftId);
      await db.transactions.add({
        id: draftId,
        accountId: accountOne.id,
        type: 'debit',
        amount: 125,
        amountMinor: 12500,
        currency: 'YER',
        date: now.slice(0, 10),
        note: 'HIGH-02 posting permission regression',
        operationId: `high02-post-${suffix}`,
        status: 'draft',
        createdAt: now,
        updatedAt: now,
      });

      rbacGuard.setActiveActor(viewerActor);
      let postDenied = false;
      try {
        await transactionEngine.postTransaction(draftId);
      } catch (error: any) {
        postDenied = error?.name === 'RBACUnauthorizedError';
      }
      if (!postDenied) {
        throw new Error('Viewer was not denied permission to post a draft transaction.');
      }
      const unchangedDraft = await db.transactions.get(draftId);
      if (unchangedDraft?.status !== 'draft') {
        throw new Error('Denied viewer post attempt changed the draft transaction status.');
      }

      const beforeDoubleEntryCount = await db.transactions.count();
      let doubleEntryDenied = false;
      try {
        await transactionEngine.createDoubleEntry({
          currency: 'YER',
          date: now.slice(0, 10),
          operationId: doubleEntryOperationId,
          entries: [
            { accountId: accountOne.id, type: 'debit', amount: 75, amountMinor: 7500 },
            { accountId: accountTwo.id, type: 'credit', amount: 75, amountMinor: 7500 },
          ],
        });
      } catch (error: any) {
        doubleEntryDenied = error?.name === 'RBACUnauthorizedError';
      }
      if (!doubleEntryDenied) {
        throw new Error('Viewer was not denied permission to create a double-entry journal.');
      }
      const afterDoubleEntryCount = await db.transactions.count();
      if (afterDoubleEntryCount !== beforeDoubleEntryCount) {
        throw new Error('Denied viewer double-entry attempt inserted transaction records.');
      }

      rbacGuard.setActiveActor(accountantActor);
      const posted = await transactionEngine.postTransaction(draftId);
      if (posted.status !== 'posted') {
        throw new Error('Authorized accountant could not post the draft transaction.');
      }

      const createdEntries = await transactionEngine.createDoubleEntry({
        currency: 'YER',
        date: now.slice(0, 10),
        operationId: doubleEntryOperationId,
        entries: [
          { accountId: accountOne.id, type: 'debit', amount: 75, amountMinor: 7500 },
          { accountId: accountTwo.id, type: 'credit', amount: 75, amountMinor: 7500 },
        ],
      });
      if (createdEntries.length !== 2) {
        throw new Error(`Authorized accountant created ${createdEntries.length} journal legs; expected 2.`);
      }
      transactionIds.push(...createdEntries.map((entry) => entry.id));

      results.push({
        title: 'HIGH-02: viewer denied posting and double-entry creation; accountant allowed both operations',
        passed: true,
      });
    } catch (error: unknown) {
      results.push({
        title: 'HIGH-02: viewer denied posting and double-entry creation; accountant allowed both operations',
        passed: false,
        error: error instanceof Error ? error.message : String(error),
      });
    } finally {
      rbacGuard.setActiveActor(originalActor);
      try {
        const cleanupEntityIds = [...accountIds, ...transactionIds];
        for (const id of transactionIds) {
          await db.transactions.delete(id);
        }
        await db.transactions.where('operationId').equals(doubleEntryOperationId).delete();
        for (const id of cleanupEntityIds) {
          await db.syncQueue.where('entityId').equals(id).delete();
          await db.pendingSideEffects.where('sourceId').equals(id).delete();
          await db.financialAuditLogs.where('targetId').equals(id).delete();
        }
        const testActorIds = new Set([ownerActor.id, accountantActor.id, viewerActor.id]);
        const auditEntries = await db.auditTrail.toArray();
        await db.auditTrail.bulkDelete(
          auditEntries.filter((entry) => testActorIds.has(entry.actor.id)).map((entry) => entry.id)
        );
        for (const id of accountIds) {
          await db.accounts.delete(id);
        }
      } catch (cleanupError) {
        console.error('[HIGH-02] Test cleanup failed:', cleanupError);
      }
    }

    const passed = results.filter((result) => result.passed).length;
    return { total: results.length, passed, failed: results.length - passed, results };
  }
}
