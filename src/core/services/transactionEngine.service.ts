import { db, getDb } from '../database/db';
import {
  Transaction,
  TransactionType,
  TransactionStatus,
  CreateTransactionDTO,
  UpdateTransactionDTO,
  CreateDoubleEntryDTO,
  JournalEntryLeg,
  TransactionSummary,
  Account,
  AuditActor,
  CurrencyCode,
} from '@/shared/types';
import {
  roundMoney,
  computeAccountMetricsFromTransactions,
  computeStatementRunningBalances,
  applyTransactionDelta,
  StatementItem,
} from '../utils/financial';
import { 
  validateTransactionForm,
} from '../utils/validators';
import { formatInvoiceNumber } from '../utils/formatters';
import { rbacGuard } from './rbac/RBACGuard.service';
import { auditTrailService } from './rbac/AuditTrail.service';
import { financialAuditService } from './financialAudit.service';
import { settingsRepository, DEFAULT_SETTINGS } from '../repositories/settings.repository';
import { useSettingsStore } from '@/shared/stores/settingsStore';
import { decimalToMinor, minorToDecimal, isValidMinorUnit } from '../money/converter';
import { getCurrencyDecimals, resolveRequiredCurrency } from '../money/currency';
import { assertDualMoneyRepresentation } from '../money/validator';
import { validateAndResolveFinancialAmount } from '../money/financialSafety';
import { SyncContextRegistry } from './syncContext';

export class FinancialTransactionEngine {
  // In-memory mutex/deduplication registry for rapid in-flight double submission prevention
  private inFlightPromises = new Map<string, Promise<any>>();

  /**
   * Status Logic Helpers (Phase 2 Immutable Ledger)
   */
  public beginSyncApply(): void {
    SyncContextRegistry.beginSyncApply();
  }
  public endSyncApply(): void {
    SyncContextRegistry.endSyncApply();
  }
  public isInsideSyncApply(): boolean {
    return SyncContextRegistry.isInsideSyncApply();
  }

  public canEditTransaction(trx: Transaction): boolean {
    const status = trx.status || 'posted'; // Legacy policy
    return status === 'draft';
  }

  public canDeleteTransaction(trx: Transaction): boolean {
    const status = trx.status || 'posted'; // Legacy policy
    return status === 'draft';
  }

  private isOnlyMetadataChange(existing: Transaction, dto: UpdateTransactionDTO): boolean {
    const changedFields: string[] = [];
    const financialFields = ['amount', 'amountMinor', 'type', 'accountId', 'currency', 'date', 'status'];

    for (const key of financialFields) {
      const newVal = (dto as any)[key];
      const oldVal = (existing as any)[key];
      if (newVal !== undefined && newVal !== oldVal) {
        changedFields.push(key);
      }
    }
    return changedFields.length === 0;
  }

  public validateStatusTransition(from: TransactionStatus | undefined, to: TransactionStatus): void {
    const current = from || 'posted';
    
    if (current === 'posted' && to === 'draft') {
      throw new Error('لا يمكن تحويل عملية مرحلة (POSTED) إلى مسودة (DRAFT)');
    }
    
    if (current === 'reversed') {
      throw new Error('لا يمكن تعديل حالة عملية معكوسة (REVERSED)');
    }

    if (current === 'posted' && to === 'posted') return;
  }

  /**
   * Transitions a transaction from DRAFT to POSTED.
   */
  async postTransaction(id: string, actor?: AuditActor): Promise<Transaction> {
    const currentActor = actor || rbacGuard.getActiveActor();
    const existing = await db.transactions.get(id);
    if (!existing) throw new Error('العملية غير موجودة');
    if (existing.status === 'posted') return existing;
    
    this.validateStatusTransition(existing.status, 'posted');

    const now = new Date().toISOString();
    let actualResult: Transaction = existing;  // ← القيمة النهائية الفعلية

    const activeDb = getDb();
    await activeDb.transaction('rw', activeDb.transactions, activeDb.accounts, activeDb.financialAuditLogs, activeDb.settings, async (transaction) => {
      // إعادة فحص الحالة داخل transaction
      const freshTrx = await transaction.table('transactions').get(id);
      if (!freshTrx) throw new Error('العملية اختفت أثناء الترحيل');
      
      const freshStatus = freshTrx.status || 'posted'; // UNIFIED LEGACY POLICY: missing = posted
      const finalUpdatedTrx: Transaction = {
        ...freshTrx,
        status: 'posted',
        postedAt: now,
        postedBy: currentActor.id,
        updatedAt: now,
      };

      if (freshStatus === 'posted') {
        // Already posted (either explicitly or as legacy).
        // If it was already explicitly posted, just return it.
        // If it was legacy (no status), we might want to update it to explicitly have 'posted' status
        // but we MUST NOT apply Delta because it was already included in the account balance.
        if (freshTrx.status === 'posted') {
          actualResult = freshTrx;
          return;
        }
        
        // Legacy transaction: Add explicit status but skip Delta
        await transaction.table('transactions').put(finalUpdatedTrx);
        actualResult = finalUpdatedTrx;
        return;
      }
      if (freshStatus === 'reversed') {
        throw new Error('لا يمكن ترحيل قيد معكوس');
      }

      await transaction.table('transactions').put(finalUpdatedTrx);
      
      const settingsTable = transaction.table('settings');
      const currencyEntry = await settingsTable.get('currency');
      const systemCurrency = currencyEntry?.value || 'YER';
      
      const activeCurrency = resolveRequiredCurrency({
        transactionCurrency: finalUpdatedTrx.currency,
        systemCurrency,
      });
      
      // OPTIMIZED: Incremental update instead of O(N) rebuild
      await this.recalculateAccountBalanceIncremental(finalUpdatedTrx.accountId, {
        amountMinor: finalUpdatedTrx.amountMinor,
        type: finalUpdatedTrx.type,
        action: 'add',
        date: finalUpdatedTrx.date
      }, activeCurrency, transaction);

      await financialAuditService.logFinancialEvent({
        eventType: 'TRANSACTION_POST',
        targetType: 'transaction',
        targetId: id,
        amountMinor: finalUpdatedTrx.amountMinor,
        currency: finalUpdatedTrx.currency,
        operationId: finalUpdatedTrx.operationId,
        beforeState: {
          amountMinor: freshTrx.amountMinor || 0,
          accountId: freshTrx.accountId,
          type: freshTrx.type,
          revision: freshTrx.id,
        },
        afterState: {
          amountMinor: finalUpdatedTrx.amountMinor,
          accountId: finalUpdatedTrx.accountId,
          type: finalUpdatedTrx.type,
          revision: id,
        },
        tx: transaction
      });

      actualResult = finalUpdatedTrx;
    });

    // إن كان الترحيل قد حدث فعلًا، نفّذ post-process
    if (actualResult.status === 'posted' && actualResult.postedAt === now) {
      try {
        const account = await db.accounts.get(actualResult.accountId);
        await this.postProcessTransaction(actualResult, 'UPDATE', currentActor, account);
      } catch (e) {
        console.warn('[postTransaction] Post-process side effects failed safely:', e);
      }
    }
    
    return actualResult;
  }

