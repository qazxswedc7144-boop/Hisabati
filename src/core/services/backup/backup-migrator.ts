/**
 * CHANGELOG
 * - 1.7: Added migrateBackupV3ToV4 for Schema V4 support.
 * - 2.0: BK-MIG-03: Removed all 'any' types, introduced strict typing (BackupPayload, BackupMetadata) and runtime validation for unknown inputs.
 */

import {
  DATABASE_SCHEMA_VERSION,
  BACKUP_SCHEMA_VERSION,
  FINANCIAL_FORMAT_VERSION,
} from '../../database/schemaVersion';
import { BackupPayload, BackupMetadata } from '@/shared/types';
import { Account, Transaction, SettingsEntry, CurrencyCode } from '@/shared/types';
import { decimalToMinor, minorToDecimal } from '../../money/converter';
import { getReversalPairIntegrityIssues } from '../../utils/financial';

/**
 * Extracts and resolves the backup schema version from metadata.
 */
export function getBackupSchemaVersion(metadata: unknown): number {
  if (!metadata || typeof metadata !== 'object') {
    return 1;
  }
  const meta = metadata as Record<string, unknown>;

  if (
    typeof meta.backupSchemaVersion === 'number' &&
    Number.isInteger(meta.backupSchemaVersion)
  ) {
    return meta.backupSchemaVersion;
  }

  if (
    typeof meta.schemaVersion === 'number' &&
    Number.isInteger(meta.schemaVersion)
  ) {
    return meta.schemaVersion;
  }

  return 1;
}

export function migrateBackupV1ToV2(payload: unknown): BackupPayload {
  if (!payload || typeof payload !== 'object') {
    throw new Error('هيكل ملف النسخة الاحتياطية غير صالح (Invalid Payload)');
  }
  const p = payload as Record<string, unknown>;
  if (!p.metadata || typeof p.metadata !== 'object') {
    throw new Error('بيانات النسخة الاحتياطية الوصفية غير موجودة (Metadata Missing)');
  }

  const migrated = structuredClone(payload) as BackupPayload;
  
  if (Array.isArray(migrated.accounts)) {
    migrated.accounts = migrated.accounts.map((a) => ({
      ...a,
      archived: a.archived ? 1 : 0,
    }));
  }

  migrated.metadata.backupSchemaVersion = 2;
  migrated.metadata.schemaVersion = 2;

  return migrated;
}

export function migrateBackupV2ToV3(payload: unknown): BackupPayload {
  if (!payload || typeof payload !== 'object') {
    throw new Error('هيكل ملف النسخة الاحتياطية غير صالح (Invalid Payload)');
  }
  const p = payload as Record<string, unknown>;
  if (!p.metadata || typeof p.metadata !== 'object') {
    throw new Error('بيانات النسخة الاحتياطية الوصفية غير موجودة (Metadata Missing)');
  }

  const migrated = structuredClone(payload) as BackupPayload;

  if (Array.isArray(migrated.accounts)) {
    migrated.accounts = migrated.accounts.map((a) => ({
      ...a,
      archived: a.archived ? 1 : 0,
    }));
  }

  migrated.metadata.backupSchemaVersion = 3;

  migrated.metadata.databaseSchemaVersion =
    typeof migrated.metadata.databaseSchemaVersion === 'number' &&
    Number.isInteger(migrated.metadata.databaseSchemaVersion)
      ? migrated.metadata.databaseSchemaVersion
      : 6;

  migrated.metadata.financialFormatVersion =
    typeof migrated.metadata.financialFormatVersion === 'number' &&
    Number.isInteger(migrated.metadata.financialFormatVersion)
      ? migrated.metadata.financialFormatVersion
      : FINANCIAL_FORMAT_VERSION;

  migrated.metadata.schemaVersion = 3;

  return migrated;
}

export function migrateBackupV3ToV4(payload: unknown): BackupPayload {
  if (!payload || typeof payload !== 'object') {
    throw new Error('هيكل ملف النسخة الاحتياطية غير صالح (Invalid Payload)');
  }
  const p = payload as Record<string, unknown>;
  if (!p.metadata || typeof p.metadata !== 'object') {
    throw new Error('بيانات النسخة الاحتياطية الوصفية غير موجودة (Metadata Missing)');
  }

  const migrated = structuredClone(payload) as BackupPayload;

  if (Array.isArray(migrated.accounts)) {
    migrated.accounts = migrated.accounts.map((a) => ({
      ...a,
      archived: a.archived ? 1 : 0,
    }));
  }

  migrated.metadata.backupSchemaVersion = 4;
  migrated.metadata.schemaVersion = 4;
  
  if (migrated.metadata.databaseSchemaVersion === undefined || migrated.metadata.databaseSchemaVersion < 8) {
    migrated.metadata.databaseSchemaVersion = DATABASE_SCHEMA_VERSION;
  }

  return migrated;
}

