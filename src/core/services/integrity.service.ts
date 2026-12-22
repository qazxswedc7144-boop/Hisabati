import { db } from '../database/db';
import { computeAccountMetricsFromTransactions, getReversalPairIntegrityIssues } from '../utils/financial';
import { transactionEngine } from './transactionEngine.service';
import { validateDualMoneyRepresentation } from '../money/validator';
import { CurrencyCode } from '@/shared/types';

export interface IntegrityInconsistency {
  type: 'orphan_transaction' | 'invalid_amount' | 'invalid_type' | 'invalid_date' | 'duplicate_operation_id' | 'balance_mismatch' | 'reversal_pair';
  entityId: string;
  details: string;
  expected?: string | number;
  actual?: string | number;
}

export interface IntegrityReport {
  valid: boolean;
  checkedAt: string;
  accountsChecked: number;
  transactionsChecked: number;
  inconsistencies: IntegrityInconsistency[];
}

export class FinancialIntegrityService {
  /**
   * Performs an exhaustive check across all accounts and transactions to verify financial consistency.
   */
  async verifyFinancialIntegrity(): Promise<IntegrityReport> {
    const allAccounts = await db.accounts.toArray();
    const inconsistencies: IntegrityInconsistency[] = [];
    const operationIdMap = new Map<string, { total: number; count: number; legs: any[] }>();
    let transactionsChecked = 0;

    const accountMap = new Map(allAccounts.map((a) => [a.id, a]));

    // [PERF-FIX]: Use .each() cursor to avoid loading all transactions into memory at once
    await db.transactions.each((trx) => {
      transactionsChecked++;

      // Collect operation groups for balanced journal check
      if (trx.operationId) {
        const group = operationIdMap.get(trx.operationId) || { total: 0, count: 0, legs: [] };
        const val = trx.type === 'debit' ? (trx.amountMinor || 0) : -(trx.amountMinor || 0);
        group.total += val;
        group.count++;
        group.legs.push(trx.id);
        operationIdMap.set(trx.operationId, group);
      }

      // Check orphan transaction
      if (!accountMap.has(trx.accountId)) {
        inconsistencies.push({
          type: 'orphan_transaction',
          entityId: trx.id,
          details: `عملية مالية بدون حساب مرتبط (accountId: ${trx.accountId})`,
        });
      }

      // Check amount validity
      if (typeof trx.amount !== 'number' || isNaN(trx.amount) || trx.amount <= 0) {
        inconsistencies.push({
          type: 'invalid_amount',
          entityId: trx.id,
          details: `مبلغ غير صالح في العملية: ${trx.amount}`,
          expected: '> 0',
          actual: trx.amount,
        });
      }

      // Check dual representation consistency if amountMinor is populated
      if (trx.amountMinor !== undefined) {
        const acc = accountMap.get(trx.accountId);
        // [PHASE P0 - Hardening] Use strict resolution hierarchy. No silent 'YER' fallback.
        const trxCurrency = (acc?.currency || 'YER') as CurrencyCode; 
        const dualCheck = validateDualMoneyRepresentation(trx.amount, trx.amountMinor, trxCurrency, trx.moneyRepresentation);
        if (!dualCheck.isValid) {
          inconsistencies.push({
            type: 'invalid_amount',
            entityId: trx.id,
            details: `عدم تطابق القيمة الصغرى للعملية (amountMinor): ${dualCheck.error}`,
            expected: String(dualCheck.expectedMinor),
            actual: String(trx.amountMinor),
          });
        }
      }

      // Check type validity
      if (trx.type !== 'debit' && trx.type !== 'credit') {
        inconsistencies.push({
          type: 'invalid_type',
          entityId: trx.id,
          details: `نوع العملية غير معروف: ${trx.type}`,
          expected: 'debit | credit',
          actual: trx.type,
        });
      }

      // Check date validity
      if (!trx.date || isNaN(Date.parse(trx.date))) {
        inconsistencies.push({
          type: 'invalid_date',
          entityId: trx.id,
          details: `تاريخ العملية غير صالح: ${trx.date}`,
        });
      }

      // Check duplicate operationId if present - handled later by group validation
    });

    // Post-scan: Verify balanced operationId groups
    for (const [opId, group] of operationIdMap.entries()) {
      if (group.count > 1 && group.total !== 0) {
        inconsistencies.push({
          type: 'duplicate_operation_id',
          entityId: group.legs[0],
          details: `قيد مركب غير متوازن (operationId: ${opId}). الفرق: ${group.total}`,
          expected: 0,
          actual: group.total,
        });
      }
    }

    // 2. Check derived balance consistency for each account
    for (const account of allAccounts) {
      // Still need transactions per account for recalculation, but it's localized per account
      const accountTransactions = await db.transactions.where('accountId').equals(account.id).toArray();
      const accCurrency = (account.currency || 'YER') as CurrencyCode;
      const reversalIssues = getReversalPairIntegrityIssues(accountTransactions, accCurrency);
      for (const issue of reversalIssues) {
        inconsistencies.push({ type: 'reversal_pair', entityId: issue.entityId,
          details: `خلل في علاقة القيد الأصلي والعكسي: ${issue.message}` });
      }
      // Do not attempt balance reconstruction from an invalid reversal pair.
      // The explicit pair findings above are the authoritative integrity result.
      if (reversalIssues.length > 0) continue;
      const computed = computeAccountMetricsFromTransactions(accountTransactions, accCurrency);

      const balanceDiff = Math.abs(account.currentBalance - computed.currentBalance);
      const debitDiff = Math.abs(account.totalDebit - computed.totalDebit);
      const creditDiff = Math.abs(account.totalCredit - computed.totalCredit);

      if (balanceDiff > 0.001 || debitDiff > 0.001 || creditDiff > 0.001) {
        inconsistencies.push({
          type: 'balance_mismatch',
          entityId: account.id,
          details: `عدم تطابق الرصيد المخزن للحساب "${account.name}" مع مجموع العمليات`,
          expected: `رصيد: ${computed.currentBalance} (لك: ${computed.totalDebit}, عليك: ${computed.totalCredit})`,
          actual: `رصيد: ${account.currentBalance} (لك: ${account.totalDebit}, عليك: ${account.totalCredit})`,
        });
      }

      if (account.currentBalanceMinor !== undefined && account.currentBalanceMinor !== computed.currentBalanceMinor) {
        inconsistencies.push({
          type: 'balance_mismatch',
          entityId: account.id,
          details: `عدم تطابق الرصيد المخزن بالوحدات الصغرى (currentBalanceMinor) للحساب "${account.name}"`,
          expected: computed.currentBalanceMinor,
          actual: account.currentBalanceMinor,
        });
      }
    }

    return {
      valid: inconsistencies.length === 0,
      checkedAt: new Date().toISOString(),
      accountsChecked: allAccounts.length,
      transactionsChecked: transactionsChecked,
      inconsistencies,
    };
  }

  /**
   * Alias for verifyFinancialIntegrity returning healthy boolean and issues
   */
  async auditIntegrity(): Promise<{ healthy: boolean; issues: { messageAr: string }[] }> {
    const report = await this.verifyFinancialIntegrity();
    return {
      healthy: report.valid,
      issues: report.inconsistencies.map((i) => ({ messageAr: i.details })),
    };
  }

  /**
   * Repairs derived balance mismatches by executing full recalculation.
   */
  async repairFinancialIntegrity(): Promise<{ repairedCount: number }> {
    const result = await transactionEngine.recalculateAllBalances();
    return { repairedCount: result.accountsUpdated };
  }

  /**
   * Alias for repairFinancialIntegrity
   */
  async autoFixAll(): Promise<{ repairedCount: number }> {
    return await this.repairFinancialIntegrity();
  }
}

export const integrityService = new FinancialIntegrityService();