  /**
   * Creates a transaction with strict financial validation, precision rounding,
   * deduplication / idempotency check, atomic persistence, and derived balance recalculation.
   */
  async createTransaction(dto: CreateTransactionDTO, actor?: AuditActor, options?: { isRemote?: boolean }): Promise<Transaction> {
    const currentActor = actor || rbacGuard.getActiveActor();

    // 0. Strict RBAC Guard Assertion (Guarded Execution Gate)
    await rbacGuard.assertPermission('transactions:create', {
      actor: currentActor,
      targetType: 'transaction',
      details: `تسجيل عملية مالية بمبلغ ${dto.amount} على الحساب ${dto.accountId}`,
    });

    // 1. Validation & Financial Normalization
    const account = await db.accounts.get(dto.accountId);
    if (!account) {
      throw new Error('الحساب المحدد غير موجود في قاعدة البيانات');
    }

    const validation = validateTransactionForm({
      accountId: dto.accountId,
      amount: dto.amount,
      amountMinor: dto.amountMinor,
      date: dto.date,
    });

    if (!validation.isValid) {
      const firstError = Object.values(validation.errors)[0] || 'بيانات العملية غير صحيحة';
      throw new Error(firstError);
    }

    // 2. Resolve Financial Amount (Source of Truth: amountMinor)
    const freshSettings = await settingsRepository.getSettings();
    const activeCurrency = resolveRequiredCurrency({
      transactionCurrency: dto.currency,
      accountCurrency: account.currency,
      systemCurrency: freshSettings.currency,
    });
    if (account.currency && activeCurrency !== account.currency) {
      throw new Error(`[Financial Safety] لا يمكن تسجيل معاملة بعملة ${activeCurrency} على حساب عملته ${account.currency}`);
    }

    const financialAmount = validateAndResolveFinancialAmount(dto.amount, dto.amountMinor, activeCurrency);
    const safeAmount = financialAmount.amount;
    const safeAmountMinor = financialAmount.amountMinor;

    // 3. Idempotency Key Handling
    const explicitOpId = dto.operationId?.trim();
    const finalOpId = explicitOpId || (`op_${Date.now()}_${Math.random().toString(36).substring(2, 9)}`);

    // In-flight deduplication / double-click key
    const rapidLockKey = explicitOpId
      ? `op_${explicitOpId}`
      : `rapid_${dto.accountId}_${dto.type}_${safeAmountMinor}_${dto.date || ''}_${dto.note?.trim() || ''}`;

    if (this.inFlightPromises.has(rapidLockKey)) {
      return await this.inFlightPromises.get(rapidLockKey)!;
    }

    const executionPromise = (async () => {
      let createdTransaction: Transaction | null = null;
      let nextInvoiceNumberToCommit: number | undefined = undefined;

      const now = new Date().toISOString();
      const id = (options?.isRemote && (dto as any).id) 
        ? (dto as any).id 
        : ('trx_' + Date.now() + '_' + Math.random().toString(36).substring(2, 8));

      // Atomic write transaction across all financial tables
      const activeDb = getDb();
      await activeDb.transaction('rw', activeDb.transactions, activeDb.accounts, activeDb.settings, activeDb.financialAuditLogs, activeDb.pendingSideEffects, async (transaction) => {
        // Fetch FRESH settings inside the transaction to prevent race conditions
        const settingsTable = transaction.table('settings');
        const settingsEntries = await settingsTable.toArray();
        const freshSettingsInside: any = { ...DEFAULT_SETTINGS };
        for (const e of settingsEntries) freshSettingsInside[e.key] = e.value;

        // Check if explicit operationId exists in DB
        if (explicitOpId) {
          const existingTrx = await transaction.table('transactions').where('operationId').equals(explicitOpId).first();
          if (existingTrx) {
            // Check for conflict: same operationId used for different transaction payload
            if (
              existingTrx.accountId !== dto.accountId ||
              existingTrx.type !== dto.type ||
              existingTrx.amountMinor !== safeAmountMinor
            ) {
              throw new Error('الرقم المرجعي operationId مستخدم سابقاً مع بيانات عملية مختلفة');
            }
            createdTransaction = existingTrx;
            return;
          }
        }

        const newTransaction: Transaction = {
          id,
          accountId: dto.accountId,
          type: dto.type,
          amount: safeAmount,
          amountMinor: safeAmountMinor,
          currency: activeCurrency,
          date: dto.date || now.split('T')[0],
          note: dto.note?.trim() || undefined,
          receiptNumber: dto.receiptNumber?.trim() || undefined,
          operationId: finalOpId,
          status: dto.status || 'posted',
          postedAt: (dto.status || 'posted') === 'posted' ? now : undefined,
          postedBy: (dto.status || 'posted') === 'posted' ? currentActor.id : undefined,
          receiptId: dto.receiptId?.trim() || undefined,
          documentRef: dto.documentRef || undefined,
          documentMetadata: dto.documentMetadata || undefined,
          createdAt: now,
          updatedAt: now,
        };

        // Auto-generate invoice number atomically if needed
        if (!newTransaction.receiptNumber && freshSettingsInside.invoiceNumberingFormat !== 'manual') {
          const settingRec = await transaction.table('settings').get('nextInvoiceNumber');
          const nextVal = (settingRec && typeof settingRec.value === 'number')
            ? settingRec.value
            : (freshSettingsInside.nextInvoiceNumber || 1);

          const generated = formatInvoiceNumber(
            freshSettingsInside.invoicePrefix || 'INV-',
            nextVal,
            freshSettingsInside.invoiceNumberingFormat || 'sequential',
            newTransaction.date
          );

          if (generated) {
            newTransaction.receiptNumber = generated;
            await transaction.table('settings').put({
              id: 'nextInvoiceNumber',
              key: 'nextInvoiceNumber',
              value: nextVal + 1,
              updatedAt: now,
            });
            nextInvoiceNumberToCommit = nextVal + 1;
          }
        }

        await transaction.table('transactions').add(newTransaction);

        // Transactional outbox: commit the financial record and its sync intent atomically.
        if (!options?.isRemote) {
          await transaction.table('pendingSideEffects').put({
            id: `pse_sync_${id}`,
            sourceType: 'transaction',
            sourceId: id,
            effectType: 'SYNC_ENQUEUE',
            payload: { action: 'CREATE', trx: newTransaction, operationId: finalOpId },
            createdAt: now,
            retries: 0,
          });
        }

        // OPTIMIZED: Incremental update instead of O(N) rebuild
        if (newTransaction.status === 'posted') {
          await this.recalculateAccountBalanceIncremental(dto.accountId, {
            amountMinor: safeAmountMinor,
            type: dto.type,
            action: 'add',
            date: newTransaction.date
          }, activeCurrency, transaction);
        }

        // Log financial event atomically inside DB transaction
        await financialAuditService.logFinancialEvent({
          eventType: 'TRANSACTION_CREATE',
          targetType: 'transaction',
          targetId: id,
          amountMinor: safeAmountMinor,
          currency: activeCurrency,
          operationId: finalOpId,
          afterState: {
            amountMinor: safeAmountMinor,
            accountId: dto.accountId,
            type: dto.type,
            revision: id,
          },
          tx: transaction
        });

        createdTransaction = newTransaction;
      });

      if (!createdTransaction) {
        throw new Error('فشل إنشاء العملية المالية');
      }

      // Update Zustand ONLY AFTER DB commit succeeds (avoids TOCTOU drift)
      if (nextInvoiceNumberToCommit !== undefined) {
        try {
          useSettingsStore.getState().updateSettings({ nextInvoiceNumber: nextInvoiceNumberToCommit });
        } catch {
          // Non-blocking
        }
      }

      // Post-commit side effects (Audit trail & Sync enqueue)
      await this.postProcessTransaction(createdTransaction, 'CREATE', currentActor, account, options);

      return createdTransaction;
    })();

    this.inFlightPromises.set(rapidLockKey, executionPromise);
    try {
      return await executionPromise;
    } finally {
      if (!explicitOpId) {
        setTimeout(() => {
          if (this.inFlightPromises.get(rapidLockKey) === executionPromise) {
            this.inFlightPromises.delete(rapidLockKey);
          }
        }, 2000);
      } else {
        this.inFlightPromises.delete(rapidLockKey);
      }
    }
  }