export function migrateBackupV4ToV5(payload: unknown): BackupPayload {
  if (!payload || typeof payload !== 'object') {
    throw new Error('هيكل ملف النسخة الاحتياطية غير صالح (Invalid Payload)');
  }
  const p = payload as Record<string, unknown>;
  if (!p.metadata || typeof p.metadata !== 'object') {
    throw new Error('بيانات النسخة الاحتياطية الوصفية غير موجودة (Metadata Missing)');
  }

  const migrated = structuredClone(payload) as BackupPayload;
  
  if (Array.isArray(migrated.accounts)) {
    migrated.accounts = migrated.accounts.map((a) => ({
      ...a,
      archived: a.archived ? 1 : 0,
    }));
  }

  const now = new Date().toISOString();
  const debts: Array<Record<string, unknown>> = migrated.debts ?? [];
  const accounts = migrated.accounts ?? [];

  for (const acc of accounts) {
    const dueDate = (acc as unknown as Record<string, unknown>).dueDate as string | undefined;
    const amountMinor = acc.currentBalanceMinor;
    if (dueDate && typeof amountMinor === 'number' && amountMinor > 0) {
      const exists = debts.some((d) => d.accountId === acc.id);
      if (!exists) {
        debts.push({
          id: 'debt_mig_' + acc.id,
          accountId: acc.id,
          amountMinor,
          paidMinor: 0,
          remainingMinor: amountMinor,
          dueDate,
          status: 'open',
          createdAt: now,
          updatedAt: now,
        });
      }
    }
  }

  migrated.debts = debts;
  migrated.metadata.backupSchemaVersion = 5;
  migrated.metadata.schemaVersion = 5;
  migrated.metadata.databaseSchemaVersion = DATABASE_SCHEMA_VERSION;

  return migrated;
}

export function migrateBackupV5ToV6(payload: unknown): BackupPayload {
  if (!payload || typeof payload !== 'object') {
    throw new Error('هيكل ملف النسخة الاحتياطية غير صالح (Invalid Payload)');
  }
  const p = payload as Record<string, unknown>;
  if (!p.metadata || typeof p.metadata !== 'object') {
    throw new Error('بيانات النسخة الاحتياطية الوصفية غير موجودة (Metadata Missing)');
  }

  const migrated = structuredClone(payload) as BackupPayload;

  // 1. Resolve currencies and fill missing amountMinor/currentBalanceMinor
  const settings = Array.isArray(migrated.settings) ? migrated.settings : [];
  const systemCurrency = (settings.find(s => s.key === 'currency')?.value as CurrencyCode) || 'YER';

  if (Array.isArray(migrated.accounts)) {
    migrated.accounts = migrated.accounts.map((a) => {
      const currency = (a.currency as CurrencyCode) || systemCurrency;
      const amountMinor = (typeof a.currentBalanceMinor === 'number' && isFinite(a.currentBalanceMinor))
        ? a.currentBalanceMinor
        : decimalToMinor(a.currentBalance || 0, currency as string);
      
      return {
        ...a,
        archived: a.archived ? 1 : 0,
        currency: currency as CurrencyCode,
        currentBalanceMinor: amountMinor,
      } as Account;
    });
  }

  const accountsMap = new Map((migrated.accounts || []).map(a => [a.id, a]));

  const totalsByCurrency: Partial<Record<CurrencyCode, {
    totalDebitMinor: number;
    totalCreditMinor: number;
    totalDebitSum: number;
    totalCreditSum: number;
  }>> = {};

  if (Array.isArray(migrated.transactions)) {
    migrated.transactions = migrated.transactions.map(t => {
      const acc = accountsMap.get(t.accountId);
      const currency = (t.currency as CurrencyCode) || (acc?.currency as CurrencyCode) || systemCurrency;

      const minor = (typeof t.amountMinor === 'number' && isFinite(t.amountMinor))
        ? t.amountMinor
        : decimalToMinor(t.amount || 0, currency as string);

      const status = t.status || 'posted';
      return {
        ...t,
        currency: currency as CurrencyCode,
        amountMinor: minor,
        status,
      } as Transaction;
    });
  }

  // Group once, then validate complete reversal pairs after currency normalization.
  const transactionsByAccount = new Map<string, Transaction[]>();
  for (const trx of migrated.transactions || []) {
    const rows = transactionsByAccount.get(trx.accountId) || [];
    rows.push(trx);
    transactionsByAccount.set(trx.accountId, rows);
  }
  for (const account of migrated.accounts || []) {
    const accountTransactions = transactionsByAccount.get(account.id) || [];
    const reversalIssues = getReversalPairIntegrityIssues(accountTransactions, account.currency || systemCurrency);
    if (reversalIssues.length) {
      throw new Error(`[Financial Integrity] Backup migration rejected due to invalid reversal pair: ${reversalIssues.map(issue => issue.entityId).join(', ')}`);
    }
  }

  // Derive currency-separated totals only from validated posted ledger entries.
  for (const t of migrated.transactions || []) {
    const currency = (t.currency || systemCurrency) as CurrencyCode;
    const status = t.status || 'posted';
    if (status !== 'posted' && !(status === 'reversed' && Boolean(t.reversalTransactionId))) continue;
    const minor = Math.abs(t.amountMinor || 0);
    const group = totalsByCurrency[currency] || {
      totalDebitMinor: 0, totalCreditMinor: 0, totalDebitSum: 0, totalCreditSum: 0,
    };
    if (t.type === 'debit') group.totalDebitMinor += minor;
    else if (t.type === 'credit') group.totalCreditMinor += minor;
    group.totalDebitSum = minorToDecimal(group.totalDebitMinor, currency);
    group.totalCreditSum = minorToDecimal(group.totalCreditMinor, currency);
    totalsByCurrency[currency] = group;
  }

  const defaultTotals = totalsByCurrency[systemCurrency] || {
    totalDebitMinor: 0,
    totalCreditMinor: 0,
    totalDebitSum: 0,
    totalCreditSum: 0,
  };
  migrated.metadata.totalDebitMinor = defaultTotals.totalDebitMinor;
  migrated.metadata.totalCreditMinor = defaultTotals.totalCreditMinor;
  // Keep legacy decimal totals unchanged so the original V5 integrity hash remains verifiable.
  // totalsByCurrency is authoritative for migrated multi-currency payloads; minor-unit scalars are default-currency only.
  migrated.metadata.totalsByCurrency = totalsByCurrency;
  migrated.metadata.backupSchemaVersion = 6;
  migrated.metadata.schemaVersion = 6;
  migrated.metadata.databaseSchemaVersion = DATABASE_SCHEMA_VERSION;

  return migrated;
}

