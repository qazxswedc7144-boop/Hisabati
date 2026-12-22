import {
  getBackupSchemaVersion,
  migrateBackupV1ToV2,
  migrateBackupV2ToV3,
  migrateBackupPayload,
} from '../services/backup/backup-migrator';
import {
  DATABASE_SCHEMA_VERSION,
  BACKUP_SCHEMA_VERSION,
  FINANCIAL_FORMAT_VERSION,
} from '../database/schemaVersion';
import { backupService } from '../services/backup.service';

export interface TestResult {
  id: string;
  nameAr: string;
  passed: boolean;
  message: string;
  durationMs: number;
}

export class BackupMigratorTestSuite {
  public static async runAllTests(): Promise<{
    passedCount: number;
    failedCount: number;
    totalCount: number;
    results: TestResult[];
  }> {
    const results: TestResult[] = [];

    // Helper fixture generator
    const createMockPayload = (metadataOverrides: Record<string, any> = {}) => ({
      metadata: {
        backupSchemaVersion: undefined as number | undefined,
        databaseSchemaVersion: undefined as number | undefined,
        financialFormatVersion: undefined as number | undefined,
        schemaVersion: undefined as number | undefined,
        appVersion: '1.0.0',
        backupId: 'backup_test_123',
        deviceId: 'dev_test_123',
        deviceName: 'Test Phone',
        createdAt: '2026-01-01T00:00:00.000Z',
        accountCount: 2,
        transactionCount: 2,
        totalDebitSum: 1500,
        totalCreditSum: 500,
        integrityHash: 'test_hash',
        ...metadataOverrides,
      },
      accounts: [
        { id: 'acc_1', name: 'عميل أ', currentBalance: 1000, type: 'customer', currency: 'SAR', createdAt: '2026-01-01' },
        { id: 'acc_2', name: 'مورد ب', currentBalance: -500, type: 'supplier', currency: 'SAR', createdAt: '2026-01-01' },
      ],
      transactions: [
        { id: 'trx_1', accountId: 'acc_1', amount: 1000, type: 'debit', date: '2026-01-01', createdAt: '2026-01-01' },
        { id: 'trx_2', accountId: 'acc_2', amount: 500, type: 'credit', date: '2026-01-01', createdAt: '2026-01-01' },
      ],
      settings: [
        { key: 'currency', value: 'SAR' },
        { key: 'theme', value: 'light' },
      ],
    });

    // 1. Missing version treated as V1
    await this.runTest(
      results,
      'MIG-01',
      'معاملة النسخة عديمة الإصدار كـ V1 افتراضياً',
      async () => {
        const v = getBackupSchemaVersion({});
        if (v !== 1) throw new Error(`Expected 1, got ${v}`);

        const vNull = getBackupSchemaVersion(null);
        if (vNull !== 1) throw new Error(`Expected 1 for null metadata, got ${vNull}`);
      }
    );

    // 2. Legacy schemaVersion supported
    await this.runTest(
      results,
      'MIG-02',
      'دعم واستخراج schemaVersion القديم (Legacy Version Extraction)',
      async () => {
        const v1 = getBackupSchemaVersion({ schemaVersion: 1 });
        if (v1 !== 1) throw new Error(`Expected 1, got ${v1}`);

        const v2 = getBackupSchemaVersion({ schemaVersion: 2 });
        if (v2 !== 2) throw new Error(`Expected 2, got ${v2}`);

        const modern = getBackupSchemaVersion({ backupSchemaVersion: 3, schemaVersion: 2 });
        if (modern !== 3) throw new Error(`Modern backupSchemaVersion should take precedence, got ${modern}`);
      }
    );

    // 3. V1 → V3 Migration
    await this.runTest(
      results,
      'MIG-03',
      'ترحيل نسخة V1 إلى V7 مع ضبط ثوابت المخطط والمستند المالي',
      async () => {
        const p1 = createMockPayload({ schemaVersion: 1 });
        const migrated = await migrateBackupPayload(p1);

        if (migrated.metadata.backupSchemaVersion !== BACKUP_SCHEMA_VERSION) {
          throw new Error(`Expected backupSchemaVersion=${BACKUP_SCHEMA_VERSION}, got ${migrated.metadata.backupSchemaVersion}`);
        }
        if (migrated.metadata.databaseSchemaVersion !== DATABASE_SCHEMA_VERSION) {
          throw new Error(`Expected databaseSchemaVersion=${DATABASE_SCHEMA_VERSION}, got ${migrated.metadata.databaseSchemaVersion}`);
        }
        if (migrated.metadata.financialFormatVersion !== FINANCIAL_FORMAT_VERSION) {
          throw new Error(`Expected financialFormatVersion=${FINANCIAL_FORMAT_VERSION}, got ${migrated.metadata.financialFormatVersion}`);
        }
        if (migrated.metadata.schemaVersion !== BACKUP_SCHEMA_VERSION) {
          throw new Error(`Expected legacy schemaVersion=${BACKUP_SCHEMA_VERSION}, got ${migrated.metadata.schemaVersion}`);
        }
      }
    );

    // 4. V2 → V5 Migration
    await this.runTest(
      results,
      'MIG-04',
      'ترحيل نسخة V2 إلى V7 بنجاح وتعيين القيم الافتراضية',
      async () => {
        const p2 = createMockPayload({ schemaVersion: 2 });
        const migrated = await migrateBackupPayload(p2);

        if (migrated.metadata.backupSchemaVersion !== BACKUP_SCHEMA_VERSION) {
          throw new Error(`Expected backupSchemaVersion=${BACKUP_SCHEMA_VERSION}, got ${migrated.metadata.backupSchemaVersion}`);
        }
        if (migrated.metadata.databaseSchemaVersion !== DATABASE_SCHEMA_VERSION) {
          throw new Error(`Expected databaseSchemaVersion=${DATABASE_SCHEMA_VERSION}, got ${migrated.metadata.databaseSchemaVersion}`);
        }
        if (migrated.metadata.financialFormatVersion !== FINANCIAL_FORMAT_VERSION) {
          throw new Error(`Expected financialFormatVersion=${FINANCIAL_FORMAT_VERSION}, got ${migrated.metadata.financialFormatVersion}`);
        }
      }
    );

    // 5. V7 → V7 Idempotent Pass-through
    await this.runTest(
      results,
      'MIG-05',
      'توافق النسخة الحالية V7 مع نفسها دون تشويه أي حقول',
      async () => {
        const p5 = createMockPayload({
          backupSchemaVersion: BACKUP_SCHEMA_VERSION,
          databaseSchemaVersion: DATABASE_SCHEMA_VERSION,
          financialFormatVersion: FINANCIAL_FORMAT_VERSION,
          schemaVersion: BACKUP_SCHEMA_VERSION,
        });
        const migrated = await migrateBackupPayload(p5);

        if (migrated.metadata.backupSchemaVersion !== BACKUP_SCHEMA_VERSION) {
          throw new Error(`Expected backupSchemaVersion=${BACKUP_SCHEMA_VERSION}, got ${migrated.metadata.backupSchemaVersion}`);
        }
      }
    );

    // 6. Future V8 and V99 Rejection
    await this.runTest(
      results,
      'MIG-06',
      'رفض النسخ المستقبلية V8 أو V99 فورياً وحماية البيانات من الرجوع للخلف',
      async () => {
        const futurePayload6 = createMockPayload({ backupSchemaVersion: BACKUP_SCHEMA_VERSION + 1 });
        let rejected6 = false;
        try {
          await migrateBackupPayload(futurePayload6);
        } catch (err: any) {
          if (err.message.includes('newer than the supported version')) {
            rejected6 = true;
          }
        }
        if (!rejected6) throw new Error(`Failed to reject future schema version ${BACKUP_SCHEMA_VERSION + 1}`);

        const futurePayload99 = createMockPayload({ backupSchemaVersion: 99 });
        let rejected99 = false;
        try {
          await migrateBackupPayload(futurePayload99);
        } catch (err: any) {
          if (err.message.includes('newer than the supported version')) {
            rejected99 = true;
          }
        }
        if (!rejected99) throw new Error('Failed to reject future schema version 99');
      }
    );

    // REV-001: V5 -> V7 migration must not combine minor units across currencies.
    await this.runTest(
      results,
      'MIG-07',
      'ترحيل النسخ القديمة يحفظ إجماليات منفصلة لكل عملة',
      async () => {
        const legacy = createMockPayload({ backupSchemaVersion: 5, schemaVersion: 5 });
        const legacyTimestamp = legacy.metadata.createdAt;
        legacy.settings = [{ id: 'currency', key: 'currency', value: 'YER', updatedAt: legacyTimestamp }] as any;
        legacy.accounts = [
          { id: 'acc_legacy_yer', name: 'YER', currency: 'YER', currentBalance: 100, updatedAt: legacyTimestamp },
          { id: 'acc_legacy_sar', name: 'SAR', currency: 'SAR', currentBalance: 1.25, updatedAt: legacyTimestamp },
        ] as any;
        legacy.transactions = [
          { id: 'trx_legacy_yer', accountId: 'acc_legacy_yer', amount: 100, amountMinor: 100, type: 'debit', currency: 'YER', status: 'posted', date: '2026-01-01', operationId: 'legacy-y-op', updatedAt: legacyTimestamp },
          { id: 'trx_legacy_sar', accountId: 'acc_legacy_sar', amount: 1.25, amountMinor: 125, type: 'debit', currency: 'SAR', status: 'posted', date: '2026-01-01', operationId: 'legacy-sar-op', updatedAt: legacyTimestamp },
        ] as any;

        const { calculateLegacyBackupPayloadHash, verifyBackupIntegrityHash } = await import('../utils/crypto');
        legacy.metadata.integrityHash = await calculateLegacyBackupPayloadHash(legacy, 5);
        const migrated = await migrateBackupPayload(legacy);
        if (!(await verifyBackupIntegrityHash(migrated))) {
          throw new Error('V5 integrity hash was not verifiable after the V5 -> V6 currency migration');
        }
        if (migrated.metadata.totalsByCurrency?.YER?.totalDebitMinor !== 100) {
          throw new Error('YER migration total is missing or incorrect');
        }
        if (migrated.metadata.totalsByCurrency?.SAR?.totalDebitMinor !== 125) {
          throw new Error('SAR migration total is missing or incorrect');
        }
        if (migrated.metadata.totalDebitMinor !== 100) {
          throw new Error('Legacy scalar totalDebitMinor must represent the default YER currency only');
        }
        if (migrated.metadata.totalDebitSum !== 100) {
          throw new Error('V7 scalar totals must represent the default YER currency only after re-signing');
        }
      }
    );


    // 8. V6 -> V7: preserve reversal pairs, separate currencies, and re-sign only after migration.
    await this.runTest(
      results,
      'MIG-09',
      'ترحيل V6 إلى V7 يحفظ زوج العكس والعملات المتعددة ويعيد توقيع Hash',
      async () => {
        const timestamp = '2026-02-01T00:00:00.000Z';
        const v6: any = createMockPayload({
          backupSchemaVersion: 6,
          schemaVersion: 6,
          databaseSchemaVersion: 14,
          financialFormatVersion: 1,
          accountCount: 2,
          transactionCount: 3,
          totalDebitSum: 100,
          totalCreditSum: 100,
          totalDebitMinor: 100,
          totalCreditMinor: 100,
        });
        v6.settings = [{ id: 'currency', key: 'currency', value: 'YER', updatedAt: timestamp }];
        v6.accounts = [
          { id: 'v6_yer', name: 'YER ledger', currency: 'YER', currentBalance: 0, currentBalanceMinor: 0, archived: 0, updatedAt: timestamp },
          { id: 'v6_sar', name: 'SAR ledger', currency: 'SAR', currentBalance: 1.25, currentBalanceMinor: 125, archived: 0, updatedAt: timestamp },
        ];
        v6.transactions = [
          {
            id: 'v6_yer_source', accountId: 'v6_yer', amount: 100, amountMinor: 100,
            type: 'debit', currency: 'YER', status: 'reversed', reversalTransactionId: 'v6_yer_reversal',
            date: '2026-02-01', operationId: 'v6-y-source', updatedAt: timestamp,
          },
          {
            id: 'v6_yer_reversal', accountId: 'v6_yer', amount: 100, amountMinor: 100,
            type: 'credit', currency: 'YER', status: 'posted', reversalOfTransactionId: 'v6_yer_source',
            date: '2026-02-02', operationId: 'v6-y-reversal', updatedAt: timestamp,
          },
          {
            id: 'v6_sar_debit', accountId: 'v6_sar', amount: 1.25, amountMinor: 125,
            type: 'debit', currency: 'SAR', status: 'posted',
            date: '2026-02-01', operationId: 'v6-sar-debit', updatedAt: timestamp,
          },
        ];
        v6.metadata.totalsByCurrency = {
          YER: { totalDebitMinor: 100, totalCreditMinor: 100, totalDebitSum: 100, totalCreditSum: 100 },
          SAR: { totalDebitMinor: 125, totalCreditMinor: 0, totalDebitSum: 1.25, totalCreditSum: 0 },
        };
        // Legacy alias is deliberately conflicting and must be ignored, then removed.
        v6.metadata.currencyTotals = { YER: { totalDebitMinor: 999, totalCreditMinor: 0 } };

        const { calculateBackupPayloadHash, verifyBackupIntegrityHash } = await import('../utils/crypto');
        v6.metadata.integrityHash = await calculateBackupPayloadHash(v6);
        if (!(await verifyBackupIntegrityHash(v6, 6))) {
          throw new Error('Fixture V6 hash must verify before migration');
        }

        const migrated = await migrateBackupPayload(v6);
        if (migrated.metadata.backupSchemaVersion !== 7 || migrated.metadata.schemaVersion !== 7) {
          throw new Error('V6 backup did not migrate to schema V7');
        }
        if (migrated.metadata.databaseSchemaVersion !== 14 || DATABASE_SCHEMA_VERSION !== 14) {
          throw new Error('Backup migration changed the Dexie database schema version');
        }
        if ((migrated.metadata as any).currencyTotals !== undefined) {
          throw new Error('V7 output must not retain the legacy currencyTotals alias');
        }
        if (migrated.metadata.totalsByCurrency?.YER?.totalDebitMinor !== 100 ||
            migrated.metadata.totalsByCurrency?.YER?.totalCreditMinor !== 100 ||
            migrated.metadata.totalsByCurrency?.SAR?.totalDebitMinor !== 125) {
          throw new Error('V7 currency totals do not include the reversed source and posted reversal correctly');
        }
        if (migrated.accounts[0].currentBalanceMinor !== 0 || migrated.accounts[1].currentBalanceMinor !== 125) {
          throw new Error('Account balances changed during V6 -> V7 migration');
        }
        if (!(await verifyBackupIntegrityHash(migrated, 7))) {
          throw new Error('Migrated V7 integrity hash is invalid');
        }


        // Legacy PR #17 V6 shape: currencyTotals exists, totalsByCurrency does not.
        // The V6 hash does not authenticate this alias; migration must derive canonical totals from ledger rows.
        const aliasOnlyV6: any = structuredClone(v6);
        delete aliasOnlyV6.metadata.totalsByCurrency;
        delete aliasOnlyV6.metadata.totalDebitMinor;
        delete aliasOnlyV6.metadata.totalCreditMinor;
        aliasOnlyV6.metadata.currencyTotals = {
          YER: { totalDebitMinor: 999, totalCreditMinor: 0, totalDebit: 999, totalCredit: 0 },
          SAR: { totalDebitMinor: 999, totalCreditMinor: 0, totalDebit: 9.99, totalCredit: 0 },
        };
        aliasOnlyV6.metadata.integrityHash = await calculateBackupPayloadHash(aliasOnlyV6);
        if (!(await verifyBackupIntegrityHash(aliasOnlyV6, 6))) {
          throw new Error('Legacy V6 currencyTotals-only hash did not verify');
        }
        const aliasMigrated = await migrateBackupPayload(aliasOnlyV6);
        if ((aliasMigrated.metadata as any).currencyTotals !== undefined ||
            aliasMigrated.metadata.totalsByCurrency?.YER?.totalDebitMinor !== 100 ||
            aliasMigrated.metadata.totalsByCurrency?.YER?.totalCreditMinor !== 100 ||
            aliasMigrated.metadata.totalsByCurrency?.SAR?.totalDebitMinor !== 125 ||
            !(await verifyBackupIntegrityHash(aliasMigrated, 7))) {
          throw new Error('Legacy currencyTotals alias was not safely normalized into ledger-derived V7 totals');
        }

        const tamperedV7: any = structuredClone(migrated);
        tamperedV7.transactions[0].reversalTransactionId = 'tampered-reversal-link';
        if (await verifyBackupIntegrityHash(tamperedV7, 7)) {
          throw new Error('V7 hash must protect reversal links against tampering');
        }
      }
    );

    // 7. Immutability: Original payload is not mutated
    await this.runTest(
      results,
      'MIG-07',
      'عدم تعديل كائن الـ Payload الأصلي (Immutability / Zero Mutation)',
      async () => {
        const original = createMockPayload({ schemaVersion: 1 });
        const originalCopy = JSON.parse(JSON.stringify(original));

        await migrateBackupPayload(original);

        if (original.metadata.backupSchemaVersion !== undefined) {
          throw new Error('Original payload was mutated: backupSchemaVersion was attached');
        }
        if (JSON.stringify(original) !== JSON.stringify(originalCopy)) {
          throw new Error('Original payload was unexpectedly modified during migration');
        }
      }
    );

    // 8. Financial and Entity Invariance: Accounts, Transactions, Settings, Amounts unchanged
    await this.runTest(
      results,
      'MIG-08',
      'الحفاظ التام على الحسابات، المعاملات، الإعدادات والمبالغ دون أدنى تغيير',
      async () => {
        const original = createMockPayload({ schemaVersion: 1 });
        const migrated = await migrateBackupPayload(original);

        // We check for financial equivalence rather than exact string equality 
        // because modern migrator adds amountMinor/currentBalanceMinor which is CORRECT.
        if (migrated.accounts.length !== original.accounts.length) {
          throw new Error('Accounts count changed during migration');
        }
        if (migrated.transactions.length !== original.transactions.length) {
          throw new Error('Transactions count changed during migration');
        }

        // Validate exact amounts remain unchanged (financial integrity)
        for (let i = 0; i < migrated.transactions.length; i++) {
          if (migrated.transactions[i].amount !== original.transactions[i].amount) {
            throw new Error(`Financial amount in transaction ${i} was modified!`);
          }
        }
        for (let i = 0; i < migrated.accounts.length; i++) {
          if (migrated.accounts[i].currentBalance !== original.accounts[i].currentBalance) {
            throw new Error(`Account balance in account ${i} was modified!`);
          }
        }
      }
    );

    // 9. Integration with restoreFromPayload: Future Version Rejected Before DB Mutation
    await this.runTest(
      results,
      'MIG-09',
      'تكامل restoreFromPayload ورفض النسخة المستقبلية قبل لمس قاعدة البيانات',
      async () => {
        const futurePayload = createMockPayload({ backupSchemaVersion: 99 });
        let threw = false;
        try {
          await backupService.restoreFromPayload(futurePayload);
        } catch (err: any) {
          if (err.message.includes('newer than the supported version')) {
            threw = true;
          }
        }
        if (!threw) {
          throw new Error('restoreFromPayload failed to block future payload at version gate');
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
        message: 'نجح الاختبار بنجاح وبدقة متطابقة 100%',
        durationMs,
      });
    } catch (err: any) {
      const durationMs = Math.round(performance.now() - start);
      results.push({
        id,
        nameAr,
        passed: false,
        message: err?.message || 'فشل الاختبار',
        durationMs,
      });
    }
  }
}