  /**
   * Helper for side-effects after transaction persistence
   */
  private async postProcessTransaction(
    trx: Transaction,
    action: 'CREATE' | 'UPDATE',
    actor: AuditActor,
    account?: Account,
    options?: { isRemote?: boolean },
    syncOperationId?: string,
    propagateSyncFailure = false
  ) {
    try {
      if (account) {
        await auditTrailService.log({
          actor,
          action: action === 'CREATE' ? 'TRANSACTION_CREATE' : 'TRANSACTION_UPDATE',
          targetType: 'transaction',
          targetId: trx.id,
          riskLevel: action === 'CREATE' ? 'LOW' : 'MEDIUM',
          detailsAr: `${action === 'CREATE' ? 'تسجيل' : 'تعديل'} قيد مالي (${trx.type === 'debit' ? 'مدين' : 'دائن'}) بمبلغ ${trx.amount} على حساب "${account.name}".${options?.isRemote ? ' (عن طريق المزامنة)' : ''}`,
          afterState: { ...trx },
          metadata: {
            accountId: account.id,
            amount: trx.amount,
            operationId: trx.operationId,
            isRemote: options?.isRemote,
          },
        });
      }
    } catch (e) {
      console.warn('[PostProcess] Non-financial audit log failed', e);
    }

    if (!options?.isRemote) {
      try {
        await this.enqueueSyncMutation('transaction', trx.id, action, trx, syncOperationId || trx.operationId);
      } catch (syncError) {
        if (propagateSyncFailure) throw syncError;
        // The financial transaction has already committed; the durable outbox worker retries the intent.
        console.error('[PostProcess] Financial record committed; sync intent requires recovery:', syncError);
      }
    }
  }