export async function migrateBackupPayload(payload: unknown): Promise<BackupPayload> {
  if (!payload || typeof payload !== 'object') {
    throw new Error('هيكل ملف النسخة الاحتياطية غير صالح (Invalid Payload Object)');
  }

  const p = payload as Record<string, unknown>;
  if (!p.metadata || typeof p.metadata !== 'object') {
    throw new Error('بيانات النسخة الاحتياطية الوصفية غير موجودة (Metadata Missing)');
  }

  let migrated = structuredClone(payload) as BackupPayload;
  const version = getBackupSchemaVersion(migrated.metadata);

  if (version > BACKUP_SCHEMA_VERSION) {
    throw new Error(
      `Backup schema version ${version} is newer than the supported version ${BACKUP_SCHEMA_VERSION}. Please update Hisabati before restoring this backup.`
    );
  }

  if (version < BACKUP_SCHEMA_VERSION && migrated.metadata.originalSchemaVersion === undefined) {
    migrated.metadata.originalSchemaVersion = version;
  }

  if (version === 1) {
    migrated = migrateBackupV1ToV2(migrated);
  }

  if (getBackupSchemaVersion(migrated.metadata) === 2) {
    migrated = migrateBackupV2ToV3(migrated);
  }

  if (getBackupSchemaVersion(migrated.metadata) === 3) {
    migrated = migrateBackupV3ToV4(migrated);
  }

  if (getBackupSchemaVersion(migrated.metadata) === 4) {
    migrated = migrateBackupV4ToV5(migrated);
  }

  if (getBackupSchemaVersion(migrated.metadata) === 5) {
    migrated = migrateBackupV5ToV6(migrated);
  }

  if (getBackupSchemaVersion(migrated.metadata) === BACKUP_SCHEMA_VERSION) {
    migrated.metadata.backupSchemaVersion = BACKUP_SCHEMA_VERSION;
    migrated.metadata.databaseSchemaVersion =
      typeof migrated.metadata.databaseSchemaVersion === 'number' &&
      Number.isInteger(migrated.metadata.databaseSchemaVersion)
        ? migrated.metadata.databaseSchemaVersion
        : DATABASE_SCHEMA_VERSION;
    migrated.metadata.financialFormatVersion =
      typeof migrated.metadata.financialFormatVersion === 'number' &&
      Number.isInteger(migrated.metadata.financialFormatVersion)
        ? migrated.metadata.financialFormatVersion
        : FINANCIAL_FORMAT_VERSION;
    migrated.metadata.schemaVersion = BACKUP_SCHEMA_VERSION;
  }

  // Final Invariant: Ensure all settings have id matching their key for repository access
  if (Array.isArray(migrated.settings)) {
    migrated.settings = migrated.settings.map(s => ({
      ...s,
      id: s.key // Critical: SettingsRepository.get(key) uses db.settings.get(key)
    }));
  }

  if (migrated.metadata.backupSchemaVersion !== BACKUP_SCHEMA_VERSION) {
    throw new Error('فشل ترحيل النسخة الاحتياطية إلى الإصدار المطلوب (Backup Migration Incomplete)');
  }

  return migrated;
}
