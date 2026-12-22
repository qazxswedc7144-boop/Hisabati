import 'fake-indexeddb/auto';
import { db } from '../database/db';
import { transactionEngine } from '../services/transactionEngine.service';
import { integrityService } from '../services/integrity.service';
import { syncEngine } from '../services/syncEngine.service';
import { tenantService } from '../services/TenantService';
import { Transaction, TransactionStatus } from '@/shared/types';
import { getReversalPairIntegrityIssues } from '../utils/financial';

export interface ImmutableLedgerTestResult {
  total: number;
  passed: number;
  failed: number;
  results: { id: number; title: string; passed: boolean; error?: string }[];
}

export const ImmutableLedgerTestSuite = {
  async runAll(): Promise<ImmutableLedgerTestResult> {
    const results: { id: number; title: string; passed: boolean; error?: string }[] = [];
    const addResult = (id: number, title: string, passed: boolean, error?: string) => {
      results.push({ id, title, passed, error });
    };

    try {
      await tenantService.switchToLocalMode();
      
      const testAccountId = 'acc_ledger_full_test_' + Date.now();
      // Setup Account
      await db.accounts.add({
        id: testAccountId,
        name: 'حساب اختبار Ledger الشامل',
        currency: 'YER',
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        archived: 0,
        currentBalance: 0,
        currentBalanceMinor: 0,
        totalDebit: 0,
        totalDebitMinor: 0,
        totalCredit: 0,
        totalCreditMinor: 0,
        transactionCount: 0,
      });

      // A. Create DRAFT -> Balance doesn't change
      const trxDraft = await transactionEngine.createTransaction({
        accountId: testAccountId,
        type: 'debit',
        amount: 1000,
        status: 'draft',
        date: '2026-01-01',
        operationId: 'op_draft_bal_' + Date.now()
      });
      const accA = await db.accounts.get(testAccountId);
      addResult(1, 'إنشاء مسودة (DRAFT) لا يؤثر على الرصيد', accA?.currentBalanceMinor === 0);

      // B. Edit DRAFT -> Allowed
      await transactionEngine.updateTransaction(trxDraft.id, { amount: 1500 });
      const updatedDraft = await db.transactions.get(trxDraft.id);
      addResult(2, 'تعديل المسودة (DRAFT) مسموح', updatedDraft?.amount === 1500);

      // C. Delete DRAFT -> Allowed
      const draftToDelete = await transactionEngine.createTransaction({
        accountId: testAccountId,
        type: 'debit',
        amount: 500,
        status: 'draft',
        date: '2026-01-01'
      });
      const deleted = await transactionEngine.deleteTransaction(draftToDelete.id);
      addResult(3, 'حذف المسودة (DRAFT) مسموح', deleted === true);

      // D. DRAFT -> POSTED -> Balance changes once
      const beforePostAcc = await db.accounts.get(testAccountId);
      await transactionEngine.postTransaction(trxDraft.id);
      const afterPostAcc = await db.accounts.get(testAccountId);
      const afterPostTrx = await db.transactions.get(trxDraft.id);
      addResult(4, 'التحويل من مسودة إلى مرحلة (POSTED) يُحدث الرصيد', 
        afterPostAcc?.currentBalanceMinor === 1500 && afterPostTrx?.status === 'posted'
      );

      // E. POSTED -> update -> Rejected
      let editError = '';
      try {
        await transactionEngine.updateTransaction(trxDraft.id, { amount: 2000 });
      } catch (e: any) { editError = e.message; }
      addResult(5, 'يمنع تعديل عملية مرحلة (POSTED)', editError.includes('لا يمكن تعديل'));

      // F. POSTED -> delete -> Rejected
      let deleteError = '';
      try {
        await transactionEngine.deleteTransaction(trxDraft.id);
      } catch (e: any) { deleteError = e.message; }
      addResult(6, 'يمنع حذف عملية مرحلة (POSTED)', deleteError.includes('لا يمكن حذف'));

      // G. POSTED -> DRAFT -> Rejected
      let toDraftError = '';
      try {
        await transactionEngine.updateTransaction(trxDraft.id, { status: 'draft' } as any);
      } catch (e: any) { toDraftError = e.message; }
      addResult(7, 'يمنع تحويل عملية مرحلة إلى مسودة', toDraftError.includes('لا يمكن تحويل') || toDraftError.includes('لا يمكن تعديل'));

      // H. REVERSED -> update -> Rejected
      const trxReversedId = 'trx_rev_' + Date.now();
      await db.transactions.add({
        id: trxReversedId,
        accountId: testAccountId,
        type: 'debit',
        amount: 2000,
        amountMinor: 2000,
        currency: 'YER',
        status: 'reversed',
        date: '2026-01-01',
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        operationId: 'op_rev_test_' + Date.now()
      });
      let revUpdateError = '';
      try {
        await transactionEngine.updateTransaction(trxReversedId, { amount: 3000 });
      } catch (e: any) { revUpdateError = e.message; }
      addResult(8, 'يمنع تعديل عملية معكوسة (REVERSED)', revUpdateError.includes('لا يمكن تعديل'));

      // I. REVERSED -> delete -> Rejected
      let revDeleteError = '';
      try {
        await transactionEngine.deleteTransaction(trxReversedId);
      } catch (e: any) { revDeleteError = e.message; }
      addResult(9, 'يمنع حذف عملية معكوسة (REVERSED)', revDeleteError.includes('لا يمكن حذف'));
      // This deliberately malformed legacy fixture is only for the immutability checks above.
      // Remove it before balance reconstruction, which now correctly rejects dangling reversals.
      await db.transactions.delete(trxReversedId);

      // J. POSTED -> postTransaction again -> Idempotent
      const balBeforeDoublePost = (await db.accounts.get(testAccountId))?.currentBalanceMinor;
      await transactionEngine.postTransaction(trxDraft.id);
      const balAfterDoublePost = (await db.accounts.get(testAccountId))?.currentBalanceMinor;
      addResult(10, 'إعادة الترحيل (POST) لعملية مرحلة لا يضاعف الرصيد', balBeforeDoublePost === balAfterDoublePost);

      // REV-003: A posted entry is reversed by a linked opposite posted entry.
      const balanceBeforeReverseSource = (await db.accounts.get(testAccountId))?.currentBalanceMinor || 0;
      const reverseSource = await transactionEngine.createTransaction({
        accountId: testAccountId, type: 'debit', amount: 250, status: 'posted',
        date: '2026-01-02', operationId: 'rev003_source_' + Date.now(),
      });
      const reverseActor = { id: 'rev003_owner', name: 'REV003 Owner', role: 'owner' as const };
      const reversingEntry = await transactionEngine.reverseTransaction(reverseSource.id, 'تصحيح قيد تجريبي', reverseActor);
      const sourceAfterReverse = await db.transactions.get(reverseSource.id);
      const afterReverse = await db.accounts.get(testAccountId);
      const reversalInvariant = Boolean(
        sourceAfterReverse?.status === 'reversed' &&
        sourceAfterReverse.reversalTransactionId === reversingEntry.id &&
        reversingEntry.reversalOfTransactionId === reverseSource.id &&
        reversingEntry.type === 'credit' && reversingEntry.status === 'posted' &&
        afterReverse?.currentBalanceMinor === balanceBeforeReverseSource
      );
      addResult(18, 'REV-003: إنشاء قيد معاكس مرتبط يحافظ على الأصل ويعيد صافي الرصيد', reversalInvariant,
        JSON.stringify({ sourceStatus: sourceAfterReverse?.status, sourceLink: sourceAfterReverse?.reversalTransactionId,
          reversalId: reversingEntry.id, reversalLink: reversingEntry.reversalOfTransactionId,
          reversalType: reversingEntry.type, reversalStatus: reversingEntry.status,
          balanceBeforeSource: balanceBeforeReverseSource, balanceAfter: afterReverse?.currentBalanceMinor }));

      // Rebuilding from the full ledger must count both the reversed source and its posted mirror.
      const rebuiltAccountAfterReverse = await transactionEngine.recalculateAccountBalance(testAccountId, 'YER');
      addResult(
        28,
        'REV-003: إعادة بناء الرصيد من الدفتر تحتسب الأصل المعكوس والقيد العكسي معاً',
        rebuiltAccountAfterReverse?.currentBalanceMinor === balanceBeforeReverseSource
      );

      // The statement must show the same net balance and progressive effect of both ledger entries.
      const statementAfterReverse = await transactionEngine.getAccountStatement(testAccountId, 'YER');
      const sourceStatementRow = statementAfterReverse.transactions.find(t => t.id === reverseSource.id);
      const reversalStatementRow = statementAfterReverse.transactions.find(t => t.id === reversingEntry.id);
      addResult(
        29,
        'REV-003: كشف الحساب يحتسب طرفي العكس في الرصيد الجاري دون أثر صافٍ',
        statementAfterReverse.summary.netBalanceMinor === balanceBeforeReverseSource &&
          sourceStatementRow?.runningBalanceMinor === balanceBeforeReverseSource + (reverseSource.amountMinor || 250) &&
          reversalStatementRow?.runningBalanceMinor === balanceBeforeReverseSource
      );

      const integritySource: Transaction = {
        id: 'pair_integrity_source', accountId: 'pair_integrity_account', type: 'debit',
        amount: 12.5, amountMinor: 1250, currency: 'USD', date: '2026-01-01',
        createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
        status: 'reversed', reversalTransactionId: 'pair_integrity_reversal',
      };
      const integrityReversal: Transaction = {
        id: 'pair_integrity_reversal', accountId: 'pair_integrity_account', type: 'credit',
        amount: 12.5, amountMinor: 1250, currency: 'USD', date: '2026-01-02',
        createdAt: '2026-01-02T00:00:00.000Z', updatedAt: '2026-01-02T00:00:00.000Z',
        status: 'posted', reversalOfTransactionId: 'pair_integrity_source',
      };
      const validPairAccepted = getReversalPairIntegrityIssues([integritySource, integrityReversal], 'USD').length === 0;
      const pairCorruptions: Array<{ mutate?: Partial<Transaction>; rows?: Transaction[] }> = [
        { rows: [integritySource] },
        { mutate: { status: 'draft' } },
        { mutate: { reversalOfTransactionId: 'wrong_source' } },
        { mutate: { accountId: 'wrong_account' } },
        { mutate: { type: 'debit' } },
        { mutate: { currency: 'SAR' } },
        { rows: [{ ...integritySource, currency: 'SAR' }, { ...integrityReversal, currency: 'SAR' }] },
        { mutate: { amountMinor: 1251 } },
        { mutate: { amount: 12.51 } },
        { mutate: { moneyRepresentation: 'legacy-2dp' } },
      ];
      const allPairCorruptionsRejected = pairCorruptions.every(corruption =>
        getReversalPairIntegrityIssues(
          corruption.rows || [integritySource, { ...integrityReversal, ...(corruption.mutate || {}) }],
          'USD'
        ).length > 0
      );
      addResult(30, 'REV-003: التحقق المركزي يقبل الزوج السليم ويرفض الطرف المفقود أو غير المتطابق',
        validPairAccepted && allPairCorruptionsRejected);

      const brokenLedgerSource: Transaction = {
        id: 'broken_reversal_integrity_' + Date.now(),
        accountId: testAccountId,
        type: 'debit',
        amount: 2,
        amountMinor: 2,
        currency: 'YER',
        date: '2026-01-01',
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        status: 'reversed',
        reversalTransactionId: 'missing_reversal_counterpart',
      };
      await db.transactions.add(brokenLedgerSource);
      const brokenLedgerAudit = await integrityService.verifyFinancialIntegrity();
      const reversalPairReported = brokenLedgerAudit.inconsistencies.some(issue =>
        issue.type === 'reversal_pair' && issue.entityId === brokenLedgerSource.id
      );
      await db.transactions.delete(brokenLedgerSource.id);
      addResult(31, 'REV-003: خدمة النزاهة تبلغ عن الطرف العكسي المفقود دون إيقاف الفحص باستثناء',
        !brokenLedgerAudit.valid && reversalPairReported);

      const balanceBeforeRepeatedReversal = (await db.accounts.get(testAccountId))?.currentBalanceMinor;
      const repeatedReversal = await transactionEngine.reverseTransaction(reverseSource.id, 'طلب مكرر', reverseActor);
      const reversalCount = await db.transactions.filter(t => t.reversalOfTransactionId === reverseSource.id).count();
      const balanceAfterRepeatedReversal = (await db.accounts.get(testAccountId))?.currentBalanceMinor;
      addResult(
        19,
        'REV-003: العكس المتكرر idempotent ولا ينشئ قيداً ثانياً أو يغير الرصيد',
        repeatedReversal.id === reversingEntry.id &&
          reversalCount === 1 &&
          balanceAfterRepeatedReversal === balanceBeforeRepeatedReversal
      );

      // A second linked reversal is an integrity conflict, not an idempotent success.
      // Keep the fixture non-posted so it does not alter the account balance.
      const duplicateLinkedReversal: Transaction = {
        ...reversingEntry,
        id: `${reversingEntry.id}_duplicate_link_fixture`,
        status: 'reversed',
      };
      await db.transactions.add(duplicateLinkedReversal);
      const balanceBeforeDuplicateRetry = (await db.accounts.get(testAccountId))?.currentBalanceMinor;
      let duplicateLinkRetryRejected = false;
      try {
        await transactionEngine.reverseTransaction(reverseSource.id, 'رفض روابط العكس المكررة', reverseActor);
      } catch {
        duplicateLinkRetryRejected = true;
      }
      const duplicateLinkedCount = await db.transactions.filter(
        t => t.reversalOfTransactionId === reverseSource.id
      ).count();
      const balanceAfterDuplicateRetry = (await db.accounts.get(testAccountId))?.currentBalanceMinor;
      const sourceAfterDuplicateRetry = await db.transactions.get(reverseSource.id);
      await db.transactions.delete(duplicateLinkedReversal.id);
      addResult(
        27,
        'REV-003: رفض وجود أكثر من قيد عكسي مرتبط دون إنشاء قيد أو تغيير الرصيد',
        duplicateLinkRetryRejected &&
          duplicateLinkedCount === 2 &&
          sourceAfterDuplicateRetry?.reversalTransactionId === reversingEntry.id &&
          balanceAfterDuplicateRetry === balanceBeforeDuplicateRetry
      );

      // Idempotent retry must reject a linked-but-corrupted reversal instead of returning it.
      const idempotencyCorruptions: Array<{ label: string; mutateSource?: Record<string, unknown>; mutateReversal?: Record<string, unknown> }> = [
        { label: 'source status', mutateSource: { status: 'posted' } },
        { label: 'source reversal link', mutateSource: { reversalTransactionId: 'missing_reversal_id' } },
        { label: 'reversal status', mutateReversal: { status: 'draft' } },
        { label: 'account link', mutateReversal: { accountId: 'missing_reversal_account' } },
        { label: 'opposite type', mutateReversal: { type: 'debit' } },
        { label: 'currency', mutateReversal: { currency: 'SAR' } },
        { label: 'minor amount', mutateReversal: { amountMinor: 251 } },
        { label: 'decimal amount', mutateReversal: { amount: 251 } },
        { label: 'money representation', mutateReversal: { moneyRepresentation: 'legacy-2dp' } },
      ];
      const corruptedFixtureIds: string[] = [];
      let allCorruptionsRejected = true;
      for (const corruption of idempotencyCorruptions) {
        const fixtureSource = await transactionEngine.createTransaction({
          accountId: testAccountId, type: 'debit', amount: 25, status: 'posted',
          date: '2026-01-02', operationId: `rev003_idempotency_${corruption.label.replace(/ /g, '_')}_${Date.now()}`,
        }, reverseActor);
        const fixtureReversal = await transactionEngine.reverseTransaction(fixtureSource.id, 'fixture for idempotency integrity', reverseActor);
        corruptedFixtureIds.push(fixtureSource.id, fixtureReversal.id);
        if (corruption.mutateSource) {
          await db.transactions.update(fixtureSource.id, corruption.mutateSource as any);
        }
        if (corruption.mutateReversal) {
          await db.transactions.update(fixtureReversal.id, corruption.mutateReversal as any);
        }
        const reversalRowsBeforeRetry = await db.transactions.filter(t => t.reversalOfTransactionId === fixtureSource.id).count();
        const balanceBeforeRetry = (await db.accounts.get(testAccountId))?.currentBalanceMinor;
        let retryRejected = false;
        try {
          await transactionEngine.reverseTransaction(fixtureSource.id, 'integrity retry must fail closed', reverseActor);
        } catch {
          retryRejected = true;
        }
        const reversalRowsAfterRetry = await db.transactions.filter(t => t.reversalOfTransactionId === fixtureSource.id).count();
        const balanceAfterRetry = (await db.accounts.get(testAccountId))?.currentBalanceMinor;
        if (
          !retryRejected ||
          reversalRowsBeforeRetry !== 1 ||
          reversalRowsAfterRetry !== 1 ||
          balanceAfterRetry !== balanceBeforeRetry
        ) {
          allCorruptionsRejected = false;
        }
      }
      addResult(26, 'REV-003: رفض إعادة العكس عند فساد حالة المصدر أو رابط/حالة/حساب/نوع/عملة/مبلغ القيد العكسي', allCorruptionsRejected);
      await db.transactions.bulkDelete(corruptedFixtureIds);
      await transactionEngine.recalculateAccountBalance(testAccountId, 'YER');

      // REV-002 + REV-003: reversing a marked legacy row must preserve its exact historical decimal pair.
      const legacyReverseSource = await transactionEngine.createTransaction({
        accountId: testAccountId, type: 'debit', amount: 250, status: 'posted',
        date: '2026-01-02', operationId: 'rev003_legacy_source_' + Date.now(),
      });
      await db.transactions.update(legacyReverseSource.id, {
        amount: 2.5,
        moneyRepresentation: 'legacy-2dp',
      } as any);
      const legacyReversal = await transactionEngine.reverseTransaction(
        legacyReverseSource.id,
        'عكس سجل قديم معلّم',
        reverseActor
      );
      const persistedLegacyReversal = await db.transactions.get(legacyReversal.id);
      addResult(
        24,
        'REV-002/003: العكس يحافظ على قيمة السجل القديم وعلامة تمثيله دون إعادة تفسير',
        persistedLegacyReversal?.amount === 2.5 &&
          persistedLegacyReversal.amountMinor === 250 &&
          persistedLegacyReversal.moneyRepresentation === 'legacy-2dp'
      );

      // A marked legacy row with a mismatched minor-unit value must not be reversed.
      const invalidLegacySource = await transactionEngine.createTransaction({
        accountId: testAccountId, type: 'debit', amount: 100, status: 'posted',
        date: '2026-01-02', operationId: 'rev003_invalid_legacy_' + Date.now(),
      });
      await db.transactions.update(invalidLegacySource.id, {
        amount: 1.5,
        amountMinor: 151,
        moneyRepresentation: 'legacy-2dp',
      } as any);
      let invalidLegacyRejected = false;
      try {
        await transactionEngine.reverseTransaction(invalidLegacySource.id, 'رفض تمثيل قديم غير متسق', reverseActor);
      } catch {
        invalidLegacyRejected = true;
      }
      const invalidLegacyAfter = await db.transactions.get(invalidLegacySource.id);
      const invalidLegacyReversalCount = await db.transactions.filter(
        t => t.reversalOfTransactionId === invalidLegacySource.id
      ).count();
      addResult(
        25,
        'REV-002/003: رفض عكس سجل قديم بعلامة صحيحة شكلياً لكن بقيم مالية غير متطابقة',
        invalidLegacyRejected &&
          invalidLegacyAfter?.status === 'posted' &&
          !invalidLegacyAfter.reversalTransactionId &&
          invalidLegacyReversalCount === 0
      );

      // Remove the deliberately corrupted fixture and rebuild the account before later ledger tests.
      await db.transactions.delete(invalidLegacySource.id);
      await transactionEngine.recalculateAccountBalance(testAccountId, 'YER');

      let viewerDenied = false;
      try {
        await transactionEngine.reverseTransaction(reverseSource.id, 'محاولة مشاهد', { id: 'rev003_viewer', name: 'Viewer', role: 'viewer' });
      } catch { viewerDenied = true; }

      addResult(20, 'REV-004: رفض العكس دون صلاحية transactions:reverse', viewerDenied);

      // Dedicated reversal permission: only owner and admin may reverse a posted entry.
      const reversalRoleCases = [
        { role: 'owner' as const, allowed: true },
        { role: 'admin' as const, allowed: true },
        { role: 'accountant' as const, allowed: false },
        { role: 'employee' as const, allowed: false },
        { role: 'viewer' as const, allowed: false },
      ];
      let reversalRoleMatrixValid = true;
      for (const roleCase of reversalRoleCases) {
        const roleSource = await transactionEngine.createTransaction({
          accountId: testAccountId,
          type: 'debit',
          amount: 5,
          status: 'posted',
          date: '2026-01-02',
          operationId: `rev003_role_${roleCase.role}_${Date.now()}`,
        }, reverseActor);
        const roleActor = {
          id: `rev003_${roleCase.role}`,
          name: roleCase.role,
          role: roleCase.role,
        };
        let roleReversal: Transaction | undefined;
        let roleDenied = false;
        try {
          roleReversal = await transactionEngine.reverseTransaction(
            roleSource.id,
            `اختبار صلاحية العكس لدور ${roleCase.role}`,
            roleActor
          );
        } catch {
          roleDenied = true;
        }
        const roleSourceAfter = await db.transactions.get(roleSource.id);
        if (roleCase.allowed) {
          if (!roleReversal || roleSourceAfter?.status !== 'reversed' ||
              roleSourceAfter.reversalTransactionId !== roleReversal.id) {
            reversalRoleMatrixValid = false;
          }
        } else if (!roleDenied || roleSourceAfter?.status !== 'posted' ||
                   roleSourceAfter.reversalTransactionId) {
          reversalRoleMatrixValid = false;
        }

        const cleanupIds = [roleSource.id, ...(roleReversal ? [roleReversal.id] : [])];
        await db.pendingSideEffects.where('sourceId').anyOf(cleanupIds).delete();
        await db.syncQueue.where('entityId').anyOf(cleanupIds).delete();
        await db.transactions.bulkDelete(cleanupIds);
        await transactionEngine.recalculateAccountBalance(testAccountId, 'YER');
      }
      addResult(32, 'REV-004: السماح بالعكس للمالك والمدير فقط ورفض المحاسب والموظف والمشاهد', reversalRoleMatrixValid);

      // DELETE: a failed queue enqueue must retain an atomic durable outbox intent.
      const deleteOutboxDraft = await transactionEngine.createTransaction({
        accountId: testAccountId,
        type: 'debit',
        amount: 7,
        status: 'draft',
        date: '2026-01-02',
        operationId: `rev004_delete_outbox_${Date.now()}`,
      }, reverseActor);
      const originalDeleteEnqueue = syncEngine.enqueueMutation;
      const { pendingSideEffectsWorker: deletePendingSideEffectsWorker } = await import('../services/pendingSideEffects.worker');
      const previousDeleteWorkerProcessing = (deletePendingSideEffectsWorker as any).isProcessing;
      let deleteOutboxPersisted = false;
      let deleteSucceeded = false;
      const deleteOperationId = `${deleteOutboxDraft.operationId || deleteOutboxDraft.id}_delete`;
      try {
        (deletePendingSideEffectsWorker as any).isProcessing = true;
        (syncEngine as any).enqueueMutation = async () => {
          throw new Error('REV004_DELETE_SYNC_QUEUE_OFFLINE');
        };
        deleteSucceeded = await transactionEngine.deleteTransaction(deleteOutboxDraft.id, reverseActor);
        const deleteIntent = await db.pendingSideEffects
          .where('sourceId').equals(deleteOutboxDraft.id)
          .filter(item => item.payload?.operationId === deleteOperationId)
          .first();
        deleteOutboxPersisted = Boolean(
          deleteIntent?.effectType === 'SYNC_ENQUEUE' &&
          deleteIntent.payload?.action === 'DELETE' &&
          deleteIntent.payload?.trx?.id === deleteOutboxDraft.id &&
          !(await db.transactions.get(deleteOutboxDraft.id))
        );
      } finally {
        (syncEngine as any).enqueueMutation = originalDeleteEnqueue;
        (deletePendingSideEffectsWorker as any).isProcessing = previousDeleteWorkerProcessing;
        await db.pendingSideEffects.where('sourceId').equals(deleteOutboxDraft.id).delete();
        await db.syncQueue.where('entityId').equals(deleteOutboxDraft.id).delete();
      }
      addResult(33, 'SYNC-DELETE: حفظ نية DELETE في Outbox ذرياً عند فشل queue', deleteSucceeded && deleteOutboxPersisted);

      // REV-003: Audit failure must roll back source status, reversal row, and balance atomically.
      const atomicSource = await transactionEngine.createTransaction({
        accountId: testAccountId, type: 'debit', amount: 75, status: 'posted',
        date: '2026-01-02', operationId: 'rev003_atomic_source_' + Date.now(),
      });
      const atomicBalanceBefore = (await db.accounts.get(testAccountId))?.currentBalanceMinor;
      const { financialAuditService } = await import('../services/financialAudit.service');
      const originalAuditLogger = financialAuditService.logFinancialEvent.bind(financialAuditService);
      let atomicRejected = false;
      (financialAuditService as any).logFinancialEvent = async () => { throw new Error('REV003_FORCED_AUDIT_FAILURE'); };
      try {
        await transactionEngine.reverseTransaction(atomicSource.id, 'اختبار التراجع الذري', reverseActor);
      } catch { atomicRejected = true; }
      finally { (financialAuditService as any).logFinancialEvent = originalAuditLogger; }
      const atomicSourceAfter = await db.transactions.get(atomicSource.id);
      const atomicReversalCount = await db.transactions.filter(t => t.reversalOfTransactionId === atomicSource.id).count();
      const atomicBalanceAfter = (await db.accounts.get(testAccountId))?.currentBalanceMinor;
      addResult(21, 'REV-003: فشل سجل التدقيق يتراجع ذرياً دون قيد عكسي أو تغيير رصيد', atomicRejected &&
        atomicSourceAfter?.status === 'posted' && !atomicSourceAfter.reversalTransactionId &&
        atomicReversalCount === 0 && atomicBalanceAfter === atomicBalanceBefore);
      await db.transactions.delete(atomicSource.id);
      await transactionEngine.recalculateAccountBalance(testAccountId, 'YER');

      // REV-003 integration: queue failure must persist BOTH reversal sync intents.
      const syncFallbackSource = await transactionEngine.createTransaction({
        accountId: testAccountId, type: 'debit', amount: 40, status: 'posted',
        date: '2026-01-02', operationId: 'rev003_sync_fallback_source_' + Date.now(),
      }, reverseActor);
      const originalSyncEnqueue = syncEngine.enqueueMutation;
      let syncFallbackReversal: Transaction | undefined;
      let bothSyncIntentsPersisted = false;
      try {
        (syncEngine as any).enqueueMutation = async () => { throw new Error('REV003_SYNC_QUEUE_OFFLINE'); };
        syncFallbackReversal = await transactionEngine.reverseTransaction(syncFallbackSource.id, 'اختبار outbox للعكس', reverseActor);
        const [sourceIntent, reversalIntent] = await Promise.all([
          db.pendingSideEffects.where('sourceId').equals(syncFallbackSource.id).first(),
          db.pendingSideEffects.where('sourceId').equals(syncFallbackReversal.id).first(),
        ]);
        bothSyncIntentsPersisted = Boolean(
          sourceIntent?.effectType === 'SYNC_ENQUEUE' &&
          sourceIntent.payload?.action === 'UPDATE' &&
          sourceIntent.payload?.operationId === `reverse_${syncFallbackSource.id}_source_update` &&
          sourceIntent.payload?.trx?.operationId === syncFallbackSource.operationId &&
          reversalIntent?.effectType === 'SYNC_ENQUEUE' &&
          reversalIntent.payload?.action === 'CREATE' &&
          reversalIntent.payload?.operationId === `reverse_${syncFallbackSource.id}` &&
          sourceIntent.payload.operationId !== syncFallbackSource.operationId
        );
      } finally {
        (syncEngine as any).enqueueMutation = originalSyncEnqueue;
        await db.pendingSideEffects.where('sourceId').equals(syncFallbackSource.id).delete();
        if (syncFallbackReversal) {
          await db.pendingSideEffects.where('sourceId').equals(syncFallbackReversal.id).delete();
        }
      }
      addResult(22, 'REV-003: تعطل queue يحفظ نية UPDATE وCREATE بمعرفي مزامنة مستقلين', bothSyncIntentsPersisted);

      // The source CREATE intent and both reversal intents must coexist durably.
      const originalSyncEnqueueForFailure = syncEngine.enqueueMutation;
      const originalPendingAdd = db.pendingSideEffects.add;
      const { pendingSideEffectsWorker } = await import('../services/pendingSideEffects.worker');
      const previousWorkerProcessing = (pendingSideEffectsWorker as any).isProcessing;
      let enqueueAttempts = 0;
      let fallbackAddAttempts = 0;
      let outboxFailureSource: Transaction | undefined;
      let outboxFailureReversal: Transaction | undefined;
      try {
        (pendingSideEffectsWorker as any).isProcessing = true;
        (syncEngine as any).enqueueMutation = async () => {
          enqueueAttempts++;
          throw new Error('REV003_SYNC_QUEUE_OFFLINE');
        };
        (db.pendingSideEffects as any).add = async () => {
          fallbackAddAttempts++;
          throw new Error('REV003_UNEXPECTED_FALLBACK_ADD');
        };
        outboxFailureSource = await transactionEngine.createTransaction({
          accountId: testAccountId, type: 'debit', amount: 35, status: 'posted',
          date: '2026-01-02', operationId: 'rev003_outbox_failure_source_' + Date.now(),
        }, reverseActor);
        outboxFailureReversal = await transactionEngine.reverseTransaction(
          outboxFailureSource.id, 'اختبار حفظ outbox الذري', reverseActor
        );
        const sourceUpdateIntent = await db.pendingSideEffects
          .where('sourceId').equals(outboxFailureSource.id)
          .filter(item => item.payload?.operationId === `reverse_${outboxFailureSource!.id}_source_update`)
          .first();
        if (!sourceUpdateIntent) throw new Error('Atomic source UPDATE outbox intent missing');
        await db.pendingSideEffects.update(sourceUpdateIntent.id, { retries: 5, lastError: 'preserve-this-retry-state' });
        await transactionEngine.reverseTransaction(outboxFailureSource.id, 'إعادة محاولة idempotent', reverseActor);
      } finally {
        (syncEngine as any).enqueueMutation = originalSyncEnqueueForFailure;
        (db.pendingSideEffects as any).add = originalPendingAdd;
        (pendingSideEffectsWorker as any).isProcessing = previousWorkerProcessing;
      }
      const atomicOutboxRows = await db.pendingSideEffects.toArray();
      const originalCreateIntent = atomicOutboxRows.find(item =>
        item.sourceId === outboxFailureSource?.id && item.payload?.action === 'CREATE' &&
        item.payload?.operationId === outboxFailureSource?.operationId
      );
      const sourceUpdateIntent = atomicOutboxRows.find(item =>
        item.sourceId === outboxFailureSource?.id &&
        item.payload?.operationId === `reverse_${outboxFailureSource?.id}_source_update`
      );
      const reversalCreateIntent = atomicOutboxRows.find(item =>
        item.sourceId === outboxFailureReversal?.id &&
        item.payload?.operationId === `reverse_${outboxFailureSource?.id}`
      );
      addResult(23, 'REV-003: outbox ذري يحفظ نوايا الإنشاء والعكس ويحافظ على حالة إعادة المحاولة', Boolean(
        enqueueAttempts >= 3 && fallbackAddAttempts === 0 &&
        originalCreateIntent?.payload?.action === 'CREATE' &&
        sourceUpdateIntent?.payload?.action === 'UPDATE' &&
        sourceUpdateIntent?.retries === 5 &&
        sourceUpdateIntent?.lastError === 'preserve-this-retry-state' &&
        reversalCreateIntent?.payload?.action === 'CREATE' &&
        (await db.transactions.get(outboxFailureSource!.id))?.status === 'reversed'
      ));
      await db.pendingSideEffects.where('sourceId').anyOf([outboxFailureSource!.id, outboxFailureReversal!.id]).delete();
      await transactionEngine.recalculateAccountBalance(testAccountId, 'YER');

      // K. Failure during postTransaction -> Rollback
      const rollbackTrxId = 'trx_rollback_' + Date.now();
      await db.transactions.add({
        id: rollbackTrxId,
        accountId: testAccountId,
        type: 'debit',
        amount: 777,
        amountMinor: 777,
        status: 'draft',
        date: '2026-01-01',
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        operationId: 'op_rollback_test'
      });
      const balBeforeRollback = (await db.accounts.get(testAccountId))?.currentBalanceMinor || 0;
      
      // We force an error by overriding a method temporarily or passing bad data
      // Actually, transactionEngine.postTransaction uses db.transaction. 
      // Let's manually trigger a transaction that fails.
      try {
        await db.transaction('rw', [db.accounts, db.transactions, db.financialAuditLogs], async () => {
          await transactionEngine.postTransaction(rollbackTrxId);
          throw new Error('FORCED_ROLLBACK');
        });
      } catch (e: any) {
        // Expected
      }
      const balAfterRollback = (await db.accounts.get(testAccountId))?.currentBalanceMinor || 0;
      const trxAfterRollback = await db.transactions.get(rollbackTrxId);
      
      addResult(11, 'الترحيل عملية ذرية (Atomic Rollback)', 
        balBeforeRollback === balAfterRollback && trxAfterRollback?.status === 'draft'
      );

      // L. Legacy transaction without status -> Treated as POSTED
      const legacyId = 'legacy_fix_' + Date.now();
      // @ts-ignore
      await db.transactions.add({
        id: legacyId,
        accountId: testAccountId,
        type: 'debit',
        amount: 400,
        amountMinor: 400,
        date: '2023-01-01',
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        operationId: 'op_legacy_fix_' + Date.now()
      });
      await transactionEngine.recalculateAccountBalance(testAccountId, 'YER');
      const legacyAcc = await db.accounts.get(testAccountId);
      // Balance was 1500 + 400 = 1900. (Reversed 2000 is ignored, Draft 777 rolled back)
      addResult(12, 'العمليات القديمة تدخل في الرصيد وتُعامل كـ POSTED', legacyAcc?.currentBalanceMinor === 1900);

      // M. Double Entry DRAFT
      const testAcc2 = 'acc_double_draft_' + Date.now();
      const now = new Date().toISOString();
      await db.accounts.add({ 
        id: testAcc2, 
        name: 'Double Draft', 
        currentBalanceMinor: 0,
        currentBalance: 0,
        totalDebit: 0,
        totalDebitMinor: 0,
        totalCredit: 0,
        totalCreditMinor: 0,
        transactionCount: 0,
        archived: 0,
        createdAt: now,
        updatedAt: now
      });
      await transactionEngine.createDoubleEntry({
        status: 'draft',
        entries: [
          { accountId: testAccountId, type: 'credit', amount: 900 },
          { accountId: testAcc2, type: 'debit', amount: 900 }
        ]
      });
      const acc1M = await db.accounts.get(testAccountId);
      const acc2M = await db.accounts.get(testAcc2);
      addResult(13, 'القيد المزدوج المسودة لا يؤثر على الأرصدة', acc1M?.currentBalanceMinor === 1900 && acc2M?.currentBalanceMinor === 0);

      // N. Double Entry POSTED -> Balanced
      await transactionEngine.createDoubleEntry({
        status: 'posted',
        entries: [
          { accountId: testAccountId, type: 'credit', amount: 500 },
          { accountId: testAcc2, type: 'debit', amount: 500 }
        ]
      });
      const acc1N = await db.accounts.get(testAccountId);
      const acc2N = await db.accounts.get(testAcc2);
      // acc1: 1900 - 500 = 1400. acc2: 0 + 500 = 500.
      addResult(14, 'القيد المزدوج المرحل يؤثر على الأرصدة بشكل متوازن', acc1N?.currentBalanceMinor === 1400 && acc2N?.currentBalanceMinor === 500);

      // O. Concurrent Posting
      const concurrentTrx = await transactionEngine.createTransaction({
        accountId: testAccountId,
        type: 'debit',
        amount: 100,
        status: 'draft',
        date: '2026-01-01'
      });
      const p1 = transactionEngine.postTransaction(concurrentTrx.id);
      const p2 = transactionEngine.postTransaction(concurrentTrx.id);
      await Promise.all([p1, p2]);
      const accO = await db.accounts.get(testAccountId);
      // 1400 + 100 = 1500
      addResult(15, 'الترحيل المتزامن لنفس العملية لا يضاعف الرصيد', accO?.currentBalanceMinor === 1500);

      // 11. Balance Source of Truth Verification
      const finalAcc = await db.accounts.get(testAccountId);
      const trxs = await db.transactions.where('accountId').equals(testAccountId).toArray();
      const calculated = trxs.reduce((sum, t) => {
        const status = t.status || 'posted';
        if (status !== 'posted' && !(status === 'reversed' && t.reversalTransactionId)) return sum;
        const amt = t.amountMinor || 0;
        return sum + (t.type === 'debit' ? amt : -amt);
      }, 0);
      addResult(16, 'تطابق الرصيد المخزن مع المعاد حسابه من القيود', finalAcc?.currentBalanceMinor === calculated);

      // Final Check for Multi-currency decimals (YER, SAR, USD, KWD)
      const currencies: { code: string, decimals: number, amount: number, expectedMinor: number }[] = [
        { code: 'YER', decimals: 0, amount: 1000, expectedMinor: 1000 },
        { code: 'SAR', decimals: 2, amount: 10.55, expectedMinor: 1055 },
        { code: 'USD', decimals: 2, amount: 50.75, expectedMinor: 5075 },
        { code: 'KWD', decimals: 3, amount: 1.255, expectedMinor: 1255 }
      ];

      let allCurrenciesValid = true;
      for (const cur of currencies) {
        const curAccId = `acc_${cur.code.toLowerCase()}_${Date.now()}`;
        await db.accounts.add({ 
          id: curAccId, 
          name: `${cur.code} Account`, 
          currency: cur.code as any, 
          currentBalanceMinor: 0,
          currentBalance: 0,
          totalDebit: 0,
          totalDebitMinor: 0,
          totalCredit: 0,
          totalCreditMinor: 0,
          transactionCount: 0,
          archived: 0,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString()
        });
        await transactionEngine.createTransaction({ 
          accountId: curAccId, 
          type: 'debit', 
          amount: cur.amount, 
          status: 'posted',
          date: '2026-01-01'
        });
        const curAcc = await db.accounts.get(curAccId);
        if (curAcc?.currentBalanceMinor !== cur.expectedMinor) {
          allCurrenciesValid = false;
          console.error(`Currency ${cur.code} failed: expected ${cur.expectedMinor}, got ${curAcc?.currentBalanceMinor}`);
        }
        await db.transactions.where('accountId').equals(curAccId).delete();
        await db.accounts.delete(curAccId);
      }
      addResult(17, 'دقة العملات المتعددة (YER, SAR, USD, KWD)', allCurrenciesValid);

      // Integrity Check
      const integrity = await integrityService.verifyFinancialIntegrity();
      if (!integrity.valid) {
        console.error('Integrity Inconsistencies:', integrity.inconsistencies);
      }
      addResult(18, 'سلامة النظام المالي بالكامل (Integrity Service)', integrity.valid);

      // Cleanup
      await Promise.all([
        db.transactions.where('accountId').anyOf([testAccountId, testAcc2]).delete(),
        db.accounts.where('id').anyOf([testAccountId, testAcc2]).delete()
      ]);

    } catch (err: any) {
      console.error('Immutable Ledger Full Test Failed:', err);
      addResult(99, 'خطأ استثنائي: ' + err.message, false);
    }

    const passed = results.filter(r => r.passed).length;
    return {
      total: results.length,
      passed,
      failed: results.length - passed,
      results
    };
  }
};