  /**
   * CREATE DOUBLE ENTRY (Journal Entry)
   * Enforces Double-Entry Invariant: SUM(DEBITS) = SUM(CREDITS)
   */
  async createDoubleEntry(dto: CreateDoubleEntryDTO, actor?: AuditActor): Promise<Transaction[]> {
    const currentActor = actor || rbacGuard.getActiveActor();
    const freshSettings = await settingsRepository.getSettings();
    const currency = dto.currency || freshSettings.currency || 'YER';
    const date = dto.date || new Date().toISOString().split('T')[0];

    if (dto.entries.length < 2) {
      throw new Error('القيد المزدوج يجب أن يحتوي على طرفين على الأقل');
    }

    // Resolve and validate all legs
    let totalDebitMinor = 0;
    let totalCreditMinor = 0;
    const validatedLegs: (JournalEntryLeg & { resolvedAmountMinor: number; resolvedAmount: number })[] = [];

    for (const leg of dto.entries) {
      const { amountMinor, amount } = validateAndResolveFinancialAmount(leg.amount, leg.amountMinor, currency);
      validatedLegs.push({
        ...leg,
        resolvedAmountMinor: amountMinor,
        resolvedAmount: amount
      });

      if (leg.type === 'debit') totalDebitMinor += amountMinor;
      else totalCreditMinor += amountMinor;
    }

    // ENFORCE INVARIANT: SUM(DEBITS) = SUM(CREDITS)
    if (totalDebitMinor !== totalCreditMinor) {
      throw new Error(`القيد غير متوازن: إجمالي المدين (${totalDebitMinor}) لا يساوي إجمالي الدائن (${totalCreditMinor})`);
    }

    const explicitOpId = dto.operationId?.trim();
    const operationId = explicitOpId || (`journal_${Date.now()}_${Math.random().toString(36).substring(2, 9)}`);

    const rapidLockKey = explicitOpId
      ? `journal_op_${explicitOpId}`
      : `journal_rapid_${dto.entries.map(e => `${e.accountId}_${e.type}_${e.amountMinor || e.amount}`).join('_')}_${date}`;

    if (this.inFlightPromises.has(rapidLockKey)) {
      return await this.inFlightPromises.get(rapidLockKey)!;
    }

    const executionPromise = (async () => {
      const createdTransactions: Transaction[] = [];

      const activeDb = getDb();
      await activeDb.transaction('rw', activeDb.transactions, activeDb.accounts, activeDb.financialAuditLogs, activeDb.settings, async (transaction) => {
        // Check idempotency in DB
        const existing = await transaction.table('transactions').where('operationId').equals(operationId).first();
        if (existing) {
          const allSiblings = await transaction.table('transactions').where('operationId').equals(operationId).toArray();
          const existingDebitSum = allSiblings.filter(t => t.type === 'debit').reduce((s, t) => s + (t.amountMinor || 0), 0);
          if (allSiblings.length !== validatedLegs.length || existingDebitSum !== totalDebitMinor) {
            throw new Error('الرقم المرجعي operationId مستخدم لقيد مزدوج مختلف');
          }
          createdTransactions.push(...allSiblings);
          return;
        }

        for (const leg of validatedLegs) {
          const legAccount = await transaction.table('accounts').get(leg.accountId) as Account | undefined;
          if (!legAccount) throw new Error(`الحساب ${leg.accountId} غير موجود في القيد المزدوج`);
          if (legAccount.currency && legAccount.currency !== currency) {
            throw new Error(`[Financial Safety] عملة القيد ${currency} لا تطابق عملة الحساب ${legAccount.currency} (${leg.accountId})`);
          }
          const id = 'trx_' + Date.now() + '_' + Math.random().toString(36).substring(2, 8);
          const trxStatus = dto.status || 'posted';
          const trx: Transaction = {
            id,
            accountId: leg.accountId,
            type: leg.type,
            amount: leg.resolvedAmount,
            amountMinor: leg.resolvedAmountMinor,
            currency,
            date,
            note: leg.note || dto.note,
            receiptNumber: leg.receiptNumber || dto.receiptNumber,
            operationId,
            status: trxStatus,
            postedAt: trxStatus === 'posted' ? new Date().toISOString() : undefined,
            postedBy: trxStatus === 'posted' ? currentActor.id : undefined,
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
          };

          await transaction.table('transactions').add(trx);
          // OPTIMIZED: Incremental update instead of O(N) rebuild
          if (trx.status === 'posted') {
            await this.recalculateAccountBalanceIncremental(leg.accountId, {
              amountMinor: leg.resolvedAmountMinor,
              type: leg.type,
              action: 'add',
              date: trx.date
            }, currency, transaction);
          }

          await financialAuditService.logFinancialEvent({
            eventType: 'DOUBLE_ENTRY_CREATE',
            targetType: 'transaction',
            targetId: trx.id,
            amountMinor: trx.amountMinor,
            currency: trx.currency,
            operationId: operationId,
            afterState: {
              amountMinor: trx.amountMinor,
              accountId: trx.accountId,
              type: trx.type,
              revision: trx.id,
            },
            tx: transaction
          });

          createdTransactions.push(trx);
        }
      });

      for (const trx of createdTransactions) {
        try {
          const acc = await db.accounts.get(trx.accountId);
          if (acc) await this.postProcessTransaction(trx, 'CREATE', currentActor, acc);
        } catch (e) {
          console.warn('Post-process failed for double-entry leg:', e);
        }
      }

      return createdTransactions;
    })();

    this.inFlightPromises.set(rapidLockKey, executionPromise);
    try {
      return await executionPromise;
    } finally {
      if (!explicitOpId) {
        setTimeout(() => {
          if (this.inFlightPromises.get(rapidLockKey) === executionPromise) {
            this.inFlightPromises.delete(rapidLockKey);
          }
        }, 2000);
      } else {
        this.inFlightPromises.delete(rapidLockKey);
      }
    }
  }
  async reverseTransaction(id: string, reason: string, actor?: AuditActor): Promise<Transaction> {
    const currentActor = actor || rbacGuard.getActiveActor();
    const normalizedReason = reason.trim();
    if (!normalizedReason) throw new Error('سبب عكس القيد مطلوب');

    await rbacGuard.assertPermission('transactions:reverse', {
      actor: currentActor, targetType: 'transaction', targetId: id,
      details: `عكس القيد المالي ${id}`,
    });
    await rbacGuard.assertPermission('transactions:create', {
      actor: currentActor, targetType: 'transaction', targetId: id,
      details: `إنشاء قيد عكسي للعملية ${id}`,
    });
    await rbacGuard.assertPermission('transactions:update', {
      actor: currentActor, targetType: 'transaction', targetId: id,
      details: `ربط القيد الأصلي بالقيد العكسي ${id}`,
    });

    const activeDb = getDb();
    const now = new Date().toISOString();
    const reversalOperationId = `reverse_${id}`;
    let sourceAfter: Transaction | undefined;
    let reversal: Transaction | undefined;
    let accountAfter: Account | undefined;

    await activeDb.transaction('rw', activeDb.transactions, activeDb.accounts, activeDb.settings, activeDb.financialAuditLogs, activeDb.pendingSideEffects, async (transaction) => {
      const txTable = transaction.table('transactions');
      const source = await txTable.get(id) as Transaction | undefined;
      if (!source) throw new Error('القيد الأصلي غير موجود');

      const linkedReversals = await txTable.filter((row: Transaction) => row.reversalOfTransactionId === id).toArray() as Transaction[];
      const persistReversalSyncIntents = async (sourceRecord: Transaction, reversalRecord: Transaction) => {
        const sourceSyncOperationId = `${reversalOperationId}_source_update`;
        const reversalSyncOperationId = reversalRecord.operationId || reversalOperationId;
        const outbox = transaction.table('pendingSideEffects');
        const persistIfMissing = async (intent: any) => {
          const existing = await outbox.get(intent.id);
          if (!existing) {
            await outbox.add(intent);
            return;
          }
          if (
            existing.sourceType !== intent.sourceType ||
            existing.sourceId !== intent.sourceId ||
            existing.effectType !== intent.effectType ||
            existing.payload?.action !== intent.payload.action ||
            existing.payload?.operationId !== intent.payload.operationId
          ) {
            throw new Error('Conflicting durable sync intent exists for reversal operation.');
          }
          // Keep the original durable record and its retry schedule; do not reset it on idempotent retries.
        };
        await persistIfMissing({
          id: `pse_sync_${sourceRecord.id}_reverse_update_${reversalRecord.id}`,
          sourceType: 'transaction', sourceId: sourceRecord.id, effectType: 'SYNC_ENQUEUE',
          payload: { action: 'UPDATE', trx: sourceRecord, operationId: sourceSyncOperationId },
          createdAt: now, retries: 0,
        });
        await persistIfMissing({
          id: `pse_sync_${reversalRecord.id}_reverse_create_${sourceRecord.id}`,
          sourceType: 'transaction', sourceId: reversalRecord.id, effectType: 'SYNC_ENQUEUE',
          payload: { action: 'CREATE', trx: reversalRecord, operationId: reversalSyncOperationId },
          createdAt: now, retries: 0,
        });
      };
      if (source.reversalTransactionId) {
        if (source.status !== 'reversed' || linkedReversals.length !== 1) {
          throw new Error('حالة عكس القيد غير متسقة؛ يلزم فحص سجل التدقيق قبل المتابعة');
        }
        const existingReversal = linkedReversals[0];
        if (!existingReversal || existingReversal.id !== source.reversalTransactionId) {
          throw new Error('رابط القيد العكسي لا يطابق السجل المرتبط؛ رُفضت إعادة العملية لحماية الدفتر');
        }

        const sourceAccount = await transaction.table('accounts').get(source.accountId) as Account | undefined;
        if (!sourceAccount) throw new Error('الحساب المرتبط بالقيد الأصلي غير موجود؛ رُفضت إعادة العملية');
        if (existingReversal.accountId !== source.accountId) {
          throw new Error('حساب القيد العكسي لا يطابق حساب القيد الأصلي؛ رُفضت إعادة العملية');
        }
        if (existingReversal.status !== 'posted' || existingReversal.reversalOfTransactionId !== source.id) {
          throw new Error('حالة أو رابط القيد العكسي غير صالح؛ رُفضت إعادة العملية');
        }
        const expectedType = source.type === 'debit' ? 'credit' : source.type === 'credit' ? 'debit' : undefined;
        if (!expectedType || existingReversal.type !== expectedType) {
          throw new Error('نوع القيد العكسي لا يعاكس نوع القيد الأصلي؛ رُفضت إعادة العملية');
        }

        const settings = await transaction.table('settings').get('currency');
        const sourceCurrency = resolveRequiredCurrency({
          transactionCurrency: source.currency,
          accountCurrency: sourceAccount.currency,
          systemCurrency: settings?.value || 'YER',
        });
        const reversalCurrency = resolveRequiredCurrency({
          transactionCurrency: existingReversal.currency,
          accountCurrency: sourceAccount.currency,
          systemCurrency: settings?.value || 'YER',
        });
        if (sourceCurrency !== reversalCurrency || (sourceAccount.currency && sourceCurrency !== sourceAccount.currency)) {
          throw new Error('عملة القيد العكسي لا تطابق عملة القيد الأصلي والحساب؛ رُفضت إعادة العملية');
        }

        const sourceAmountMinor = source.amountMinor ?? decimalToMinor(source.amount, sourceCurrency);
        const reversalAmountMinor = existingReversal.amountMinor ?? decimalToMinor(existingReversal.amount, reversalCurrency);
        if (!isValidMinorUnit(sourceAmountMinor) || sourceAmountMinor <= 0 ||
            !isValidMinorUnit(reversalAmountMinor) || reversalAmountMinor !== sourceAmountMinor) {
          throw new Error('المبلغ بوحداته الصغرى غير متطابق بين القيدين؛ رُفضت إعادة العملية');
        }
        try {
          assertDualMoneyRepresentation(source.amount, sourceAmountMinor, sourceCurrency, source.moneyRepresentation);
          assertDualMoneyRepresentation(existingReversal.amount, reversalAmountMinor, reversalCurrency, existingReversal.moneyRepresentation);
        } catch {
          throw new Error('التمثيل المالي العشري للقيدين غير صالح؛ رُفضت إعادة العملية');
        }
        if (existingReversal.amount !== source.amount ||
            existingReversal.moneyRepresentation !== source.moneyRepresentation) {
          throw new Error('التمثيل المالي للقيد العكسي لا يطابق الأصل؛ رُفضت إعادة العملية');
        }

        reversal = existingReversal;
        sourceAfter = source;
        accountAfter = sourceAccount;
        await persistReversalSyncIntents(source, existingReversal);
        return;
      }
      if (linkedReversals.length > 0) throw new Error('يوجد قيد عكسي مرتبط دون رابط على القيد الأصلي');
      const sourceStatus = source.status || 'posted';
      if (sourceStatus !== 'posted') throw new Error('يمكن عكس القيود المرحلة (POSTED) فقط');

      const account = await transaction.table('accounts').get(source.accountId) as Account | undefined;
      if (!account) throw new Error('الحساب المرتبط بالقيد الأصلي غير موجود');
      const settings = await transaction.table('settings').get('currency');
      const currency = resolveRequiredCurrency({
        transactionCurrency: source.currency,
        accountCurrency: account.currency,
        systemCurrency: settings?.value || 'YER',
      });
      if (account.currency && account.currency !== currency) {
        throw new Error('عملة القيد الأصلي لا تطابق عملة الحساب؛ أوقف العكس لحماية الرصيد');
      }
      const amountMinor = source.amountMinor ?? decimalToMinor(source.amount, currency);
      if (!isValidMinorUnit(amountMinor) || amountMinor <= 0) {
        throw new Error('مبلغ القيد الأصلي غير صالح ولا يمكن عكسه بأمان');
      }
      // Verify the original decimal/minor pair before creating a mirror; legacy exceptions require the row marker.
      assertDualMoneyRepresentation(source.amount, amountMinor, currency, source.moneyRepresentation);
      const reversalId = `trx_reverse_${id}`;
      const reversalRecord: Transaction = {
        id: reversalId,
        accountId: source.accountId,
        type: source.type === 'debit' ? 'credit' : 'debit',
        amountMinor,
        // A migrated legacy source must keep its historical decimal representation on the mirror entry.
        amount: source.moneyRepresentation === 'legacy-2dp' ? source.amount : minorToDecimal(amountMinor, currency),
        currency,
        moneyRepresentation: source.moneyRepresentation,
        date: now.slice(0, 10),
        note: `عكس القيد ${id}: ${normalizedReason}`,
        operationId: reversalOperationId,
        status: 'posted',
        postedAt: now,
        postedBy: currentActor.id,
        reversalOfTransactionId: id,
        createdAt: now,
        updatedAt: now,
      };
      const updatedSource: Transaction = {
        ...source,
        status: 'reversed',
        reversalTransactionId: reversalId,
        reversedAt: now,
        reversedBy: currentActor.id,
        updatedAt: now,
      };

      await txTable.add(reversalRecord);
      await txTable.put(updatedSource);
      await this.recalculateAccountBalanceIncremental(source.accountId, {
        amountMinor,
        type: reversalRecord.type,
        action: 'add',
        date: reversalRecord.date,
      }, currency, transaction);

      await financialAuditService.logFinancialEvent({
        eventType: 'TRANSACTION_REVERSE',
        targetType: 'transaction',
        targetId: id,
        amountMinor,
        currency,
        operationId: reversalOperationId,
        beforeState: {
          amountMinor, accountId: source.accountId, type: source.type, revision: source.id,
        },
        afterState: {
          amountMinor, accountId: source.accountId, type: reversalRecord.type, revision: reversalRecord.id,
        },
        metadata: { reason: normalizedReason, reversalTransactionId: reversalId, actorId: currentActor.id },
        tx: transaction,
      });
      sourceAfter = updatedSource;
      reversal = reversalRecord;
      accountAfter = await transaction.table('accounts').get(source.accountId);
      // Persist both sync intents in the same Dexie commit as the reversal and audit event.
      await persistReversalSyncIntents(updatedSource, reversalRecord);
    });

    if (!sourceAfter || !reversal || !accountAfter) throw new Error('تعذر إكمال عملية عكس القيد');

    // Always attempt both post-commit sync intents. A failure to persist one outbox
    // item must not prevent the other intent from being attempted.
    const postCommitErrors: unknown[] = [];
    try {
      // Use a distinct queue idempotency key for UPDATE while preserving the
      // source transaction's original operationId inside its business payload.
      await this.postProcessTransaction(
        sourceAfter,
        'UPDATE',
        currentActor,
        accountAfter,
        undefined,
        `${reversalOperationId}_source_update`,
        true
      );
    } catch (error) {
      postCommitErrors.push(error);
    }
    try {
      await this.postProcessTransaction(reversal, 'CREATE', currentActor, accountAfter, undefined, undefined, true);
    } catch (error) {
      postCommitErrors.push(error);
    }
    if (postCommitErrors.length) {
      throw new AggregateError(
        postCommitErrors,
        'The reversal was committed locally, but one or more post-commit sync intents could not be queued or persisted.'
      );
    }
    return reversal;
  }


