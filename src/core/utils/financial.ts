import { Transaction, TransactionType, CurrencyCode, Account } from '@/shared/types';
import { getAmountMinor } from '../money/compat';
import { decimalToMinor, minorToDecimal, isValidMinorUnit } from '../money/converter';
import { getCurrencyDecimals } from '../money/currency';
import { assertDualMoneyRepresentation } from '../money/validator';

/**
 * Converts a decimal monetary amount to an integer minor unit (e.g. cents/fils).
 * Accepts either a currency code or explicit numeric decimal count.
 */
export function toMinorUnits(amount: number, currencyOrDecimals: CurrencyCode | string | number = 'YER'): number {
  if (isNaN(amount) || !isFinite(amount)) return 0;
  if (typeof currencyOrDecimals === 'number') {
    const factor = Math.pow(10, currencyOrDecimals);
    return Math.round(amount * factor);
  }
  return decimalToMinor(amount, currencyOrDecimals as CurrencyCode);
}

/**
 * Converts an integer minor unit back to standard floating monetary representation.
 * Accepts either a currency code or explicit numeric decimal count.
 */
export function fromMinorUnits(minorUnits: number, currencyOrDecimals: CurrencyCode | string | number = 'YER'): number {
  if (isNaN(minorUnits) || !isFinite(minorUnits)) return 0;
  if (typeof currencyOrDecimals === 'number') {
    const factor = Math.pow(10, currencyOrDecimals);
    return minorUnits / factor;
  }
  return minorToDecimal(minorUnits, currencyOrDecimals as CurrencyCode);
}

/**
 * Deterministically rounds a financial amount to standard monetary decimal places.
 */
export function roundMoney(amount: number, currencyOrDecimals: CurrencyCode | string | number = 'YER'): number {
  return fromMinorUnits(toMinorUnits(amount, currencyOrDecimals), currencyOrDecimals);
}

/**
 * Safe monetary addition.
 */
export function addMoney(a: number, b: number, currencyOrDecimals: CurrencyCode | string | number = 'YER'): number {
  return fromMinorUnits(toMinorUnits(a, currencyOrDecimals) + toMinorUnits(b, currencyOrDecimals), currencyOrDecimals);
}

/**
 * Safe monetary subtraction.
 */
export function subtractMoney(a: number, b: number, currencyOrDecimals: CurrencyCode | string | number = 'YER'): number {
  return fromMinorUnits(toMinorUnits(a, currencyOrDecimals) - toMinorUnits(b, currencyOrDecimals), currencyOrDecimals);
}


export interface ReversalPairIntegrityIssue {
  entityId: string;
  message: string;
}

/**
 * Validates both directions of every reversal relationship in a complete ledger
 * slice (normally one account). A pointer alone never makes a reversed row valid.
 */
