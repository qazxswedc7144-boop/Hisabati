import { db } from '../database/db';
import { backupService } from '../services/backup.service';
import {
  calculateBackupPayloadHash,
  calculateLegacyBackupPayloadHash,
  calculateSHA256,
  verifyCurrentBackupHash,
  verifyLegacyBackupHash,
  verifyBackupIntegrityHash,
} from '../utils/crypto';
import {
  getBackupSchemaVersion,
  migrateBackupPayload,
} from '../services/backup/backup-migrator';
import {
  BACKUP_SCHEMA_VERSION,
  DATABASE_SCHEMA_VERSION,
  FINANCIAL_FORMAT_VERSION,
} from '../database/schemaVersion';
import { integrityService } from '../services/integrity.service';
import { transactionEngine } from '../services/transactionEngine.service';

export interface TestResult {
  id: string;
  nameAr: string;
  passed: boolean;
  message: string;
  durationMs: number;
}

export class RestoreHardeningTestSuite {
  public static async runAllTests(): Promise<{
    passedCount: number;
    failedCount: number;
    totalCount: number;
    results: TestResult[];
  }> {
    const results: TestResult[] = [];

    // Helper to generate a clean base payload
    const createPayload = (
      schemaVersion: number,
      accounts: any[] = [
        {
          id: 'acc_sec_1',
          name: 'عميل أمان 1',
          phone: '0500000001',
          currentBalance: 1200,
          totalDebit: 1500,
          totalCredit: 300,
          transactionCount: 2,
          archived: 0 as 0 | 1,
          createdAt: '2026-01-01T00:00:00.000Z',
          updatedAt: '2026-01-01T00:00:00.000Z',
        },
        {
          id: 'acc_sec_2',
          name: 'مورد أمان 2',
          phone: '0500000002',
          currentBalance: -700,
          totalDebit: 300,
          totalCredit: 1000,
          transactionCount: 2,
          archived: 0 as 0 | 1,
          createdAt: '2026-01-01T00:00:00.000Z',
          updatedAt: '2026-01-01T00:00:00.000Z',
        },
      ],
      transactions: any[] = [
        {
          id: 'trx_sec_1',
          accountId: 'acc_sec_1',
          amount: 1500,
          type: 'debit',
          date: '2026-01-01T00:00:00.000Z',
          operationId: 'op_sec_1',
          createdAt: '2026-01-01T00:00:00.000Z',
          updatedAt: '2026-01-01T00:00:00.000Z',
        },
        {
          id: 'trx_sec_2',
          accountId: 'acc_sec_1',
          amount: 300,
          type: 'credit',
          date: '2026-01-02T00:00:00.000Z',
          operationId: 'op_sec_2',
          createdAt: '2026-01-02T00:00:00.000Z',
          updatedAt: '2026-01-02T00:00:00.000Z',
        },
        {
          id: 'trx_sec_3',
          accountId: 'acc_sec_2',
          amount: 1000,
          type: 'credit',
          date: '2026-01-01T00:00:00.000Z',
          operationId: 'op_sec_3',
          createdAt: '2026-01-01T00:00:00.000Z',
          updatedAt: '2026-01-01T00:00:00.000Z',
        },
        {
          id: 'trx_sec_4',
          accountId: 'acc_sec_2',
          amount: 300,
          type: 'debit',
          date: '2026-01-02T00:00:00.000Z',
          operationId: 'op_sec_4',
          createdAt: '2026-01-02T00:00:00.000Z',
          updatedAt: '2026-01-02T00:00:00.000Z',
        },
      ]
    ) => {
      const rawMeta: any = {
        appVersion: '2.0.0',
        backupId: `bck_sec_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`,
        deviceId: 'dev_security_test',
        deviceName: 'Security Test Agent',
        createdAt: '2026-01-01T00:00:00.000Z',
        accountCount: accounts.length,
        transactionCount: transactions.length,
        totalDebitSum: 1800,
        totalCreditSum: 1300,
      };

      if (schemaVersion === 1) {
        rawMeta.schemaVersion = 1;
      } else if (schemaVersion === 2) {
        rawMeta.backupSchemaVersion = 2;
        rawMeta.schemaVersion = 2;
      } else {
        rawMeta.backupSchemaVersion = schemaVersion;
        rawMeta.schemaVersion = schemaVersion;
        rawMeta.databaseSchemaVersion = DATABASE_SCHEMA_VERSION;
        rawMeta.financialFormatVersion = FINANCIAL_FORMAT_VERSION;
      }

      return {
        metadata: rawMeta,
        accounts,
        transactions,
        settings: [{ id: 's1', key: 'currency', value: 'SAR', updatedAt: '2026-01-01' }],
      };
    };

    // Ensure database has some baseline content before tests
    const seedInitialDb = async () => {
      await db.transaction('rw', [db.accounts, db.transactions, db.settings], async () => {
        await db.accounts.clear();
        await db.transactions.clear();
        await db.accounts.put({
          id: 'baseline_acc',
          name: 'حساب أصلي مبدئي',
          currentBalance: 500,
          totalDebit: 500,
          totalCredit: 0,
          transactionCount: 1,
          archived: 0 as 0 | 1,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        });
        await db.transactions.put({
          id: 'baseline_trx',
          accountId: 'baseline_acc',
          amount: 500,
          type: 'debit',
          date: '2026-01-01',
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        });
      });
    };

    await seedInitialDb();

    // ----------------------------------------------------
    // TEST 1: Version Gate - Future Version Rejected
    // ----------------------------------------------------
    await this.runTest(
      results,
      'RST-01',
      `بوابة الإصدارات: رفض النسخة V${BACKUP_SCHEMA_VERSION + 1} فورياً وحماية البيانات دون أي تعديل في DB`,
      async () => {
        const preAccountsCount = await db.accounts.count();
        const payloadFuture = createPayload(BACKUP_SCHEMA_VERSION + 1);

        let rejected = false;
        try {
          await backupService.restoreFromPayload(payloadFuture);
        } catch (err: any) {
          if (err.message.includes('newer than the supported version')) {
            rejected = true;
          }
        }

        if (!rejected) {
          throw new Error(`فشلت بوابة الإصدارات في حظر النسخة المستقبلية V${BACKUP_SCHEMA_VERSION + 1}`);
        }

        // Verify DB was completely untouched
        const postAccountsCount = await db.accounts.count();
        if (preAccountsCount !== postAccountsCount) {
          throw new Error('تم تعديل قاعدة البيانات على الرغم من رفض الإصدار V4!');
        }
      }
    );

    // ----------------------------------------------------
    // TEST 2: Version Gate - V99 Future Version Rejected
    // ----------------------------------------------------
    await this.runTest(
      results,
      'RST-02',
      'بوابة الإصدارات: رفض النسخة V99 فورياً وحماية البيانات الحالية',
      async () => {
        const preCount = await db.accounts.count();
        const payloadV99 = createPayload(99);

        let rejected = false;
        try {
          await backupService.restoreFromPayload(payloadV99);
        } catch (err: any) {
          if (err.message.includes('newer than the supported version')) {
            rejected = true;
          }
        }

        if (!rejected) {
          throw new Error('فشلت بوابة الإصدارات في حظر النسخة V99');
        }

        const postCount = await db.accounts.count();
        if (preCount !== postCount) {
          throw new Error('تم تغيير قاعدة البيانات عند محاولة استعادة V99!');
        }
      }
    );

    // ----------------------------------------------------
    // TEST 3: Legacy V1 Restore Compatibility with Integrity Hash
    // ----------------------------------------------------
    await this.runTest(
      results,
      'RST-03',
      'توافق النسخ القديمة: استعادة كاملة وآمنة لنسخة V1 مع التحقق من Legacy Hash',
      async () => {
        const payloadV1 = createPayload(1);
        // Compute genuine legacy hash
        payloadV1.metadata.integrityHash = await calculateLegacyBackupPayloadHash(payloadV1, 1);

        const restoreRes = await backupService.restoreFromPayload(payloadV1, 'replace');
        if (!restoreRes.success) {
          throw new Error('فشلت استعادة نسخة V1 الصالحة');
        }

        // Verify accounts and transactions restored
        const acc1 = await db.accounts.get('acc_sec_1');
        const acc2 = await db.accounts.get('acc_sec_2');
        if (!acc1 || !acc2) {
          throw new Error('لم يتم استرجاع حسابات النسخة V1 بنجاح');
        }
        if (acc1.currentBalance !== 1200 || acc2.currentBalance !== -700) {
          throw new Error('أرصدة الحسابات المسترجعة من V1 غير صحيحة');
        }

        // Verify audit passes
        const audit = await integrityService.verifyFinancialIntegrity();
        if (!audit.valid) {
          throw new Error('فشل تدقيق النزاهة المالية بعد استعادة V1');
        }
      }
    );

    // ----------------------------------------------------
    // TEST 4: Legacy V2 Restore Compatibility with Integrity Hash
    // ----------------------------------------------------
    await this.runTest(
      results,
      'RST-04',
      'توافق النسخ القديمة: استعادة كاملة وآمنة لنسخة V2 مع التحقق من التجزئة',
      async () => {
        const payloadV2 = createPayload(2);
        payloadV2.metadata.integrityHash = await calculateLegacyBackupPayloadHash(payloadV2, 2);

        const restoreRes = await backupService.restoreFromPayload(payloadV2, 'replace');
        if (!restoreRes.success) {
          throw new Error('فشلت استعادة نسخة V2');
        }

        const trxs = await db.transactions.toArray();
        if (trxs.length !== 4) {
          throw new Error(`العدد المتوقع للمعاملات 4، تم استرجاع ${trxs.length}`);
        }
      }
    );

    // ----------------------------------------------------
    // TEST 5: Current V3 Backup Generation & Restore
    // ----------------------------------------------------
    await this.runTest(
      results,
      'RST-05',
      'النسخة الحالية V3: توليد نسخة احتياطية واستعادتها بنجاح مع مطابقة الـ Hash',
      async () => {
        const snapshot = await backupService.generateBackupPayload();
        if (!snapshot.metadata.integrityHash) {
          throw new Error('النسخة المولدة لا تحتوي على تجزئة أمان');
        }

        const isHashValid = await verifyCurrentBackupHash(snapshot);
        if (!isHashValid) {
          throw new Error('فشل التحقق الذاتي من تجزئة النسخة الحالية V3');
        }

        const restoreRes = await backupService.restoreFromPayload(snapshot, 'replace');
        if (!restoreRes.success) {
          throw new Error('فشلت استعادة النسخة الحالية V3');
        }
      }
    );

    // ----------------------------------------------------
    // TEST 6: Rejection of Corrupted Integrity Hash
    // ----------------------------------------------------
    await this.runTest(
      results,
      'RST-06',
      'حماية التجزئة: رفض النسخة المعدلة أو التالفة التي لا تتطابق مع Integrity Hash',
      async () => {
        const payload = createPayload(3);
        payload.metadata.integrityHash = await calculateBackupPayloadHash(payload);

        // Tamper with one transaction amount
        payload.transactions[0].amount = 999999;

        let rejected = false;
        try {
          await backupService.restoreFromPayload(payload);
        } catch (err: any) {
          if (err.message.includes('Integrity Hash Mismatch') || err.message.includes('فشل التحقق من صحة التشفير')) {
            rejected = true;
          }
        }

        if (!rejected) {
          throw new Error('لم يرفض النظام النسخة ذات التجزئة المتعارضة!');
        }
      }
    );

    // ----------------------------------------------------
    // TEST 7: Exhaustive Migrated Payload Validation (Orphan Trx, Corrupted IDs)
    // ----------------------------------------------------
    await this.runTest(
      results,
      'RST-07',
      'التحقق الشامل بعد الترحيل: كشف المعاملات المعلقة (Orphans) ومعرفات الحسابات المفقودة',
      async () => {
        const orphanPayload = createPayload(3);
        // Point transaction to an unknown account ID
        orphanPayload.transactions[0].accountId = 'non_existent_acc_999';
        // Compute hash for this corrupted structure to test validation layer
        orphanPayload.metadata.integrityHash = await calculateBackupPayloadHash(orphanPayload);

        let rejected = false;
        try {
          await backupService.restoreFromPayload(orphanPayload);
        } catch (err: any) {
          if (err.message.includes('تشير إلى حساب غير موجود') || err.message.includes('غير موجود بالنسخة')) {
            rejected = true;
          }
        }

        if (!rejected) {
          throw new Error('فشل التحقق في اكتشاف المعاملة المعلقة (Orphan Transaction)');
        }
      }
    );

    // ----------------------------------------------------
    // TEST 8: Safety Backup Failure Prevents DB Mutation
    // ----------------------------------------------------
    await this.runTest(
      results,
      'RST-08',
      'حماية لقطة الأمان: فشل لقطة الأمان يمنع تماماً بدء Restore ومسح قاعدة البيانات',
      async () => {
        await seedInitialDb();
        const initialAccounts = await db.accounts.toArray();

        // Simulate safety backup failure
        backupService._simulateSafetyBackupFailure = true;

        const validPayload = createPayload(3);
        validPayload.metadata.integrityHash = await calculateBackupPayloadHash(validPayload);

        let rejected = false;
        try {
          await backupService.restoreFromPayload(validPayload);
        } catch (err: any) {
          if (err.message.includes('Safety Backup Failed') || err.message.includes('نسخة الأمان')) {
            rejected = true;
          }
        } finally {
          backupService._simulateSafetyBackupFailure = false;
        }

        if (!rejected) {
          throw new Error('استمرت عملية الاستعادة على الرغم من فشل نسخة الأمان!');
        }

        // Verify initial DB was NOT cleared or overwritten
        const currentAccounts = await db.accounts.toArray();
        if (currentAccounts.length !== initialAccounts.length) {
          throw new Error('تم مسح قاعدة البيانات على الرغم من فشل نسخة الأمان!');
        }
        if (currentAccounts[0].id !== initialAccounts[0].id) {
          throw new Error('بيانات الحسابات تغيرت بعد فشل لقطة الأمان!');
        }
      }
    );

    // ----------------------------------------------------
    // TEST 9: Immutability of Raw Payload
    // ----------------------------------------------------
    await this.runTest(
      results,
      'RST-09',
      'ثبات البيانات الأصلية (Immutability): عدم المساس بكائن النسخة الخام وتطابق Deep Equality',
      async () => {
        const rawPayload = createPayload(1);
        const originalString = JSON.stringify(rawPayload);

        await migrateBackupPayload(rawPayload);

        if (JSON.stringify(rawPayload) !== originalString) {
          throw new Error('تم تعديل كائن الـ rawPayload أثناء migrateBackupPayload!');
        }

        // Verify legacy field schemaVersion remained
        if (rawPayload.metadata.schemaVersion !== 1) {
          throw new Error('تم حذف أو تعديل schemaVersion القديم من الكائن الأصلي');
        }
      }
    );

    // ----------------------------------------------------
    // TEST 10: Post-Restore Financial Invariants & Invariant Recalculation
    // ----------------------------------------------------
    await this.runTest(
      results,
      'RST-10',
      'تدقيق النزاهة البعدي: التأكد من تطابق الأرصدة مع مجموع المعاملات وعدم وجود فروقات حسابية',
      async () => {
        const payload = createPayload(3);
        payload.metadata.integrityHash = await calculateBackupPayloadHash(payload);

        await backupService.restoreFromPayload(payload, 'replace');

        const audit = await integrityService.verifyFinancialIntegrity();
        if (!audit.valid) {
          throw new Error(`تدقيق النزاهة البعدي وجد ${audit.inconsistencies.length} تعارضات!`);
        }

        const accounts = await db.accounts.toArray();
        for (const acc of accounts) {
          const accTrxs = await db.transactions.where('accountId').equals(acc.id).toArray();
          let debitSum = 0;
          let creditSum = 0;
          for (const t of accTrxs) {
            if (t.type === 'debit') debitSum += t.amount;
            else if (t.type === 'credit') creditSum += t.amount;
          }
          const expectedBalance = debitSum - creditSum;
          if (Math.abs(acc.currentBalance - expectedBalance) > 0.001) {
            throw new Error(`عدم تطابق الرصيد المحاسبي للحساب ${acc.name}: متوقع ${expectedBalance}, فعلي ${acc.currentBalance}`);
          }
        }
      }
    );

    // ----------------------------------------------------
    // TEST 11: Dexie Versions & Financial Constants Invariance
    // ----------------------------------------------------
    await this.runTest(
      results,
      'RST-11',
      'عزل قاعدة البيانات: ثبات Dexie v14 مع ترقية BACKUP_SCHEMA_VERSION=7 و FINANCIAL_FORMAT_VERSION=1',
      async () => {
        if (DATABASE_SCHEMA_VERSION !== 14) {
          throw new Error(`DATABASE_SCHEMA_VERSION must remain 14, got ${DATABASE_SCHEMA_VERSION}`);
        }
        if (BACKUP_SCHEMA_VERSION !== 7) {
          throw new Error(`BACKUP_SCHEMA_VERSION must be 7, got ${BACKUP_SCHEMA_VERSION}`);
        }
        if (FINANCIAL_FORMAT_VERSION !== 1) {
          throw new Error(`FINANCIAL_FORMAT_VERSION must remain 1, got ${FINANCIAL_FORMAT_VERSION}`);
        }

        // The active Dexie database must match the declared v14 schema.
        const versions = (db as any).verno;
        if (versions !== DATABASE_SCHEMA_VERSION) {
          throw new Error(`Dexie version ${versions} does not match DATABASE_SCHEMA_VERSION ${DATABASE_SCHEMA_VERSION}.`);
        }
      }
    );


    // ----------------------------------------------------
    // TEST 14: V6 -> V7 restore with reversal pair and multi-currency totals
    // ----------------------------------------------------
    await this.runTest(
      results,
      'RST-14',
      'استعادة V6 متعددة العملات مع زوج عكس والتحقق من Hash V7 ورفض Hash التالف',
      async () => {
        const baseline = {
          accounts: await db.accounts.toArray(),
          transactions: await db.transactions.toArray(),
          settings: await db.settings.toArray(),
          trash: await db.trash.toArray(),
          auditTrail: await db.auditTrail.toArray(),
          debts: await db.debts.toArray(),
        };
        try {
        const timestamp = '2026-02-01T00:00:00.000Z';
        const v6: any = createPayload(6, [
          {
            id: 'rst_v6_yer', name: 'YER ledger', currency: 'YER',
            currentBalance: 0, currentBalanceMinor: 0, archived: 0,
            createdAt: timestamp, updatedAt: timestamp,
          },
          {
            id: 'rst_v6_sar', name: 'SAR ledger', currency: 'SAR',
            currentBalance: 1.25, currentBalanceMinor: 125, archived: 0,
            createdAt: timestamp, updatedAt: timestamp,
          },
        ], [
          {
            id: 'rst_v6_yer_source', accountId: 'rst_v6_yer',
            amount: 100, amountMinor: 100, type: 'debit', currency: 'YER',
            status: 'reversed', reversalTransactionId: 'rst_v6_yer_reversal',
            date: '2026-02-01', operationId: 'rst-v6-y-source', updatedAt: timestamp,
          },
          {
            id: 'rst_v6_yer_reversal', accountId: 'rst_v6_yer',
            amount: 100, amountMinor: 100, type: 'credit', currency: 'YER',
            status: 'posted', reversalOfTransactionId: 'rst_v6_yer_source',
            date: '2026-02-02', operationId: 'rst-v6-y-reversal', updatedAt: timestamp,
          },
          {
            id: 'rst_v6_sar_debit', accountId: 'rst_v6_sar',
            amount: 1.25, amountMinor: 125, type: 'debit', currency: 'SAR',
            status: 'posted', date: '2026-02-01', operationId: 'rst-v6-sar-debit', updatedAt: timestamp,
          },
        ]);
        v6.settings = [{ id: 'currency', key: 'currency', value: 'YER', updatedAt: timestamp }];
        v6.metadata.accountCount = 2;
        v6.metadata.transactionCount = 3;
        v6.metadata.totalDebitSum = 100;
        v6.metadata.totalCreditSum = 100;
        v6.metadata.totalDebitMinor = 100;
        v6.metadata.totalCreditMinor = 100;
        v6.metadata.totalsByCurrency = {
          YER: { totalDebitMinor: 100, totalCreditMinor: 100, totalDebitSum: 100, totalCreditSum: 100 },
          SAR: { totalDebitMinor: 125, totalCreditMinor: 0, totalDebitSum: 1.25, totalCreditSum: 0 },
        };

        v6.metadata.integrityHash = await calculateBackupPayloadHash(v6);
        if (!(await verifyBackupIntegrityHash(v6, 6))) {
          throw new Error('The source V6 integrity hash did not validate before migration');
        }

        const migrated = await migrateBackupPayload(v6);
        if (migrated.metadata.backupSchemaVersion !== 7 ||
            migrated.metadata.databaseSchemaVersion !== 14 ||
            (migrated.metadata as any).currencyTotals !== undefined) {
          throw new Error('V6 -> V7 migration did not preserve DB v14 and canonical totalsByCurrency');
        }
        if (!(await verifyBackupIntegrityHash(migrated, 7))) {
          throw new Error('The migrated V7 integrity hash did not validate');
        }
        const validation = await backupService.validateBackupPayload(migrated);
        if (!validation.isValid) throw new Error(validation.error || 'Migrated V7 payload validation failed');

        const restoreResult = await backupService.restoreFromPayload(v6, 'replace', { internal: true });
        if (!restoreResult.success) throw new Error(restoreResult.message);

        const yerAccount = await db.accounts.get('rst_v6_yer');
        const sarAccount = await db.accounts.get('rst_v6_sar');
        const source = await db.transactions.get('rst_v6_yer_source');
        const reversal = await db.transactions.get('rst_v6_yer_reversal');
        if (yerAccount?.currentBalanceMinor !== 0 || sarAccount?.currentBalanceMinor !== 125) {
          throw new Error('Restored balances do not match the V6 source ledger by currency');
        }
        if (source?.status !== 'reversed' || source.reversalTransactionId !== reversal?.id ||
            reversal?.status !== 'posted' || reversal.reversalOfTransactionId !== source.id) {
          throw new Error('The restored reversal pair is not intact');
        }

        const beforeTamperAccounts = await db.accounts.toArray();
        const beforeTamperTransactions = await db.transactions.toArray();
        const tampered: any = structuredClone(v6);
        tampered.transactions[0].amount = 101;
        let tamperedRejected = false;
        try {
          await backupService.restoreFromPayload(tampered, 'replace', { internal: true });
        } catch (error: any) {
          tamperedRejected = String(error?.message || error).includes('Integrity Hash');
        }
        const afterTamperAccounts = await db.accounts.toArray();
        const afterTamperTransactions = await db.transactions.toArray();
        if (!tamperedRejected) throw new Error('A V6 backup with a corrupted integrity hash was not rejected');
        if (JSON.stringify(beforeTamperAccounts) !== JSON.stringify(afterTamperAccounts) ||
            JSON.stringify(beforeTamperTransactions) !== JSON.stringify(afterTamperTransactions)) {
          throw new Error('The rejected tampered V6 backup mutated the live database');
        }
        } finally {
          await db.transaction('rw', [
            db.accounts, db.transactions, db.settings, db.trash, db.auditTrail, db.debts,
          ], async () => {
            await db.accounts.clear();
            await db.transactions.clear();
            await db.settings.clear();
            await db.trash.clear();
            await db.auditTrail.clear();
            await db.debts.clear();
            if (baseline.accounts.length) await db.accounts.bulkPut(baseline.accounts);
            if (baseline.transactions.length) await db.transactions.bulkPut(baseline.transactions);
            if (baseline.settings.length) await db.settings.bulkPut(baseline.settings);
            if (baseline.trash.length) await db.trash.bulkPut(baseline.trash);
            if (baseline.auditTrail.length) await db.auditTrail.bulkPut(baseline.auditTrail);
            if (baseline.debts.length) await db.debts.bulkPut(baseline.debts);
          });
        }
      }
    );

    // ----------------------------------------------------
    // TEST 12: Modern backup without amountMinor rejected
    // ----------------------------------------------------
    await this.runTest(
      results,
      'RST-12',
      'رفض النسخ الحديثة التي لا تحتوي على amountMinor',
      async () => {
        const payload = createPayload(3, [
          { id: 'acc_1', name: 'A', currentBalance: 100, archived: 0 }
        ], [
          { id: 'trx_1', accountId: 'acc_1', amount: 100, type: 'debit', date: '2026-01-01' }
        ]);
        const res = await backupService.validateBackupPayload(payload);
        if (res.isValid) {
          throw new Error('Expected validation to fail for modern backup missing amountMinor');
        }
      }
    );

    // ----------------------------------------------------
    // TEST 13: Conflict between amount and amountMinor rejected
    // ----------------------------------------------------
    await this.runTest(
      results,
      'RST-13',
      'رفض تعارض المبالغ بين amount و amountMinor',
      async () => {
        const payload = createPayload(3, [
          { id: 'acc_1', name: 'A', currentBalance: 100, archived: 0 }
        ], [
          { id: 'trx_1', accountId: 'acc_1', amount: 100, amountMinor: 99999, type: 'debit', date: '2026-01-01' }
        ]);
        const res = await backupService.validateBackupPayload(payload);
        if (res.isValid) {
          throw new Error('Expected validation to fail for amount / amountMinor mismatch');
        }
      }
    );

    const passedCount = results.filter((r) => r.passed).length;
    const failedCount = results.filter((r) => !r.passed).length;

    return {
      passedCount,
      failedCount,
      totalCount: results.length,
      results,
    };
  }

  private static async runTest(
    results: TestResult[],
    id: string,
    nameAr: string,
    fn: () => Promise<void>
  ): Promise<void> {
    const start = performance.now();
    try {
      await fn();
      const durationMs = Math.round(performance.now() - start);
      results.push({
        id,
        nameAr,
        passed: true,
        message: 'ناجح',
        durationMs,
      });
      console.log(`  ✓ ${id}: ${nameAr} (${durationMs}ms)`);
    } catch (err: any) {
      const durationMs = Math.round(performance.now() - start);
      results.push({
        id,
        nameAr,
        passed: false,
        message: err?.message || String(err),
        durationMs,
      });
      console.error(`  ❌ ${id}: ${nameAr} - ${err?.message || String(err)}`);
    }
  }
}