  /**
   * Updates an existing transaction and updates balances of all affected accounts.
   */
  async updateTransaction(id: string, dto: UpdateTransactionDTO, actor?: AuditActor, options?: { isRemote?: boolean }): Promise<Transaction> {
    const currentActor = actor || rbacGuard.getActiveActor();

    await rbacGuard.assertPermission('transactions:update', {
      actor: currentActor,
      targetType: 'transaction',
      targetId: id,
      details: `تعديل القيد المالي رقم ${id}`,
    });

    // Initial lookup is only a fast not-found check. Never use this snapshot
    // for status validation, balance calculations, or audit state.
    const existing = await db.transactions.get(id);
    if (!existing) throw new Error(`العملية رقم ${id} غير موجودة`);

    if (options?.isRemote && !this.isInsideSyncApply()) {
      throw new Error('isRemote ممنوع خارج محرك المزامنة (syncEngine)');
    }

    const freshSettings = await settingsRepository.getSettings();
    const activeDb = getDb();
    const { updatedTrx, targetAccount } = await activeDb.transaction('rw', activeDb.transactions, activeDb.accounts, activeDb.financialAuditLogs, activeDb.pendingSideEffects, async (transaction) => {
      // Authoritative read and immutable-ledger validation are atomic with write.
      const freshTrx = await transaction.table('transactions').get(id) as Transaction | undefined;
      if (!freshTrx) throw new Error(`العملية رقم ${id} غير موجودة`);

      const currentStatus = freshTrx.status || 'posted'; // Legacy policy: missing = POSTED
      if (!options?.isRemote) {
        if (!this.canEditTransaction(freshTrx)) {
          throw new Error('لا يمكن تعديل عملية مرحلة (POSTED) أو معكوسة (REVERSED)');
        }
      } else {
        if (currentStatus === 'reversed') {
          throw new Error('لا يمكن تعديل قيد معكوس (REVERSED) حتى من المزامنة');
        }
        if (currentStatus === 'posted' && !this.isOnlyMetadataChange(freshTrx, dto)) {
          throw new Error('لا يمكن تعديل الحقول المالية لقيد مرحّل (POSTED) عبر المزامنة. الحقول المسموحة: الملاحظة، رقم الفاتورة، المستند');
        }
      }

      const oldAccountId = freshTrx.accountId;
      const targetAccountId = dto.accountId || oldAccountId;
      const account = await transaction.table('accounts').get(targetAccountId) as Account | undefined;
      if (!account) throw new Error('الحساب المرتبط غير موجود');

      const activeCurrency = resolveRequiredCurrency({
        transactionCurrency: dto.currency,
        accountCurrency: account.currency,
        systemCurrency: freshSettings.currency,
      });
      if (account.currency && activeCurrency !== account.currency) {
        throw new Error(`[Financial Safety] لا يمكن نقل/تعديل المعاملة بعملة ${activeCurrency} على حساب عملته ${account.currency}`);
      }

      const hasFinancialInput = dto.amountMinor !== undefined || dto.amount !== undefined;
      // The migration marker may authorize only the exact unchanged legacy pair on its original currency.
      // Any financial edit must pass the canonical validator and clears the historical exception.
      const canPreserveLegacyRepresentation = !hasFinancialInput || (
        dto.amount !== undefined &&
        dto.amountMinor !== undefined &&
        dto.amount === freshTrx.amount &&
        dto.amountMinor === freshTrx.amountMinor &&
        activeCurrency === (freshTrx.currency || account.currency || freshSettings.currency)
      );
      const financialRepresentation = canPreserveLegacyRepresentation ? freshTrx.moneyRepresentation : undefined;
      let financial;
      if (hasFinancialInput) {
        financial = validateAndResolveFinancialAmount(
          dto.amount,
          dto.amountMinor,
          activeCurrency,
          financialRepresentation
        );
      } else {
        financial = { amount: freshTrx.amount, amountMinor: freshTrx.amountMinor };
      }

      const finalUpdatedTrx: Transaction = {
        ...freshTrx,
        accountId: targetAccountId,
        type: dto.type || freshTrx.type,
        amount: financial.amount,
        amountMinor: financial.amountMinor,
        currency: activeCurrency,
        moneyRepresentation: canPreserveLegacyRepresentation ? freshTrx.moneyRepresentation : undefined,
        date: dto.date || freshTrx.date,
        note: dto.note !== undefined ? (dto.note.trim() || undefined) : freshTrx.note,
        receiptNumber: dto.receiptNumber !== undefined ? (dto.receiptNumber.trim() || undefined) : freshTrx.receiptNumber,
        updatedAt: new Date().toISOString(),
      };

      await transaction.table('transactions').put(finalUpdatedTrx);

      // Keep the sync intent in the same commit as the financial update.
      if (!options?.isRemote) {
        await transaction.table('pendingSideEffects').put({
          id: `pse_sync_${id}`,
          sourceType: 'transaction',
          sourceId: id,
          effectType: 'SYNC_ENQUEUE',
          payload: { action: 'UPDATE', trx: finalUpdatedTrx, operationId: finalUpdatedTrx.operationId || id },
          createdAt: finalUpdatedTrx.updatedAt,
          retries: 0,
        });
      }

      const statusChanged = currentStatus !== (finalUpdatedTrx.status || 'posted');
      const amountChanged = freshTrx.amountMinor !== finalUpdatedTrx.amountMinor;
      const typeChanged = freshTrx.type !== finalUpdatedTrx.type;
      const accountChanged = oldAccountId !== targetAccountId;

      if (statusChanged || amountChanged || typeChanged || accountChanged) {
        await this.recalculateAccountBalance(oldAccountId, activeCurrency, transaction);
        if (accountChanged) {
          await this.recalculateAccountBalance(targetAccountId, activeCurrency, transaction);
        }
      }

      await financialAuditService.logFinancialEvent({
        eventType: 'TRANSACTION_UPDATE',
        targetType: 'transaction',
        targetId: id,
        amountMinor: finalUpdatedTrx.amountMinor,
        currency: activeCurrency,
        operationId: finalUpdatedTrx.operationId,
        beforeState: {
          amountMinor: freshTrx.amountMinor || 0,
          accountId: freshTrx.accountId,
          type: freshTrx.type,
          revision: freshTrx.id,
        },
        afterState: {
          amountMinor: finalUpdatedTrx.amountMinor,
          accountId: finalUpdatedTrx.accountId,
          type: finalUpdatedTrx.type,
          revision: finalUpdatedTrx.id,
        },
        tx: transaction
      });

      return { updatedTrx: finalUpdatedTrx, targetAccount: account };
    });

    await this.postProcessTransaction(updatedTrx, 'UPDATE', currentActor, targetAccount, options);
    return updatedTrx;
  }

