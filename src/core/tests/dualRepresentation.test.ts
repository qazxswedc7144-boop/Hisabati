import { db } from '../database/db';
import { FinancialTransactionEngine } from '../services/transactionEngine.service';
import { accountRepository } from '../repositories/account.repository';
import { validateDualMoneyRepresentation, assertDualMoneyRepresentation } from '../money/validator';
import { decimalToMinor, minorToDecimal } from '../money/converter';
import { getAmountMinor } from '../money/compat';
import { computeAccountMetricsFromTransactions } from '../utils/financial';
import { integrityService } from '../services/integrity.service';
import { DATABASE_SCHEMA_VERSION, FINANCIAL_FORMAT_VERSION, BACKUP_SCHEMA_VERSION } from '../database/schemaVersion';

export interface DualRepTestResult {
  id: string;
  nameAr: string;
  passed: boolean;
  error?: string;
}

export class DualRepresentationTestSuite {
  static async runAllTests(): Promise<{
    passedCount: number;
    failedCount: number;
    totalCount: number;
    results: DualRepTestResult[];
  }> {
    // [HARDENING] Strict isolation: clear all financial tables to prevent leakage from previous suites
    await Promise.all([
      db.accounts.clear(),
      db.transactions.clear(),
      db.settings.clear()
    ]);

    // P0 Fix: Re-initialize default system currency after wiping DB for tests
    await db.settings.put({
      id: 'currency',
      key: 'currency',
      value: 'YER',
      updatedAt: new Date().toISOString()
    });

    const results: DualRepTestResult[] = [];
    const engine = new FinancialTransactionEngine();

    const run = async (id: string, nameAr: string, fn: () => Promise<void>) => {
      try {
        await fn();
        results.push({ id, nameAr, passed: true });
      } catch (err: any) {
        results.push({ id, nameAr, passed: false, error: err.message || String(err) });
      }
    };

    // Test 1: Canonical write path automatically creates amountMinor
    await run('DUAL-01', 'إنشاء قيد جديد يولد تلقائياً amountMinor المطابق للعملة', async () => {
      const acc = await accountRepository.create({
        name: 'عميل المسار الثنائي 1',
        phone: '770000001',
        category: 'customer',
      });

      const tx = await engine.createTransaction({
        accountId: acc.id,
        type: 'debit',
        amount: 2500,
        date: '2026-03-01',
        note: 'معاملة بريال يمني صحيح',
      });

      if (tx.amount !== 2500) throw new Error(`المبلغ العشري غير متطابق: ${tx.amount}`);
      if (tx.amountMinor === undefined) throw new Error('amountMinor غير موجود في القيد الجديد');
      if (tx.amountMinor !== 2500) throw new Error(`amountMinor غير صحيح: المتوقع 2500 والفعلي ${tx.amountMinor}`);

      const fetched = await db.transactions.get(tx.id);
      if (!fetched?.amountMinor) throw new Error('amountMinor لم يتم حفظه في قاعدة البيانات');
    });

    // Test 2: Dual consistency validator rejects float amountMinor and mismatches
    await run('DUAL-02', 'التحقق الصارم من صحة الثنائية ورفض الكسور والتعارضات (FAIL FAST)', async () => {
      // Float amountMinor
      const floatRes = validateDualMoneyRepresentation(100, 100.5, 'SAR');
      if (floatRes.isValid) throw new Error('يجب رفض amountMinor الكسري');

      // Mismatched amount and amountMinor
      const mismatchRes = validateDualMoneyRepresentation(100, 9999, 'SAR');
      if (mismatchRes.isValid) throw new Error('يجب رفض عدم التطابق بين amount و amountMinor');

      // NaN
      const nanRes = validateDualMoneyRepresentation(NaN, 100, 'SAR');
      if (nanRes.isValid) throw new Error('يجب رفض NaN في المبلغ');

      // Infinity
      const infRes = validateDualMoneyRepresentation(100, Infinity, 'SAR');
      if (infRes.isValid) throw new Error('يجب رفض Infinity في amountMinor');

      // assertDualMoneyRepresentation throws immediately
      let threw = false;
      try {
        assertDualMoneyRepresentation(500, 49900, 'SAR');
      } catch {
        threw = true;
      }
      if (!threw) throw new Error('assertDualMoneyRepresentation لم تفشل عند عدم التطابق');
    });

    // Test 3: Updating a transaction updates both amount and amountMinor
    await run('DUAL-03', 'تعديل المعاملة يحدث كلاً من amount و amountMinor بشكل متزامن', async () => {
      const acc = await accountRepository.create({
        name: 'عميل التعديل الثنائي',
        phone: '770000002',
        category: 'customer',
      });

      const tx = await engine.createTransaction({
        accountId: acc.id,
        type: 'debit',
        amount: 1000,
        status: 'draft',
        date: '2026-03-02',
      });

      const updated = await engine.updateTransaction(tx.id, {
        amount: 1500,
        note: 'مبلغ معدل',
      });

      if (!updated) throw new Error('فشل تعديل المعاملة');
      
      // Legacy test fix: Transition to POSTED to verify balance update
      await engine.postTransaction(tx.id);
      
      if (updated.amount !== 1500) throw new Error(`المبلغ لم يتحدث: ${updated.amount}`);
      if (updated.amountMinor !== 1500) throw new Error(`amountMinor لم يتحدث: ${updated.amountMinor}`);

      const refreshedAcc = await db.accounts.get(acc.id);
      if (refreshedAcc?.currentBalance !== 1500) throw new Error('رصيد الحساب لم يتحدث بناءً على التعديل');
    });

    // Test 4: Seamless compatibility with legacy records lacking amountMinor
    await run('DUAL-04', 'التوافق التام مع القيود القديمة الخالية من amountMinor دون كسر', async () => {
      const legacyTx = {
        id: 'legacy-tx-99',
        accountId: 'acc-legacy',
        type: 'debit' as const,
        amount: 350.75,
        date: '2026-01-01',
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
      };

      const resolvedMinor = getAmountMinor(legacyTx, 'SAR');
      if (resolvedMinor !== 35075) throw new Error(`getAmountMinor لم يحسب القيمة بشكل صحيح: ${resolvedMinor}`);

      const metrics = computeAccountMetricsFromTransactions([legacyTx], 'SAR');
      if (metrics.currentBalance !== 350.75) throw new Error(`الرصيد المحسوب غير صحيح: ${metrics.currentBalance}`);
      if (metrics.currentBalanceMinor !== 35075) throw new Error(`الرصيد الأصغر غير صحيح: ${metrics.currentBalanceMinor}`);
    });

    // Test 5: Derived account metrics recalculation with zero floating drift
    await run('DUAL-05', 'إعادة احتساب الأرصدة عبر minor units تضمن عدم وجود انحرافات IEEE-754', async () => {
      const acc = await accountRepository.create({
        name: 'حساب اختبار الانحراف العشري',
        phone: '770000003',
        category: 'customer',
        currency: 'SAR', // Explicitly set currency to SAR to match the test scenario
      });

      // Insert multiple transactions with potential floating point drift (0.1 + 0.2)
      await engine.createTransaction({
        accountId: acc.id,
        type: 'debit',
        amount: 0.1,
        amountMinor: 10, // SAR cents
        date: '2026-03-03',
      });

      await engine.createTransaction({
        accountId: acc.id,
        type: 'debit',
        amount: 0.2,
        amountMinor: 20, // SAR cents
        date: '2026-03-03',
      });

      const updated = await engine.recalculateAccountBalance(acc.id, 'SAR');
      if (!updated) throw new Error('فشل احتساب الرصيد');

      if (updated.totalDebitMinor !== 30) throw new Error(`المتوقع 30 minor units ولكن الفعلي ${updated.totalDebitMinor}`);
      if (updated.totalDebit !== 0.3) throw new Error(`المتوقع 0.3 ولكن الفعلي ${updated.totalDebit}`);
      if (updated.currentBalanceMinor !== 30) throw new Error(`المتوقع 30 ولكن الفعلي ${updated.currentBalanceMinor}`);
    });

    // Test 6: Financial integrity verification checks dual representation
    await run('DUAL-06', 'خدمة النزاهة المالية تدقق تطابق التمثيل الثنائي وتكتشف أي تلاعب', async () => {
      const integrity = await integrityService.verifyFinancialIntegrity();
      if (!integrity.valid) {
        throw new Error(`تدقيق النزاهة اكتشف مشاكل غير متوقعة: ${JSON.stringify(integrity.inconsistencies)}`);
      }
    });

    // Test 7: Schema Version and Constants Immunity
    await run('DUAL-07', 'مطابقة إصدار Dexie v14 مع ثبات Backup Schema V7 و Format V1', async () => {
      if (DATABASE_SCHEMA_VERSION !== 14 || db.verno !== DATABASE_SCHEMA_VERSION) {
        throw new Error(`خطأ حرج: إصدار Dexie (${db.verno}) و DATABASE_SCHEMA_VERSION (${DATABASE_SCHEMA_VERSION}) يجب أن يكونا 14.`);
      }
      if (BACKUP_SCHEMA_VERSION !== 7) {
        throw new Error(`خطأ حرج: تم تعديل BACKUP_SCHEMA_VERSION إلى ${BACKUP_SCHEMA_VERSION}. يجب أن يكون 7.`);
      }
      if (FINANCIAL_FORMAT_VERSION !== 1) {
        throw new Error(`خطأ حرج: تم تعديل FINANCIAL_FORMAT_VERSION إلى ${FINANCIAL_FORMAT_VERSION}. يجب أن يبقى 1.`);
      }
    });

    // REV-002: legacy scale is explicit, preserved, and reversible.
    await run('REV-002-01', 'ترحيل تمثيل YER القديم بعلامة صريحة دون تغيير المبلغ', async () => {
      const { migrateLegacyMoneyRepresentations, rollbackLegacyMoneyRepresentationMigration, LEGACY_MONEY_MIGRATION_ID } = await import('../money/legacyMoneyMigration');
      const id = 'rev002_legacy_yer_' + Date.now();
      const original = { id, accountId: 'rev002_acc', type: 'debit' as const, amount: 10.5, amountMinor: 1050, currency: 'YER' as const, date: '2026-01-01', createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
      await db.accounts.put({ id: 'rev002_acc', name: 'REV-002', currency: 'YER', createdAt: original.createdAt, updatedAt: original.updatedAt } as any);
      await db.transactions.put(original as any);
      const migrated = await db.transaction('rw', db.transactions, db.accounts, db.settings, db.safetyBackups, async tx => migrateLegacyMoneyRepresentations(tx));
      const marked = await db.transactions.get(id);
      if (migrated !== 1 || marked?.moneyRepresentation !== 'legacy-2dp') throw new Error('لم يتم تمييز السجل القديم صراحة');
      if (marked?.amount !== original.amount || marked?.amountMinor !== original.amountMinor) throw new Error('الترحيل غيّر القيم المالية');
      const restored = await rollbackLegacyMoneyRepresentationMigration(db);
      const rolledBack = await db.transactions.get(id);
      if (restored !== 1 || rolledBack?.moneyRepresentation !== undefined || rolledBack?.amount !== original.amount || rolledBack?.amountMinor !== original.amountMinor) throw new Error('لم تعد البيانات إلى حالتها الأصلية بدقة');
      if (await db.safetyBackups.get(LEGACY_MONEY_MIGRATION_ID)) throw new Error('لم يُحذف سجل النسخة الاحتياطية بعد التراجع');
      await db.transactions.delete(id);
      await db.accounts.delete('rev002_acc');
    });

    await run('REV-002-02', 'رفض الاستثناء القديم دون علامة وقبوله فقط للسجل المعلّم عبر مسار التحقق المالي', async () => {
      const { validateDualMoneyRepresentation } = await import('../money/validator');
      const { validateAndResolveFinancialAmount } = await import('../money/financialSafety');
      if (validateDualMoneyRepresentation(10.5, 1050, 'YER').isValid) throw new Error('قُبل تمثيل YER القديم دون علامة');
      if (!validateDualMoneyRepresentation(10.5, 1050, 'YER', 'legacy-2dp').isValid) throw new Error('رُفض السجل القديم بعد تمييزه');
      if (validateDualMoneyRepresentation(10.5, 1050, 'JPY', undefined).isValid) throw new Error('قُبل تمثيل JPY القديم دون علامة');
      if (!validateDualMoneyRepresentation(10.5, 1050, 'JPY', 'legacy-2dp').isValid) throw new Error('لم يدعم التمييز الصريح لليـن الياباني');

      const resolvedLegacy = validateAndResolveFinancialAmount(10.5, 1050, 'YER', 'legacy-2dp');
      if (resolvedLegacy.amountMinor !== 1050 || resolvedLegacy.amount !== 10.5) {
        throw new Error('مسار التحقق المالي لم يحافظ على قيم السجل القديم المعلّم');
      }
      let rejectedWithoutMarker = false;
      try {
        validateAndResolveFinancialAmount(10.5, 1050, 'YER');
      } catch {
        rejectedWithoutMarker = true;
      }
      if (!rejectedWithoutMarker) throw new Error('مسار التحقق المالي قبل تمثيلاً قديماً دون علامة');

      let rejectedChangedLegacyPair = false;
      try {
        validateAndResolveFinancialAmount(11.5, 1150, 'YER');
      } catch {
        rejectedChangedLegacyPair = true;
      }
      if (!rejectedChangedLegacyPair) throw new Error('قُبل تمثيل مالي غير قياسي دون علامة السجل الأصلي');
    });

    await run('REV-002-03', 'تعديل السجل المرحّل يحافظ على العلامة للبيانات الوصفية فقط ويزيلها عند التغيير المالي', async () => {
      const acc = await accountRepository.create({
        name: 'حساب اختبار علامة الترحيل',
        phone: '770000029',
        category: 'customer',
        currency: 'YER',
      });
      const id = 'rev002_update_legacy_' + Date.now();
      const now = new Date().toISOString();
      await db.transactions.put({
        id,
        accountId: acc.id,
        type: 'debit',
        amount: 10.5,
        amountMinor: 1050,
        currency: 'YER',
        date: '2026-01-01',
        status: 'draft',
        moneyRepresentation: 'legacy-2dp',
        createdAt: now,
        updatedAt: now,
      } as any);

      const metadataOnly = await engine.updateTransaction(id, { note: 'تحديث وصف فقط' });
      if (metadataOnly?.moneyRepresentation !== 'legacy-2dp') {
        throw new Error('تحديث البيانات الوصفية أسقط علامة السجل المرحّل');
      }

      let rejectedEditedLegacyPair = false;
      try {
        await engine.updateTransaction(id, { amount: 11.5, amountMinor: 1150 });
      } catch {
        rejectedEditedLegacyPair = true;
      }
      if (!rejectedEditedLegacyPair) {
        throw new Error('محرك المعاملات استخدم علامة السجل القديم لقبول مبلغ مالي تم تغييره');
      }

      const canonical = await engine.updateTransaction(id, { amount: 12, amountMinor: 12 });
      if (canonical?.amount !== 12 || canonical.amountMinor !== 12 || canonical.moneyRepresentation !== undefined) {
        throw new Error('لم يزل المحرك علامة الترحيل بعد اعتماد تمثيل مالي قياسي جديد');
      }
      await db.transactions.delete(id);
      await db.accounts.delete(acc.id);
    });

    // Test 8: Idempotency & Unique OperationId enforcement
    await run('DUAL-08', 'منع التكرار ومعرف العملية الفريد (Idempotency)', async () => {
      const acc = await accountRepository.create({
        name: 'عميل التزامن',
        phone: '779998888',
        category: 'customer',
      });

      const opId = 'op_idempotency_' + Date.now();
      const res1 = await engine.createTransaction({
        accountId: acc.id,
        type: 'debit',
        amount: 500,
        operationId: opId,
        date: '2026-03-04',
      });

      const res2 = await engine.createTransaction({
        accountId: acc.id,
        type: 'debit',
        amount: 500,
        operationId: opId,
        date: '2026-03-04',
      });

      if (res1.id !== res2.id) {
        throw new Error('الطلبات المتكررة بنفس operationId يجب أن تُرجع نفس المعاملة (Idempotent)');
      }

      const count = await db.transactions.where('operationId').equals(opId).count();
      if (count !== 1) {
        throw new Error(`يجب أن يوجد سجل واحد فقط في قاعدة البيانات، والفعلي: ${count}`);
      }
    });

    const passedCount = results.filter((r) => r.passed).length;
    const failedCount = results.filter((r) => !r.passed).length;

    return {
      passedCount,
      failedCount,
      totalCount: results.length,
      results,
    };
  }
}
