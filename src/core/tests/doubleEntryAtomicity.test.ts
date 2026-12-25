import { beforeEach, describe, expect, it } from 'vitest';
import 'fake-indexeddb/auto';
import { db } from '../database/db';
import { accountService } from '../services/account.service';
import { tenantService } from '../services/TenantService';
import { transactionEngine } from '../services/transactionEngine.service';
import { useTenantStore } from '@/shared/stores/tenantStore';

describe('P0 Batch 2 — double-entry atomicity', () => {
  let debitAccountA: any;
  let debitAccountB: any;
  let creditAccount: any;
  let yenAccount: any;

  beforeEach(async () => {
    await tenantService.initialize();
    useTenantStore.getState().setContext({
      activeOrganization: { id: 'p0-batch2-ledger', name: 'P0 Batch 2 Ledger' } as any,
    });

    await db.transactions.clear();
    await db.accounts.clear();
    await db.financialAuditLogs.clear();
    await db.pendingSideEffects.clear();
    await db.syncQueue.clear();
    await db.settings.clear();
    await db.settings.put({
      id: 'currency',
      key: 'currency',
      value: 'USD',
      updatedAt: new Date().toISOString(),
    });

    debitAccountA = await accountService.createAccount({
      name: 'Batch 2 Debit A',
      currency: 'USD',
      initialBalance: 0,
      initialBalanceMinor: 0,
    });
    debitAccountB = await accountService.createAccount({
      name: 'Batch 2 Debit B',
      currency: 'USD',
      initialBalance: 0,
      initialBalanceMinor: 0,
    });
    creditAccount = await accountService.createAccount({
      name: 'Batch 2 Credit',
      currency: 'USD',
      initialBalance: 0,
      initialBalanceMinor: 0,
    });
    yenAccount = await accountService.createAccount({
      name: 'Batch 2 YER',
      currency: 'YER',
      initialBalance: 0,
      initialBalanceMinor: 0,
    });
  });

  const leg = (accountId: string, type: 'debit' | 'credit', amountMinor: number) => ({
    accountId,
    type,
    amountMinor,
    amount: amountMinor / 100,
  });

  const balanceSnapshot = async () => {
    const ids = [debitAccountA.id, debitAccountB.id, creditAccount.id, yenAccount.id];
    const accounts = await Promise.all(ids.map((id) => db.accounts.get(id)));
    return accounts.map((account) => ({
      id: account?.id,
      currentBalanceMinor: account?.currentBalanceMinor,
      totalDebitMinor: account?.totalDebitMinor,
      totalCreditMinor: account?.totalCreditMinor,
      transactionCount: account?.transactionCount,
    }));
  };

  it('persists a balanced journal with three parties and updates every balance once', async () => {
    const created = await transactionEngine.createDoubleEntry({
      currency: 'USD',
      operationId: 'p0-b2-three-party',
      date: '2026-12-25',
      entries: [
        leg(debitAccountA.id, 'debit', 6000),
        leg(debitAccountB.id, 'debit', 4000),
        leg(creditAccount.id, 'credit', 10000),
      ],
    } as any);

    expect(created).toHaveLength(3);
    expect(created.every((item) => item.operationId === 'p0-b2-three-party')).toBe(true);
    expect(await db.transactions.where('operationId').equals('p0-b2-three-party').count()).toBe(3);
    expect((await db.accounts.get(debitAccountA.id))?.currentBalanceMinor).toBe(6000);
    expect((await db.accounts.get(debitAccountB.id))?.currentBalanceMinor).toBe(4000);
    expect((await db.accounts.get(creditAccount.id))?.currentBalanceMinor).toBe(-10000);
  });

  it('rolls back every write when a later leg references a missing account', async () => {
    const before = await balanceSnapshot();

    await expect(transactionEngine.createDoubleEntry({
      currency: 'USD',
      operationId: 'p0-b2-missing-third-account',
      entries: [
        leg(debitAccountA.id, 'debit', 6000),
        leg(creditAccount.id, 'credit', 10000),
        leg('account-that-does-not-exist', 'debit', 4000),
      ],
    } as any)).rejects.toThrow(/غير موجود/);

    expect(await db.transactions.count()).toBe(0);
    expect(await balanceSnapshot()).toEqual(before);
    expect(await db.financialAuditLogs.count()).toBe(0);
  });

  it('rolls back earlier legs when a later account currency does not match the journal', async () => {
    const before = await balanceSnapshot();

    await expect(transactionEngine.createDoubleEntry({
      currency: 'USD',
      operationId: 'p0-b2-currency-mismatch',
      entries: [
        leg(debitAccountA.id, 'debit', 5000),
        leg(yenAccount.id, 'credit', 10000),
        leg(debitAccountB.id, 'debit', 5000),
      ],
    } as any)).rejects.toThrow(/عملة القيد/);

    expect(await db.transactions.count()).toBe(0);
    expect(await balanceSnapshot()).toEqual(before);
    expect(await db.financialAuditLogs.count()).toBe(0);
  });

  it('returns the original journal on an identical operationId retry without changing balances', async () => {
    const dto = {
      currency: 'USD',
      operationId: 'p0-b2-identical-retry',
      entries: [
        leg(debitAccountA.id, 'debit', 6000),
        leg(debitAccountB.id, 'debit', 4000),
        leg(creditAccount.id, 'credit', 10000),
      ],
    } as any;

    const first = await transactionEngine.createDoubleEntry(dto);
    const balancesAfterFirst = await balanceSnapshot();
    const second = await transactionEngine.createDoubleEntry(dto);

    expect(second.map((item) => item.id).sort()).toEqual(first.map((item) => item.id).sort());
    expect(await db.transactions.where('operationId').equals('p0-b2-identical-retry').count()).toBe(3);
    expect(await balanceSnapshot()).toEqual(balancesAfterFirst);
  });

  it('rejects reusing an operationId for a different journal with the same leg count and debit total', async () => {
    const operationId = 'p0-b2-conflicting-journal';
    await transactionEngine.createDoubleEntry({
      currency: 'USD',
      operationId,
      entries: [
        leg(debitAccountA.id, 'debit', 6000),
        leg(debitAccountB.id, 'debit', 4000),
        leg(creditAccount.id, 'credit', 10000),
      ],
    } as any);

    await expect(transactionEngine.createDoubleEntry({
      currency: 'USD',
      operationId,
      entries: [
        leg(debitAccountA.id, 'debit', 5000),
        leg(debitAccountB.id, 'debit', 5000),
        leg(creditAccount.id, 'credit', 10000),
      ],
    } as any)).rejects.toThrow(/operationId/);

    expect(await db.transactions.where('operationId').equals(operationId).count()).toBe(3);
  });
});