  async deleteTransaction(id: string, actor?: AuditActor, options?: { isRemote?: boolean }): Promise<boolean> {
    const currentActor = actor || rbacGuard.getActiveActor();

    await rbacGuard.assertPermission('transactions:delete', {
      actor: currentActor,
      targetType: 'transaction',
      targetId: id,
      details: `حذف القيد المالي رقم ${id}`,
    });

    // Initial lookup is only an optimization; state is re-read and revalidated
    // under the same Dexie read-write transaction that performs deletion.
    const existing = await db.transactions.get(id);
    if (!existing) return false;

    if (options?.isRemote && !this.isInsideSyncApply()) {
      throw new Error('isRemote ممنوع خارج محرك المزامنة (syncEngine)');
    }

    const fallbackSystemCurrency = await settingsRepository.get<CurrencyCode>('currency', 'YER');
    const activeDb = getDb();
    const deletedTransaction = await activeDb.transaction('rw', activeDb.transactions, activeDb.accounts, activeDb.financialAuditLogs, activeDb.settings, activeDb.pendingSideEffects, async (transaction) => {
      const trxToDelete = await transaction.table('transactions').get(id) as Transaction | undefined;
      if (!trxToDelete) return undefined;

      const currentStatus = trxToDelete.status || 'posted'; // Legacy policy: missing = POSTED
      if (!options?.isRemote) {
        if (!this.canDeleteTransaction(trxToDelete)) {
          throw new Error('لا يمكن حذف عملية مرحلة (POSTED) أو معكوسة (REVERSED)');
        }
      } else {
        if (currentStatus === 'posted') {
          throw new Error('لا يمكن حذف قيد مرحّل (POSTED) عبر المزامنة. يجب إنشاء قيد عكسي بدلاً من ذلك');
        }
        if (currentStatus === 'reversed') {
          throw new Error('لا يمكن حذف قيد معكوس (REVERSED)');
        }
        // Only DRAFT transactions may be deleted through Sync.
      }

      const currencyEntry = await transaction.table('settings').get('currency');
      const systemCurrency = (currencyEntry?.value || fallbackSystemCurrency || 'YER') as CurrencyCode;
      const activeCurrency = resolveRequiredCurrency({
        transactionCurrency: trxToDelete.currency,
        systemCurrency,
      });

      await transaction.table('transactions').delete(id);

      // POSTED is rejected above for local and remote deletion. Keep the
      // defensive balance correction tied exclusively to the fresh snapshot.
      if (currentStatus === 'posted') {
        await this.recalculateAccountBalanceIncremental(trxToDelete.accountId, {
          amountMinor: trxToDelete.amountMinor,
          type: trxToDelete.type,
          action: 'subtract',
          date: trxToDelete.date
        }, activeCurrency, transaction);
      }

      await financialAuditService.logFinancialEvent({
        eventType: 'TRANSACTION_DELETE',
        targetType: 'transaction',
        targetId: id,
        amountMinor: trxToDelete.amountMinor,
        currency: activeCurrency,
        operationId: trxToDelete.operationId,
        beforeState: {
          amountMinor: trxToDelete.amountMinor || 0,
          accountId: trxToDelete.accountId,
          type: trxToDelete.type,
          revision: trxToDelete.id,
        },
        tx: transaction
      });

      try {
        const existingTombstones = await transaction.table('settings').get('hisabati_permanent_tombstones');
        const list = existingTombstones && Array.isArray(existingTombstones.value) ? existingTombstones.value : [];
        if (!list.some((t: any) => t.id === id)) {
          list.push({ id, entityType: 'transaction', deletedAt: new Date().toISOString() });
          await transaction.table('settings').put({
            id: 'hisabati_permanent_tombstones',
            key: 'hisabati_permanent_tombstones',
            value: list,
            updatedAt: new Date().toISOString(),
          });
        }
      } catch (e) {
        console.warn('Permanent tombstone write warning:', e);
      }

      // Persist DELETE intent in the same Dexie transaction as the local deletion.
      // Use a distinct idempotency key so an older pending CREATE is never mistaken for DELETE.
      if (!options?.isRemote) {
        const deleteOperationId = `${trxToDelete.operationId || trxToDelete.id}_delete`;
        await transaction.table('pendingSideEffects').put({
          id: `pse_sync_${trxToDelete.id}_delete`,
          sourceType: 'transaction',
          sourceId: trxToDelete.id,
          effectType: 'SYNC_ENQUEUE',
          payload: { action: 'DELETE', trx: { id: trxToDelete.id }, operationId: deleteOperationId },
          createdAt: new Date().toISOString(),
          retries: 0,
        });
      }
      return trxToDelete;
    });

    if (deletedTransaction && !options?.isRemote) {
      const deleteOperationId = `${deletedTransaction.operationId || deletedTransaction.id}_delete`;
      await this.enqueueSyncMutation('transaction', id, 'DELETE', { id }, deleteOperationId);
    }

    return Boolean(deletedTransaction);
  }

