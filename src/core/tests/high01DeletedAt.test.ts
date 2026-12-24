import 'fake-indexeddb/auto';
import { db } from '../database/db';
import { accountService } from '../services/account.service';
import { transactionEngine } from '../services/transactionEngine.service';

export class High01DeletedAtTestSuite {
  static async runAll(): Promise<{ total: number; passed: number; failed: number; results: Array<{ title: string; passed: boolean; error?: string }> }> {
    const results: Array<{ title: string; passed: boolean; error?: string }> = [];
    const run = async (title: string, fn: () => Promise<void>) => {
      try {
        await fn();
        results.push({ title, passed: true });
      } catch (error: unknown) {
        results.push({ title, passed: false, error: error instanceof Error ? error.message : String(error) });
      }
    };

    await run('HIGH-01: soft-deleted accounts are excluded from account lists, search, and currency summaries', async () => {
      const id = `high01_deleted_sar_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
      const name = `HIGH01-SOFT-DELETED-${id}`;
      const before = await transactionEngine.getGlobalSummary('SAR');
      const beforeSar = before.byCurrency.SAR;

      try {
        await db.accounts.add({
          id,
          name,
          currency: 'SAR',
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
          archived: 0,
          currentBalance: 975.25,
          currentBalanceMinor: 97525,
          totalDebit: 1250,
          totalDebitMinor: 125000,
          totalCredit: 274.75,
          totalCreditMinor: 27475,
          transactionCount: 7,
          deletedAt: new Date().toISOString(),
        });

        const normalList = await accountService.getAll();
        const archivedInclusiveList = await accountService.getAll(true);
        const searchResults = await accountService.search(name);
        if (normalList.some((account) => account.id === id)) {
          throw new Error('Deleted account appeared in getAll().');
        }
        if (archivedInclusiveList.some((account) => account.id === id)) {
          throw new Error('Deleted account appeared in getAll(true).');
        }
        if (searchResults.some((account) => account.id === id)) {
          throw new Error('Deleted account appeared in search().');
        }

        const after = await transactionEngine.getGlobalSummary('SAR');
        const afterSar = after.byCurrency.SAR;
        const sameGroup = JSON.stringify(afterSar ?? null) === JSON.stringify(beforeSar ?? null);
        if (!sameGroup) {
          throw new Error('Deleted SAR balance changed byCurrency.SAR totals.');
        }
        if (
          after.totalDebitMinor !== before.totalDebitMinor ||
          after.totalCreditMinor !== before.totalCreditMinor ||
          after.netBalanceMinor !== before.netBalanceMinor ||
          after.totalTransactions !== before.totalTransactions
        ) {
          throw new Error('Deleted SAR account affected scalar totals or total transaction count.');
        }
      } finally {
        await db.accounts.delete(id);
      }
    });

    const passed = results.filter((result) => result.passed).length;
    return { total: results.length, passed, failed: results.length - passed, results };
  }
}
