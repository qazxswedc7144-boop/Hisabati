import Dexie from 'dexie';
import { describe, expect, it } from 'vitest';
import 'fake-indexeddb/auto';
import { HisabatiDatabase } from '../database/db';

const baseStores = {
  accounts: 'id, name, phone, archived, createdAt, updatedAt',
  transactions: 'id, accountId, type, date, createdAt, updatedAt',
  settings: 'id, key, updatedAt',
};

const versionFiveStores = {
  ...baseStores,
  transactions: 'id, accountId, type, date, operationId, createdAt, updatedAt, [accountId+date]',
  syncQueue: 'id, entityType, entityId, operation, operationId, status, createdAt',
  syncAuditLogs: 'id, action, timestamp, deviceId, success',
  inAppNotifications: 'id, type, priority, read, createdAt',
};

const versionNineStores = {
  ...versionFiveStores,
  accounts: 'id, name, phone, archived, dueDate, createdAt, updatedAt, [archived+dueDate]',
  inAppNotifications: 'id, type, priority, read, createdAt, idempotencyKey, relatedEntityId, [type+idempotencyKey]',
  debts: 'id, accountId, dueDate, status, [accountId+status], [status+dueDate]',
  trash: 'id, entityType, entityId, deletedAt, expiresAt, deletedBy, status, [entityType+entityId]',
};

const historicalStores = (version: number) => {
  if (version === 1) return baseStores;
  if (version === 5) return versionFiveStores;
  if (version === 9) return versionNineStores;
  if (version === 11) return { ...versionNineStores, pendingSideEffects: 'id, sourceType, sourceId, effectType, createdAt' };
  if (version === 12) return { ...versionNineStores, pendingSideEffects: 'id, sourceType, sourceId, effectType, createdAt' };
  throw new Error('Unsupported historical version: ' + version);
};

const createAndUpgrade = async (version: number, name: string) => {
  const historical = new Dexie(name);
  historical.version(version).stores(historicalStores(version));
  await historical.open();

  const now = new Date().toISOString();
  await historical.table('accounts').put({
    id: 'migration-account',
    name: 'Migration Account',
    currency: 'USD',
    archived: version >= 9 ? 1 : true,
    dueDate: '2027-01-15',
    currentBalance: 12.5,
    currentBalanceMinor: 1250,
    totalDebit: 12.5,
    totalDebitMinor: 1250,
    totalCredit: 0,
    totalCreditMinor: 0,
    transactionCount: 1,
    createdAt: now,
    updatedAt: now,
  });
  await historical.table('transactions').put({
    id: 'migration-transaction',
    accountId: 'migration-account',
    type: 'debit',
    amount: 12.34,
    amountMinor: 1234,
    currency: 'USD',
    date: '2026-12-24',
    operationId: 'migration-operation',
    ...(version >= 10 ? { status: 'posted' } : {}),
    createdAt: now,
    updatedAt: now,
  });
  await historical.table('settings').put({
    id: 'pending_ai_commands',
    key: 'pending_ai_commands',
    value: JSON.stringify({
      'legacy-command-1': {
        id: 'legacy-command-1',
        operationId: 'legacy-operation-1',
        intent: 'CREATE_TRANSACTION',
        payload: { amountMinor: 1234 },
      },
    }),
    updatedAt: now,
  });

  if (version >= 5) {
    await historical.table('inAppNotifications').put({
      id: 'migration-notification',
      type: 'reminder',
      priority: 'normal',
      read: false,
      createdAt: now,
      ...(version >= 9 ? { idempotencyKey: 'existing-notification-key' } : {}),
    });
  }

  if (version >= 9) {
    await historical.table('debts').put({
      id: 'existing-debt',
      accountId: 'migration-account',
      amountMinor: 1250,
      paidMinor: 0,
      remainingMinor: 1250,
      dueDate: '2027-01-15',
      status: 'open',
      createdAt: now,
      updatedAt: now,
    });
    await historical.table('trash').bulkPut([
      {
        id: 'legacy-account-trash',
        entityType: 'account',
        entityId: 'old-account',
        status: version >= 12 ? 'pending' : 'deleted',
        deletedAt: now,
        expiresAt: now,
      },
      {
        id: 'legacy-transaction-trash',
        entityType: 'transaction',
        entityId: 'old-transaction',
        status: version >= 12 ? 'purged' : 'deleted',
        deletedAt: now,
        expiresAt: now,
      },
    ]);
  }

  await historical.close();

  const upgraded = new HisabatiDatabase(name);
  await upgraded.open();
  return upgraded;
};