  /**
   * Authoritative balance rebuild from complete ledger history.
   * STABLE SOURCE OF TRUTH (O(N) Complexity).
   */
  async recalculateAccountBalance(accountId: string, currency?: CurrencyCode, tx?: any): Promise<Account | undefined> {
    const database = tx || db;
    const account = await database.table('accounts').get(accountId);
    if (!account) return undefined;

    const transactions = await database.table('transactions')
      .where('accountId')
      .equals(accountId)
      .toArray();

    const metrics = computeAccountMetricsFromTransactions(transactions, currency);
    const now = new Date().toISOString();

    const updatedFields = {
      currentBalance: metrics.currentBalance,
      currentBalanceMinor: metrics.currentBalanceMinor,
      totalDebit: metrics.totalDebit,
      totalDebitMinor: metrics.totalDebitMinor,
      totalCredit: metrics.totalCredit,
      totalCreditMinor: metrics.totalCreditMinor,
      transactionCount: metrics.transactionCount,
      lastTransactionDate: metrics.lastTransactionDate,
      updatedAt: now,
    };

    await database.table('accounts').update(accountId, updatedFields);
    return await database.table('accounts').get(accountId);
  }

  /**
   * Optimized incremental balance update (O(1) Complexity).
   * Used for standard Create/Post/Delete-posted paths.
   */
  async recalculateAccountBalanceIncremental(
    accountId: string, 
    delta: { amountMinor: number; type: TransactionType; action: 'add' | 'subtract'; date?: string },
    currency?: CurrencyCode, 
    tx?: any
  ): Promise<Account | undefined> {
    const database = tx || db;
    const account = await database.table('accounts').get(accountId);
    if (!account) return undefined;

    const updatedFields = applyTransactionDelta(account, delta, currency);
    
    // Safety check: if drift is detected or invariants are broken, fallback to O(N) authoritative rebuild
    if (updatedFields.isInconsistent) {
      console.warn(`[TransactionEngine] Delta inconsistency detected for account ${accountId}. Falling back to authoritative rebuild.`);
      return await this.recalculateAccountBalance(accountId, currency, database);
    }

    // Secondary safety check for transactionCount
    if (updatedFields.transactionCount! < 0) {
      return await this.recalculateAccountBalance(accountId, currency, database);
    }

    // Remove diagnostic fields before DB persistence to avoid record leakage
    const { isInconsistent, ...accountUpdate } = updatedFields;

    await database.table('accounts').update(accountId, accountUpdate);
    return { ...account, ...accountUpdate } as Account;
  }