export function getReversalPairIntegrityIssues(
  transactions: Transaction[],
  currency: CurrencyCode | string = 'YER'
): ReversalPairIntegrityIssue[] {
  const issues: ReversalPairIntegrityIssue[] = [];
  const byId = new Map(transactions.map((trx) => [trx.id, trx]));
  const reversalsBySource = new Map<string, Transaction[]>();

  for (const trx of transactions) {
    if (!trx.reversalOfTransactionId) continue;
    const linked = reversalsBySource.get(trx.reversalOfTransactionId) || [];
    linked.push(trx);
    reversalsBySource.set(trx.reversalOfTransactionId, linked);
  }

  const addIssue = (entityId: string, message: string) => issues.push({ entityId, message });

  for (const source of transactions) {
    const linkedRows = reversalsBySource.get(source.id) || [];
    if (source.reversalTransactionId || source.status === 'reversed' || linkedRows.length > 0) {
      if (source.status !== 'reversed' || !source.reversalTransactionId) {
        addIssue(source.id, 'The original transaction must be reversed and point to one reversal entry.');
      }
      if (linkedRows.length !== 1) {
        addIssue(source.id, 'The original transaction must have exactly one reverse-linking entry.');
      }

      const reversal = source.reversalTransactionId ? byId.get(source.reversalTransactionId) : undefined;
      if (!reversal) {
        addIssue(source.id, 'The linked reversal transaction does not exist in the ledger.');
        continue;
      }
      if (linkedRows.length !== 1 || linkedRows[0].id !== reversal.id) {
        addIssue(source.id, 'The source pointer and reversal back-link do not identify the same unique entry.');
      }
      if (reversal.reversalOfTransactionId !== source.id) addIssue(source.id, 'The reversal entry does not link back to the original transaction.');
      if ((reversal.status || 'posted') !== 'posted') addIssue(reversal.id, 'The reversal entry must be posted.');
      if (reversal.accountId !== source.accountId) addIssue(source.id, 'The original and reversal entries must belong to the same account.');

      const expectedType = source.type === 'debit' ? 'credit' : source.type === 'credit' ? 'debit' : undefined;
      if (!expectedType || reversal.type !== expectedType) addIssue(source.id, 'The reversal entry must use the opposite transaction type.');

      const sourceCurrency = source.currency || currency;
      const reversalCurrency = reversal.currency || currency;
      if (sourceCurrency !== reversalCurrency || sourceCurrency !== currency || reversalCurrency !== currency) {
        addIssue(source.id, 'The original and reversal entries must match each other and the account resolved currency.');
      }

      const sourceAmountMinor = source.amountMinor ?? decimalToMinor(source.amount, sourceCurrency as string);
      const reversalAmountMinor = reversal.amountMinor ?? decimalToMinor(reversal.amount, reversalCurrency as string);
      if (!isValidMinorUnit(sourceAmountMinor) || sourceAmountMinor <= 0 ||
          !isValidMinorUnit(reversalAmountMinor) || reversalAmountMinor !== sourceAmountMinor) {
        addIssue(source.id, 'The original and reversal entries must have identical valid minor-unit amounts.');
      }
      try {
        assertDualMoneyRepresentation(source.amount, sourceAmountMinor, sourceCurrency, source.moneyRepresentation);
        assertDualMoneyRepresentation(reversal.amount, reversalAmountMinor, reversalCurrency, reversal.moneyRepresentation);
      } catch {
        addIssue(source.id, 'The original or reversal decimal/minor-unit representation is invalid.');
      }
      if (reversal.amount !== source.amount || reversal.moneyRepresentation !== source.moneyRepresentation) {
        addIssue(source.id, 'The reversal decimal amount and money representation must exactly match the original.');
      }
    }
  }

  for (const reversal of transactions) {
    if (!reversal.reversalOfTransactionId) continue;
    const source = byId.get(reversal.reversalOfTransactionId);
    if (!source) addIssue(reversal.id, 'The reversal entry points to a missing original transaction.');
    else if (source.reversalTransactionId !== reversal.id || source.status !== 'reversed') {
      addIssue(reversal.id, 'The original transaction does not point back to this posted reversal entry.');
    }
  }
  return issues;
}

function assertReversalPairIntegrity(transactions: Transaction[], currency: CurrencyCode | string): void {
  const issues = getReversalPairIntegrityIssues(transactions, currency);
  if (issues.length > 0) {
    throw new Error(`[Financial Integrity] Invalid reversal pair: ${issues.map(issue => `${issue.entityId}: ${issue.message}`).join('; ')}`);
  }
}

export interface CalculatedAccountMetrics {
  totalDebit: number;       // إجمالي لك (أعطيته)
  totalCredit: number;      // إجمالي عليك (أخذت منه)
  currentBalance: number;   // totalDebit - totalCredit (positive = لك, negative = عليك)
  transactionCount: number;
  lastTransactionDate?: string;
  totalDebitMinor: number;
  totalCreditMinor: number;
  currentBalanceMinor: number;
}

/**
 * Deterministically calculates an account's financial summary from its complete transaction log.
 * Transactions are the absolute Source of Truth.
 * Uses integer minor units arithmetic for accurate, drift-free financial calculation.
 */
