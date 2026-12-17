import { decimalToMinor } from './converter';
import { getCurrencyDecimals } from './currency';
import { CurrencyCode, Transaction } from '@/shared/types';

export const LEGACY_MONEY_MIGRATION_ID = 'legacy-zero-decimal-2dp-v14';
export const LEGACY_MONEY_REPRESENTATION = 'legacy-2dp' as const;

/**
 * Identifies only the historical dual representation accepted by the old
 * validator: a zero-decimal currency paired with a 2-decimal amountMinor.
 * It deliberately does not infer the intended economic value or rewrite it.
 */
export function isLegacyTwoDecimalRepresentation(
  amount: number,
  amountMinor: number,
  currency: CurrencyCode | string
): boolean {
  if (!Number.isFinite(amount) || !Number.isFinite(amountMinor) || !Number.isSafeInteger(amountMinor)) return false;
  try { if (getCurrencyDecimals(currency) !== 0 || Number.isInteger(amount)) return false; } catch { return false; }
  const legacyMinor = decimalToMinor(amount, 'SAR', 'HALF_UP');
  const canonicalMinor = decimalToMinor(amount, currency, 'HALF_UP');
  return amountMinor === legacyMinor && amountMinor !== canonicalMinor;
}

/**
 * Version-14 data migration. It stores exact pre-migration rows in the existing
 * rollback-backup table and only adds an explicit marker; money fields remain byte-for-byte unchanged.
 */
export async function migrateLegacyMoneyRepresentations(transaction: any): Promise<number> {
  const txTable = transaction.table('transactions');
  const accountRows = await transaction.table('accounts').toArray();
  const accountCurrency = new Map(accountRows.map((account: any) => [account.id, account.currency]));
  const settings = await transaction.table('settings').get('currency');
  const systemCurrency = typeof settings?.value === 'string' ? settings.value : 'YER';
  const rows = await txTable.toArray();
  const affected: Transaction[] = [];

  for (const row of rows) {
    if (row.moneyRepresentation === LEGACY_MONEY_REPRESENTATION || row.amountMinor === undefined) continue;
    const currency = row.currency || accountCurrency.get(row.accountId) || systemCurrency;
    if (isLegacyTwoDecimalRepresentation(row.amount, row.amountMinor, currency)) {
      affected.push(row as Transaction);
    }
  }

  if (affected.length === 0) return 0;

  await transaction.table('safetyBackups').put({
    id: LEGACY_MONEY_MIGRATION_ID,
    type: 'rollback',
    createdAt: new Date().toISOString(),
    payload: { migrationId: LEGACY_MONEY_MIGRATION_ID, transactions: affected },
  });

  for (const row of affected) {
    await txTable.put({ ...row, moneyRepresentation: LEGACY_MONEY_REPRESENTATION });
  }
  return affected.length;
}

/** Restores the exact pre-migration transaction rows and removes the rollback snapshot. */
export async function rollbackLegacyMoneyRepresentationMigration(database: any): Promise<number> {
  let restored = 0;
  await database.transaction('rw', database.transactions, database.safetyBackups, async (tx: any) => {
    const backup = await tx.table('safetyBackups').get(LEGACY_MONEY_MIGRATION_ID);
    if (!backup) throw new Error('Legacy money migration rollback snapshot was not found');
    const originals = backup.payload?.transactions;
    if (!Array.isArray(originals)) throw new Error('Legacy money migration rollback snapshot is invalid');
    for (const original of originals) {
      await tx.table('transactions').put(original);
      restored++;
    }
    await tx.table('safetyBackups').delete(LEGACY_MONEY_MIGRATION_ID);
  });
  return restored;
}