  /**
   * Recalculates all balances for every account in the database from scratch in optimized batches.
   * Does NOT alter or delete any transaction records. (PERF-01)
   */
  async recalculateAllBalances(currency?: CurrencyCode): Promise<{ accountsUpdated: number }> {
    const systemCurrency = await settingsRepository.get<CurrencyCode>('currency', 'YER');

    // Recalculate each account in its own ledger currency. A global/system currency
    // must never be applied to every account because that mixes minor-unit scales.
    const fallbackCurrency = currency || systemCurrency;
    const allAccounts = await db.accounts.toArray();
    let count = 0;

    const batchSize = 50;
    for (let i = 0; i < allAccounts.length; i += batchSize) {
      const batch = allAccounts.slice(i, i + batchSize);
      await Promise.all(
        batch.map(async (acc) => {
          const accountCurrency = resolveRequiredCurrency({
            accountCurrency: acc.currency,
            systemCurrency: fallbackCurrency,
          });
          await this.recalculateAccountBalance(acc.id, accountCurrency);
        })
      );
      count += batch.length;
    }

    return { accountsUpdated: count };
  }

  /**
   * Generates a full account statement with progressive derived running balances.
   */
  async getAccountStatement(accountId: string, currency?: CurrencyCode): Promise<{
    account: Account;
    transactions: StatementItem[];
    summary: {
      totalDebit: number;
      totalCredit: number;
      netBalance: number;
      totalDebitMinor: number;
      totalCreditMinor: number;
      netBalanceMinor: number;
      count: number;
    };
  }> {
    const account = await db.accounts.get(accountId);
    if (!account) {
      throw new Error('الحساب غير موجود');
    }

    const systemCurrency = await settingsRepository.get<CurrencyCode>('currency', 'YER');

    const activeCurrency = resolveRequiredCurrency({
      transactionCurrency: currency,
      accountCurrency: account.currency,
      systemCurrency,
    });

    const rawTransactions = await db.transactions
      .where('accountId')
      .equals(accountId)
      .reverse()
      .sortBy('date');

    const statementItems = computeStatementRunningBalances(rawTransactions, activeCurrency);
    const metrics = computeAccountMetricsFromTransactions(rawTransactions, activeCurrency);

    return {
      account,
      transactions: statementItems,
      summary: {
        totalDebit: metrics.totalDebit,
        totalCredit: metrics.totalCredit,
        netBalance: metrics.currentBalance,
        totalDebitMinor: metrics.totalDebitMinor,
        totalCreditMinor: metrics.totalCreditMinor,
        netBalanceMinor: metrics.currentBalanceMinor,
        count: metrics.transactionCount,
      },
    };
  }

  /**
   * Returns global transactions summary across all accounts.
   * Optimized: Uses pre-calculated account balances instead of scanning all transactions.
   */
  async getGlobalSummary(currency?: CurrencyCode): Promise<TransactionSummary & {
    totalDebitMinor: number;
    totalCreditMinor: number;
    netBalanceMinor: number;
    byCurrency: Partial<Record<CurrencyCode, { totalDebit: number; totalDebitMinor: number; totalCredit: number; totalCreditMinor: number; netBalance: number; netBalanceMinor: number; totalTransactions: number }>>;
  }> {
    const allAccounts = await db.accounts.toArray();
    const systemCurrency = await settingsRepository.get<CurrencyCode>('currency', 'YER');
    const { minorToDecimal } = await import('../money/converter');
    const byCurrency: Partial<Record<CurrencyCode, { totalDebit: number; totalDebitMinor: number; totalCredit: number; totalCreditMinor: number; netBalance: number; netBalanceMinor: number; totalTransactions: number }>> = {};

    for (const acc of allAccounts) {
      const accountCurrency = resolveRequiredCurrency({ accountCurrency: acc.currency, systemCurrency });
      const group = byCurrency[accountCurrency] || {
        totalDebitMinor: 0, totalCreditMinor: 0, netBalanceMinor: 0,
        totalDebit: 0, totalCredit: 0, netBalance: 0, totalTransactions: 0,
      };
      group.totalDebitMinor += acc.totalDebitMinor || 0;
      group.totalCreditMinor += acc.totalCreditMinor || 0;
      group.netBalanceMinor = group.totalDebitMinor - group.totalCreditMinor;
      group.totalTransactions += acc.transactionCount || 0;
      group.totalDebit = minorToDecimal(group.totalDebitMinor, accountCurrency);
      group.totalCredit = minorToDecimal(group.totalCreditMinor, accountCurrency);
      group.netBalance = minorToDecimal(group.netBalanceMinor, accountCurrency);
      byCurrency[accountCurrency] = group;
    }

    // Legacy scalar fields represent exactly one currency (requested or system default), never a cross-currency sum.
    const activeCurrency = resolveRequiredCurrency({ transactionCurrency: currency, systemCurrency });
    const selected = byCurrency[activeCurrency] || {
      totalDebit: 0, totalDebitMinor: 0, totalCredit: 0, totalCreditMinor: 0,
      netBalance: 0, netBalanceMinor: 0, totalTransactions: 0,
    };
    return {
      ...selected,
      totalTransactions: allAccounts.reduce((sum, account) => sum + (account.transactionCount || 0), 0),
      currency: activeCurrency,
      byCurrency,
    };
  }

  /**
   * Safe offline-first sync mutation enqueueing.
   * Uses dynamic import to prevent any circular dependency risks at module load time.
   */
  private async enqueueSyncMutation(
    entityType: 'transaction',
    entityId: string,
    operation: 'CREATE' | 'UPDATE' | 'DELETE',
    payload?: any,
    operationId?: string
  ): Promise<void> {
    try {
      const { syncEngine } = await import('./syncEngine.service');
      await syncEngine.enqueueMutation(entityType, entityId, operation, payload, operationId);

      // Remove the transactional outbox row only after the sync queue confirms
      // that the intent is durably enqueued.
      await db.pendingSideEffects
        .where('sourceId')
        .equals(entityId)
        .filter(item =>
          item.effectType === 'SYNC_ENQUEUE' &&
          item.sourceType === entityType &&
          item.payload?.operationId === operationId
        )
        .delete();
    } catch (enqueueError: any) {
      // A committed local mutation must never lose its sync intent silently.
      // Reuse the atomic outbox row when present; otherwise persist a fallback.
      try {
        const existing = await db.pendingSideEffects
          .where('sourceId')
          .equals(entityId)
          .filter(item =>
            item.effectType === 'SYNC_ENQUEUE' &&
            item.sourceType === entityType &&
            item.payload?.operationId === operationId
          )
          .first();

        if (!existing) {
          await db.pendingSideEffects.add({
            id: 'pse_' + Date.now() + '_' + Math.random().toString(36).slice(2, 10),
            sourceType: entityType,
            sourceId: entityId,
            effectType: 'SYNC_ENQUEUE',
            payload: { action: operation, trx: payload, operationId },
            createdAt: new Date().toISOString(),
            retries: 0,
            lastError: enqueueError?.message || String(enqueueError),
          });
        }

        const { processPendingSideEffects } = await import('./pendingSideEffects.worker');
        void processPendingSideEffects();
      } catch (fallbackError: any) {
        throw new AggregateError(
          [enqueueError, fallbackError],
          'Sync queue enqueue failed and the durable pending side effect could not be stored.'
        );
      }
    }
  }
}

export const transactionEngine = new FinancialTransactionEngine();