export function computeAccountMetricsFromTransactions(
  transactions: Transaction[],
  currency?: CurrencyCode | string
): CalculatedAccountMetrics {
  let debitUnits = 0;
  let creditUnits = 0;
  let postedCount = 0;
  let lastDate: string | undefined = undefined;

  const activeCurrency = (currency as CurrencyCode) || 'YER';
  assertReversalPairIntegrity(transactions, activeCurrency);

  for (const trx of transactions) {
    // Pair integrity was validated against the complete ledger slice above.
    const status = trx.status || 'posted';
    if (status !== 'posted' && !(status === 'reversed' && Boolean(trx.reversalTransactionId))) continue;

    const transactionCurrency = trx.currency || activeCurrency;
    if (transactionCurrency !== activeCurrency) {
      throw new Error(`[Financial Safety] Currency mismatch in account ledger: expected ${activeCurrency}, received ${transactionCurrency} (transaction ${trx.id})`);
    }

    postedCount++;
    let amountUnits: number;

    // 1. Primary Source: Existing valid amountMinor
    if (trx.amountMinor !== undefined && isValidMinorUnit(trx.amountMinor)) {
      amountUnits = Math.abs(trx.amountMinor);
    } 
    // 2. Secondary Source: Fallback to currency-based conversion from legacy amount
    else {
      const trxCurrency = (trx.currency as CurrencyCode) || activeCurrency;
      amountUnits = Math.abs(getAmountMinor(trx, trxCurrency));
    }

    if (trx.type === 'debit') {
      debitUnits += amountUnits;
    } else {
      creditUnits += amountUnits;
    }

    if (!lastDate || trx.date > lastDate) {
      lastDate = trx.date;
    }
  }

  const currentBalanceUnits = debitUnits - creditUnits;

  const totalDebit = minorToDecimal(debitUnits, activeCurrency);
  const totalCredit = minorToDecimal(creditUnits, activeCurrency);
  const currentBalance = minorToDecimal(currentBalanceUnits, activeCurrency);

  return {
    totalDebit,
    totalCredit,
    currentBalance,
    totalDebitMinor: debitUnits,
    totalCreditMinor: creditUnits,
    currentBalanceMinor: currentBalanceUnits,
    transactionCount: postedCount,
    lastTransactionDate: lastDate,
  };
}

export interface StatementItem extends Transaction {
  runningBalance: number;
  runningBalanceMinor: number;
}

/**
 * Computes chronological running balance for an account statement.
 * Transactions are sorted chronologically by date/createdAt to compute the correct progressive balance,
 * and returned with their associated `runningBalance` derived values (both decimal and minor units).
 */
export function computeStatementRunningBalances(
  transactions: Transaction[],
  currency?: CurrencyCode | string
): StatementItem[] {
  if (transactions.length === 0) return [];

  const activeCurrency = (currency as CurrencyCode) || 'YER';
  assertReversalPairIntegrity(transactions, activeCurrency);

  // Sort chronological (oldest first)
  const chronological = [...transactions].sort((a, b) => {
    const dateComp = a.date.localeCompare(b.date);
    if (dateComp !== 0) return dateComp;
    return a.createdAt.localeCompare(b.createdAt);
  });

  let runningUnits = 0;
  const itemMap = new Map<string, { decimal: number; minor: number }>();

  for (const trx of chronological) {
    // Pair integrity was validated against the complete ledger slice above.
    const status = trx.status || 'posted';
    if (status !== 'posted' && !(status === 'reversed' && Boolean(trx.reversalTransactionId))) {
      // For non-posted items, the running balance remains what it was before this item
      itemMap.set(trx.id, {
        decimal: minorToDecimal(runningUnits, activeCurrency),
        minor: runningUnits,
      });
      continue;
    }

    const transactionCurrency = trx.currency || activeCurrency;
    if (transactionCurrency !== activeCurrency) {
      throw new Error(`[Financial Safety] Currency mismatch in account statement: expected ${activeCurrency}, received ${transactionCurrency} (transaction ${trx.id})`);
    }

    let units: number;

    // 1. Primary Source: Existing valid amountMinor
    if (trx.amountMinor !== undefined && isValidMinorUnit(trx.amountMinor)) {
      units = Math.abs(trx.amountMinor);
    } 
    // 2. Fallback: Currency-aware conversion
    else {
      const trxCurrency = (trx.currency as CurrencyCode) || activeCurrency;
      units = Math.abs(getAmountMinor(trx, trxCurrency));
    }

    if (trx.type === 'debit') {
      runningUnits += units;
    } else {
      runningUnits -= units;
    }

    const decimalVal = minorToDecimal(runningUnits, activeCurrency);

    itemMap.set(trx.id, {
      decimal: decimalVal,
      minor: runningUnits,
    });
  }

  // Return transactions maintaining the requested or default newest-first order
  return transactions.map((t) => {
    const balanceInfo = itemMap.get(t.id) ?? { decimal: 0, minor: 0 };
    return {
      ...t,
      runningBalance: balanceInfo.decimal,
      runningBalanceMinor: balanceInfo.minor,
    };
  });
}
/**
 * Computes incremental changes to an account's metrics based on a single transaction mutation.
 * This enables O(1) balance updates in the hot path.
 * Integrity Policy: If any metric becomes inconsistent (e.g., negative count/totals), 
 * the returned object will have an 'isInconsistent' flag to trigger a full rebuild.
 */