describe('P0 Batch 2 — Dexie historical migrations to v13', () => {
  it.each([1, 5, 9, 11, 12])('upgrades a historical v%i database without losing ledger data or indexes', async (version) => {
    const name = 'HisabatiMigration_v' + version + '_' + Date.now() + '_' + Math.random().toString(36).slice(2);
    let upgraded: HisabatiDatabase | undefined;

    try {
      upgraded = await createAndUpgrade(version, name);
      expect(upgraded.verno).toBe(13);

      const account = await upgraded.accounts.get('migration-account');
      expect(account?.currentBalanceMinor).toBe(1250);
      expect(account?.totalDebitMinor).toBe(1250);
      expect(account?.transactionCount).toBe(1);
      expect(account?.archived).toBe(1);

      const transaction = await upgraded.transactions.get('migration-transaction');
      expect(transaction?.amountMinor).toBe(1234);
      expect(transaction?.operationId).toBe('migration-operation');
      expect(transaction?.status).toBe('posted');

      expect(await upgraded.transactions.where('[accountId+date]').equals(['migration-account', '2026-12-24']).count()).toBe(1);
      expect(await upgraded.accounts.where('archived').equals(1).count()).toBe(1);

      const command = await upgraded.aiCommands.get('legacy-command-1');
      expect(command?.operationId).toBe('legacy-operation-1');
      expect(command?.status).toBe('PENDING');
      expect(await upgraded.settings.get('pending_ai_commands')).toBeUndefined();

      if (version < 9) {
        const migratedDebt = await upgraded.debts.get('debt_mig_migration-account');
        expect(migratedDebt?.amountMinor).toBe(1250);
      } else {
        expect((await upgraded.debts.get('existing-debt'))?.remainingMinor).toBe(1250);
      }

      if (version >= 5) {
        const notification = await upgraded.inAppNotifications.get('migration-notification');
        expect(notification?.idempotencyKey).toBe(
          version < 9 ? 'legacy_migration-notification' : 'existing-notification-key',
        );
      }

      if (version >= 9) {
        expect((await upgraded.trash.get('legacy-account-trash'))?.status).toBe('pending');
        expect((await upgraded.trash.get('legacy-transaction-trash'))?.status).toBe('purged');
      }
    } finally {
      upgraded?.close();
      await Dexie.delete(name);
    }
  });

  it('preserves records across a close and reopen cycle', async () => {
    const name = 'HisabatiMigration_reopen_' + Date.now() + '_' + Math.random().toString(36).slice(2);
    let first: HisabatiDatabase | undefined;
    let reopened: HisabatiDatabase | undefined;

    try {
      first = new HisabatiDatabase(name);
      await first.open();
      await first.accounts.put({
        id: 'reopen-account',
        name: 'Reopen Account',
        currency: 'USD',
        currentBalanceMinor: 9876,
        currentBalance: 98.76,
        totalDebitMinor: 9876,
        totalDebit: 98.76,
        totalCreditMinor: 0,
        totalCredit: 0,
        transactionCount: 1,
        archived: 0,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      } as any);
      await first.transactions.put({
        id: 'reopen-transaction',
        accountId: 'reopen-account',
        type: 'debit',
        amount: 98.76,
        amountMinor: 9876,
        currency: 'USD',
        date: '2026-12-25',
        operationId: 'reopen-operation',
        status: 'posted',
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      } as any);

      first.close();
      first = undefined;

      reopened = new HisabatiDatabase(name);
      await reopened.open();
      expect((await reopened.accounts.get('reopen-account'))?.currentBalanceMinor).toBe(9876);
      expect((await reopened.transactions.get('reopen-transaction'))?.operationId).toBe('reopen-operation');
    } finally {
      first?.close();
      reopened?.close();
      await Dexie.delete(name);
    }
  });
});
