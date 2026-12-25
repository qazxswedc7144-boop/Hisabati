import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { db } from '../database/db';
import { rbacGuard } from '../services/rbac/RBACGuard.service';
import { transactionEngine } from '../services/transactionEngine.service';
import { tenantService } from '../services/TenantService';
import { useTenantStore } from '@/shared/stores/tenantStore';

const CONFLICT_MESSAGE = 'الرقم المرجعي operationId مستخدم لقيد مزدوج مختلف';
const ACCOUNT_IDS = ['idem-account-a', 'idem-account-b', 'idem-account-c', 'idem-account-d', 'idem-account-e'];

const accountRecord = (id: string) => ({
  id,
  name: id,
  category: 'customer' as const,
  currency: 'YER' as const,
  currentBalance: 0,
  currentBalanceMinor: 0,
  totalDebit: 0,
  totalDebitMinor: 0,
  totalCredit: 0,
  totalCreditMinor: 0,
  transactionCount: 0,
  archived: 0 as const,
  createdAt: new Date().toISOString(),
  updatedAt: new Date().toISOString(),
});

describe('createDoubleEntry operationId fingerprint guard', () => {
  const originalActor = rbacGuard.getActiveActor();
  const testActor = {
    id: 'double-entry-idempotency-test-owner',
    name: 'Idempotency Test Owner',
    role: 'owner' as const,
    email: 'idempotency-owner@hisabati.test',
  };

  beforeEach(async () => {
    await tenantService.initialize();
    useTenantStore.getState().setContext({
      activeOrganization: { id: 'local-test', name: 'Local Test Org' } as any,
    });
    await Promise.all([
      db.transactions.clear(),
      db.accounts.clear(),
      db.financialAuditLogs.clear(),
      db.syncQueue.clear(),
      db.pendingSideEffects.clear(),
      db.settings.clear(),
    ]);
    await db.settings.put({
      id: 'currency',
      key: 'currency',
      value: 'YER',
      updatedAt: new Date().toISOString(),
    });
    await db.accounts.bulkAdd(ACCOUNT_IDS.map(accountRecord));
    rbacGuard.setActiveActor(testActor);
    (transactionEngine as any).inFlightPromises.clear();
  });

  afterEach(async () => {
    rbacGuard.setActiveActor(originalActor);
    (transactionEngine as any).inFlightPromises.clear();
  });

  const balancedTwoLegJournal = (operationId: string, overrides: Record<string, unknown> = {}) => ({
    operationId,
    currency: 'YER' as const,
    date: '2026-12-24',
    entries: [
      { accountId: ACCOUNT_IDS[0], type: 'debit' as const, amountMinor: 1000 },
      { accountId: ACCOUNT_IDS[1], type: 'credit' as const, amountMinor: 1000 },
    ],
    ...overrides,
  });

  it('returns the original transactions for an identical retry in the same leg order', async () => {
    const operationId = 'idem-same-order';
    const first = await transactionEngine.createDoubleEntry(balancedTwoLegJournal(operationId));
    const retry = await transactionEngine.createDoubleEntry(balancedTwoLegJournal(operationId));

    expect(retry.map((transaction) => transaction.id).sort()).toEqual(
      first.map((transaction) => transaction.id).sort(),
    );
    expect(await db.transactions.where('operationId').equals(operationId).count()).toBe(2);
  });

  it('accepts an identical retry when the requested legs are reordered', async () => {
    const operationId = 'idem-reordered';
    const original = balancedTwoLegJournal(operationId);
    const first = await transactionEngine.createDoubleEntry(original);
    const retry = await transactionEngine.createDoubleEntry({
      ...original,
      entries: [...original.entries].reverse(),
    });

    expect(retry.map((transaction) => transaction.id).sort()).toEqual(
      first.map((transaction) => transaction.id).sort(),
    );
    expect(await db.transactions.where('operationId').equals(operationId).count()).toBe(2);
  });

  it('rejects a changed amount distribution with the same debit total and leaves balances unchanged', async () => {
    const operationId = 'idem-distribution';
    const originalEntries = [
      { accountId: ACCOUNT_IDS[0], type: 'debit' as const, amountMinor: 6000 },
      { accountId: ACCOUNT_IDS[1], type: 'debit' as const, amountMinor: 4000 },
      { accountId: ACCOUNT_IDS[2], type: 'credit' as const, amountMinor: 6000 },
      { accountId: ACCOUNT_IDS[3], type: 'credit' as const, amountMinor: 4000 },
    ];
    await transactionEngine.createDoubleEntry({
      operationId,
      currency: 'YER',
      date: '2026-12-24',
      entries: originalEntries,
    });
    const balancesBefore = await db.accounts.bulkGet(ACCOUNT_IDS);
    const countBefore = await db.transactions.where('operationId').equals(operationId).count();

    await expect(transactionEngine.createDoubleEntry({
      operationId,
      currency: 'YER',
      date: '2026-12-24',
      entries: [
        { accountId: ACCOUNT_IDS[0], type: 'debit', amountMinor: 5000 },
        { accountId: ACCOUNT_IDS[1], type: 'debit', amountMinor: 5000 },
        { accountId: ACCOUNT_IDS[2], type: 'credit', amountMinor: 5000 },
        { accountId: ACCOUNT_IDS[3], type: 'credit', amountMinor: 5000 },
      ],
    })).rejects.toThrow(CONFLICT_MESSAGE);

    expect(await db.transactions.where('operationId').equals(operationId).count()).toBe(countBefore);
    expect((await db.accounts.bulkGet(ACCOUNT_IDS)).map((account) => account?.currentBalanceMinor)).toEqual(
      balancesBefore.map((account) => account?.currentBalanceMinor),
    );
  });

  it('rejects reuse of an operationId with a different accountId', async () => {
    const operationId = 'idem-account';
    await transactionEngine.createDoubleEntry(balancedTwoLegJournal(operationId));
    await expect(transactionEngine.createDoubleEntry({
      ...balancedTwoLegJournal(operationId),
      entries: [
        { accountId: ACCOUNT_IDS[4], type: 'debit', amountMinor: 1000 },
        { accountId: ACCOUNT_IDS[1], type: 'credit', amountMinor: 1000 },
      ],
    })).rejects.toThrow(CONFLICT_MESSAGE);
  });

  it('rejects reuse of an operationId with different leg types', async () => {
    const operationId = 'idem-type';
    const entries = [
      { accountId: ACCOUNT_IDS[0], type: 'debit' as const, amountMinor: 1000 },
      { accountId: ACCOUNT_IDS[1], type: 'debit' as const, amountMinor: 1000 },
      { accountId: ACCOUNT_IDS[2], type: 'credit' as const, amountMinor: 1000 },
      { accountId: ACCOUNT_IDS[3], type: 'credit' as const, amountMinor: 1000 },
    ];
    await transactionEngine.createDoubleEntry({
      operationId,
      currency: 'YER',
      date: '2026-12-24',
      entries,
    });

    await expect(transactionEngine.createDoubleEntry({
      operationId,
      currency: 'YER',
      date: '2026-12-24',
      entries: [
        { accountId: ACCOUNT_IDS[0], type: 'credit', amountMinor: 1000 },
        { accountId: ACCOUNT_IDS[1], type: 'debit', amountMinor: 1000 },
        { accountId: ACCOUNT_IDS[2], type: 'debit', amountMinor: 1000 },
        { accountId: ACCOUNT_IDS[3], type: 'credit', amountMinor: 1000 },
      ],
    })).rejects.toThrow(CONFLICT_MESSAGE);
  });

  it('rejects reuse of an operationId with a different currency', async () => {
    const operationId = 'idem-currency';
    await transactionEngine.createDoubleEntry(balancedTwoLegJournal(operationId));
    await expect(transactionEngine.createDoubleEntry({
      ...balancedTwoLegJournal(operationId),
      currency: 'USD',
    })).rejects.toThrow(CONFLICT_MESSAGE);
  });

  it('rejects reuse of an operationId with a different date', async () => {
    const operationId = 'idem-date';
    await transactionEngine.createDoubleEntry(balancedTwoLegJournal(operationId));
    await expect(transactionEngine.createDoubleEntry({
      ...balancedTwoLegJournal(operationId),
      date: '2026-12-25',
    })).rejects.toThrow(CONFLICT_MESSAGE);
  });

  it('uses the same resolved currency and date defaults on retry', async () => {
    const operationId = 'idem-defaults';
    const request = {
      operationId,
      entries: [
        { accountId: ACCOUNT_IDS[0], type: 'debit' as const, amountMinor: 1000 },
        { accountId: ACCOUNT_IDS[1], type: 'credit' as const, amountMinor: 1000 },
      ],
    };
    const first = await transactionEngine.createDoubleEntry(request);
    const retry = await transactionEngine.createDoubleEntry(request);

    expect(retry.map((transaction) => transaction.id).sort()).toEqual(
      first.map((transaction) => transaction.id).sort(),
    );
    expect(first.every((transaction) => transaction.currency === 'YER')).toBe(true);
    expect(first.every((transaction) => transaction.date === new Date().toISOString().split('T')[0])).toBe(true);
    expect(await db.transactions.where('operationId').equals(operationId).count()).toBe(2);
  });
});