export function applyTransactionDelta(
  account: Account,
  delta: {
    amountMinor: number;
    type: TransactionType;
    action: 'add' | 'subtract';
    date?: string;
  },
  currency?: CurrencyCode
): Partial<Account> & { isInconsistent?: boolean } {
  const activeCurrency = (currency || account.currency || 'YER') as CurrencyCode;
  
  // Integrity check: amountMinor must be a valid integer
  if (typeof delta.amountMinor !== 'number' || !Number.isInteger(delta.amountMinor)) {
    return { isInconsistent: true };
  }

  let currentBalanceMinor = account.currentBalanceMinor || 0;
  let totalDebitMinor = account.totalDebitMinor || 0;
  let totalCreditMinor = account.totalCreditMinor || 0;
  let transactionCount = account.transactionCount || 0;
  let lastTransactionDate = account.lastTransactionDate;

  const amount = Math.abs(delta.amountMinor);

  if (delta.action === 'add') {
    transactionCount += 1;
    if (delta.type === 'debit') {
      currentBalanceMinor += amount;
      totalDebitMinor += amount;
    } else {
      currentBalanceMinor -= amount;
      totalCreditMinor += amount;
    }
    
    // Update last date if newer
    if (delta.date && (!lastTransactionDate || delta.date > lastTransactionDate)) {
      lastTransactionDate = delta.date;
    }
  } else {
    // Subtracting:
    transactionCount -= 1;
    
    if (delta.type === 'debit') {
      currentBalanceMinor -= amount;
      totalDebitMinor -= amount;
    } else {
      currentBalanceMinor += amount;
      totalCreditMinor -= amount;
    }
    
    // Financial Invariant Check: Subtraction cannot result in negative totals or count
    // If it does, the materialized state was already out of sync or we are subtracting 
    // a transaction that wasn't counted.
    if (transactionCount < 0 || totalDebitMinor < 0 || totalCreditMinor < 0) {
      return { isInconsistent: true };
    }

    // Staleness Check for lastTransactionDate:
    // If we subtract a transaction that HAS the latest date, we cannot know the 
    // NEXT latest date without an O(N) scan.
    if (delta.date && delta.date === lastTransactionDate) {
      return { isInconsistent: true };
    }
  }

  // Integer Overflow Protection
  if (
    !Number.isSafeInteger(currentBalanceMinor) || 
    !Number.isSafeInteger(totalDebitMinor) || 
    !Number.isSafeInteger(totalCreditMinor)
  ) {
    return { isInconsistent: true };
  }

  return {
    currentBalanceMinor,
    totalDebitMinor,
    totalCreditMinor,
    transactionCount,
    currentBalance: minorToDecimal(currentBalanceMinor, activeCurrency),
    totalDebit: minorToDecimal(totalDebitMinor, activeCurrency),
    totalCredit: minorToDecimal(totalCreditMinor, activeCurrency),
    lastTransactionDate,
    updatedAt: new Date().toISOString(),
    isInconsistent: false
  };
}

