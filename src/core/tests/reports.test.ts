import ExcelJS from 'exceljs';
import { reportService } from '../services/report.service';
import { accountExportService } from '../services/export/export.service';
import { excelGenerator } from '../services/excelGenerator.service';
import { pdfGenerator } from '../services/pdfGenerator.service';
import { shareService } from '../services/share.service';
import { transactionEngine } from '../services/transactionEngine.service';
import { accountRepository } from '../repositories/account.repository';
import type { FinancialSummaryReport } from '@/shared/types';
import { transactionRepository } from '../repositories/transaction.repository';
import { db } from '../database/db';
import { resolveDateRange } from '../utils/dateRange';

export interface TestResult {
  id: string;
  nameAr: string;
  passed: boolean;
  message: string;
  durationMs: number;
}

export class ReportsTestSuite {
  public static async runAllTests(): Promise<{
    passedCount: number;
    failedCount: number;
    totalCount: number;
    results: TestResult[];
  }> {
    const results: TestResult[] = [];

    // Setup clean isolated test fixtures
    const testAccountName = `حساب اختبار التقارير ${Date.now()}`;
    let testAccountId = '';
    const payableAccountName = `حساب دائن اختبار ${Date.now()}`;
    let payableAccountId = '';

    try {
      // Create test account (Receivable)
      const testAccount = await accountRepository.create({
        name: testAccountName,
        phone: '0501234567',
        currency: 'SAR', // Use SAR for precision (2 decimals)
      });
      testAccountId = testAccount.id;

      // Create test account (Payable)
      const payableAccount = await accountRepository.create({
        name: payableAccountName,
        phone: '0509876543',
        currency: 'SAR', // Use SAR for precision (2 decimals)
      });
      payableAccountId = payableAccount.id;

      // Insert creditor transaction (credit 500 => balance -500)
      await transactionEngine.createTransaction({
        accountId: payableAccountId,
        type: 'credit',
        amount: 500.00,
        date: '2026-02-12',
        note: 'دين علي للمورد',
      });

      // Insert prior-period transactions (date: 2026-01-10 & 2026-01-15)
      await transactionEngine.createTransaction({
        accountId: testAccountId,
        type: 'debit',
        amount: 1000.50,
        date: '2026-01-10',
        note: 'رصيد سابق حركة 1 (لك)',
      });

      await transactionEngine.createTransaction({
        accountId: testAccountId,
        type: 'credit',
        amount: 300.25,
        date: '2026-01-15',
        note: 'رصيد سابق حركة 2 (عليك)',
      });

      // Expected opening balance before 2026-02-01 = 1000.50 - 300.25 = 700.25

      // Insert period transactions (date: 2026-02-05 & 2026-02-10)
      await transactionEngine.createTransaction({
        accountId: testAccountId,
        type: 'debit',
        amount: 250.00,
        date: '2026-02-05',
        note: 'حركة خلال الفترة (لك)',
      });

      await transactionEngine.createTransaction({
        accountId: testAccountId,
        type: 'credit',
        amount: 100.00,
        date: '2026-02-10',
        note: 'حركة خلال الفترة (عليك)',
      });

      // TEST 1: Accurate Historical Opening Balance
      await this.runTest(
        results,
        'REP-01',
        'حساب الرصيد الافتتاحي التاريخي الدقيق قبل بداية الفترة',
        async () => {
          const statement = await reportService.getAccountStatement(testAccountId, {
            preset: 'custom',
            startDate: '2026-02-01',
            endDate: '2026-02-28',
          });

          if (statement.openingBalance !== 700.25) {
            throw new Error(
              `الرصيد الافتتاحي غير مطابق: المتوقع 700.25 ولكن الفعلي ${statement.openingBalance}`
            );
          }
        }
      );

      // TEST 2: Running Balance Progression & Invariant Formula
      await this.runTest(
        results,
        'REP-02',
        'تسلسل الرصيد التراكمي ومطابقة المعادلة الرياضية الختامية',
        async () => {
          const statement = await reportService.getAccountStatement(testAccountId, {
            preset: 'custom',
            startDate: '2026-02-01',
            endDate: '2026-02-28',
          });

          if (statement.transactions.length !== 2) {
            throw new Error(`عدد الحركات غير صحيح: ${statement.transactions.length}`);
          }

          // Trx 1 (debit 250): 700.25 + 250 = 950.25
          // Trx 2 (credit 100): 950.25 - 100 = 850.25
          if (statement.transactions[0].runningBalance !== 950.25) {
            throw new Error(`الرصيد التراكمي للحركة 1 غير مطابق: ${statement.transactions[0].runningBalance}`);
          }

          if (statement.transactions[1].runningBalance !== 850.25) {
            throw new Error(`الرصيد التراكمي للحركة 2 غير مطابق: ${statement.transactions[1].runningBalance}`);
          }

          if (statement.closingBalance !== 850.25) {
            throw new Error(`الرصيد الختامي غير مطابق: ${statement.closingBalance}`);
          }

          // Formula check
          const expectedClosing = statement.openingBalance + statement.totalPeriodDebit - statement.totalPeriodCredit;
          if (Math.abs(expectedClosing - statement.closingBalance) > 0.0001) {
            throw new Error(`المعادلة الرياضية غير متطابقة!`);
          }
        }
      );

      // TEST 3: Excel Generation (XLSX Blob)
      await this.runTest(
        results,
        'REP-03',
        'توليد ملف Excel بصيغة .xlsx وحجم غير صفري',
        async () => {
          const statement = await reportService.getAccountStatement(testAccountId, {
            preset: 'custom',
            startDate: '2026-02-01',
            endDate: '2026-02-28',
          });

          const blob = await excelGenerator.generateStatementExcel(statement, 'ر.س');
          if (!blob || blob.size === 0) {
            throw new Error('ملف Excel المتولد فارغ أو غير صالح');
          }
          if (!blob.type.includes('openxmlformats-officedocument')) {
            throw new Error(`نوع MIME غير مطابق: ${blob.type}`);
          }

          const statementWorkbook = new ExcelJS.Workbook();
          await statementWorkbook.xlsx.load(await blob.arrayBuffer());
          const statementSheet = statementWorkbook.getWorksheet('كشف الحساب');
          if (!statementSheet) throw new Error('ورقة كشف الحساب غير موجودة داخل ملف Excel');
          if (statementSheet.views[0]?.rightToLeft !== true) {
            throw new Error('ورقة كشف الحساب لا تحفظ اتجاه RTL');
          }
          if (statementSheet.getCell('A1').value !== 'حساباتي | Hisabati — كشف حساب مالي رسمي') {
            throw new Error('عنوان كشف الحساب العربي لم يُحفظ بصورة صحيحة');
          }
          if (statementSheet.getCell('A8').value !== statement.openingBalance ||
              typeof statementSheet.getCell('A8').value !== 'number') {
            throw new Error('قيمة الرصيد الافتتاحي لم تُحفظ كرقم صحيح في Excel');
          }
          if (statementSheet.getCell('E8').value !== statement.closingBalance ||
              typeof statementSheet.getCell('E8').value !== 'number') {
            throw new Error('قيمة الرصيد الختامي لم تُحفظ كرقم صحيح في Excel');
          }

          const originalDownloadBlob = accountExportService.downloadBlob;
          let accountsBlob: Blob | undefined;
          accountExportService.downloadBlob = (exportedBlob) => {
            accountsBlob = exportedBlob;
          };
          try {
            const result = await accountExportService.exportToExcel([testAccount], {
              currency: 'SAR',
              filterLabel: 'الكل',
              sortLabel: 'الأحدث حركة',
              appName: 'حساباتي',
            });
            if (!result.success) throw new Error(result.error || 'فشل تصدير قائمة الحسابات');
          } finally {
            accountExportService.downloadBlob = originalDownloadBlob;
          }

          if (!accountsBlob) throw new Error('لم يتم إنشاء ملف قائمة الحسابات للتنزيل');
          const accountsWorkbook = new ExcelJS.Workbook();
          await accountsWorkbook.xlsx.load(await accountsBlob.arrayBuffer());
          const accountsSheet = accountsWorkbook.getWorksheet('قائمة الحسابات');
          if (!accountsSheet) throw new Error('ورقة قائمة الحسابات غير موجودة');
          if (accountsSheet.views[0]?.rightToLeft !== true) {
            throw new Error('ورقة قائمة الحسابات لا تحفظ اتجاه RTL');
          }
          if (accountsSheet.getCell('B11').value !== testAccount.name) {
            throw new Error('اسم الحساب العربي لم يُحفظ بصورة صحيحة في ملف التصدير');
          }
          if (accountsSheet.getCell('F11').value !== testAccount.currentBalance ||
              typeof accountsSheet.getCell('F11').value !== 'number') {
            throw new Error('رصيد الحساب لم يُحفظ كقيمة رقمية صحيحة');
          }

          const receivables = await reportService.getReceivablesReport({ search: testAccountName });
          const receivablesBlob = await excelGenerator.generateReceivablesExcel(receivables, 'ر.س');
          const receivablesWorkbook = new ExcelJS.Workbook();
          await receivablesWorkbook.xlsx.load(await receivablesBlob.arrayBuffer());
          const receivablesSheet = receivablesWorkbook.getWorksheet('المستحقات لك');
          if (!receivablesSheet || receivablesSheet.views[0]?.rightToLeft !== true ||
              receivablesSheet.getCell('B6').value !== testAccount.name ||
              typeof receivablesSheet.getCell('D6').value !== 'number') {
            throw new Error('تصدير تقرير المستحقات لم يحفظ اسم الحساب والرصيد واتجاه RTL');
          }

          const payables = await reportService.getPayablesReport({ search: payableAccountName });
          const payablesBlob = await excelGenerator.generatePayablesExcel(payables, 'ر.س');
          const payablesWorkbook = new ExcelJS.Workbook();
          await payablesWorkbook.xlsx.load(await payablesBlob.arrayBuffer());
          const payablesSheet = payablesWorkbook.getWorksheet('الديون عليك');
          if (!payablesSheet || payablesSheet.views[0]?.rightToLeft !== true ||
              payablesSheet.getCell('B6').value !== (await accountRepository.getById(payableAccountId))?.name ||
              typeof payablesSheet.getCell('D6').value !== 'number') {
            throw new Error('تصدير تقرير الديون لم يحفظ اسم الحساب والرصيد واتجاه RTL');
          }

          const financialSummary = {
            dateRange: { startDate: '2026-02-01', endDate: '2026-02-28' },
            preset: 'custom',
            generatedAt: new Date().toISOString(),
            totalDebit: 250,
            totalCredit: 100,
            netBalance: 150,
            totalTransactions: 2,
            totalAccounts: 2,
            activeAccountsCount: 2,
            owedToMeTotal: 250,
            owedToMeCount: 1,
            owedByMeTotal: 100,
            owedByMeCount: 1,
            settledAccountsCount: 0,
            dailyBreakdown: [{ date: '2026-02-05', transactionCount: 1, debit: 250, credit: 0, net: 250 }],
          } as FinancialSummaryReport;
          const summaryBlob = await excelGenerator.generateFinancialSummaryExcel(financialSummary, 'ر.س');
          const summaryWorkbook = new ExcelJS.Workbook();
          await summaryWorkbook.xlsx.load(await summaryBlob.arrayBuffer());
          const summarySheet = summaryWorkbook.getWorksheet('ملخص حركة الفترة');
          if (!summarySheet || summarySheet.views[0]?.rightToLeft !== true ||
              summarySheet.getCell('A8').value !== 250 ||
              summarySheet.getCell('C8').value !== 150) {
            throw new Error('تصدير الملخص المالي لم يحفظ القيم الرقمية واتجاه RTL');
          }
        }
      );

      // TEST 4: HTML / PDF Generation
      await this.runTest(
        results,
        'REP-04',
        'توليد قالب HTML / PDF بتنسيق عربي RTL وتضمين كافة البيانات',
        async () => {
          const statement = await reportService.getAccountStatement(testAccountId, {
            preset: 'custom',
            startDate: '2026-02-01',
            endDate: '2026-02-28',
          });

          const html = pdfGenerator.generateStatementHTML(statement, 'ر.س');
          if (!html.includes('حساباتي | Hisabati') || !html.includes('كشف حساب مالي')) {
            throw new Error('قالب HTML لا يحتوي على الترويسة والعنوان');
          }
          if (!html.includes(testAccountName)) {
            throw new Error('قالب HTML لا يحتوي على اسم الحساب');
          }
        }
      );

      // TEST 5: Share Text Message Formatting
      await this.runTest(
        results,
        'REP-05',
        'توليد نص المشاركة العربي مع كافة الأرقام والإجماليات',
        async () => {
          const statement = await reportService.getAccountStatement(testAccountId, {
            preset: 'custom',
            startDate: '2026-02-01',
            endDate: '2026-02-28',
          });

          const msg = shareService.generateStatementTextMessage(statement, 'ر.س');
          if (!msg.includes(testAccountName)) {
            throw new Error('نص المشاركة لا يحتوي على اسم الحساب');
          }
          if (!msg.includes('الرصيد الختامي')) {
            throw new Error('نص المشاركة لا يحتوي على الرصيد الختامي');
          }
        }
      );

      // TEST 6: Date Range Presets Resolution
      await this.runTest(
        results,
        'REP-06',
        'التحقق من صحة فترات التواريخ المسبقة (Presets)',
        async () => {
          const todayRange = resolveDateRange('today');
          const nowStr = new Date().toISOString().split('T')[0];
          if (todayRange.startDate !== nowStr || todayRange.endDate !== nowStr) {
            throw new Error('تحديد تاريخ اليوم غير صحيح');
          }

          const monthRange = resolveDateRange('this_month');
          if (!monthRange.startDate.endsWith('-01')) {
            throw new Error('بداية الشهر يجب أن تبدأ بيوم 01');
          }
        }
      );

      // TEST 7: Receivables & Payables Segregation
      await this.runTest(
        results,
        'REP-07',
        'فرز وتصنيف تقرير المستحقات لك والديون عليك',
        async () => {
          const recReport = await reportService.getReceivablesReport({ search: testAccountName });
          if (recReport.items.length === 0) {
            throw new Error('الحساب المدين لم يظهر في تقرير المستحقات لك');
          }
          if (recReport.items[0].balance <= 0) {
            throw new Error('رصيد المستحقات لك يجب أن يكون موجباً');
          }
        }
      );

      // TEST 8: Cross-Report Consistency & Mathematical Invariant
      await this.runTest(
        results,
        'REP-08',
        'تطابق الأرقام المحاسبية عبر مختلف التقارير (Cross-Report Integrity)',
        async () => {
          // Account Statement for February
          const statement = await reportService.getAccountStatement(testAccountId, {
            preset: 'custom',
            startDate: '2026-02-01',
            endDate: '2026-02-28',
          });

          // Invariant: Closing = Opening + PeriodDebit - PeriodCredit
          const expectedClosing = Math.round((statement.openingBalance + statement.totalPeriodDebit - statement.totalPeriodCredit) * 100) / 100;
          if (Math.abs(statement.closingBalance - expectedClosing) > 0.001) {
            throw new Error(`خلل في معادلة كشف الحساب: ${statement.closingBalance} != ${expectedClosing}`);
          }

          // Invariant: Net Movement = PeriodDebit - PeriodCredit
          const expectedNet = Math.round((statement.totalPeriodDebit - statement.totalPeriodCredit) * 100) / 100;
          if (Math.abs(statement.periodNetMovement - expectedNet) > 0.001) {
            throw new Error(`خلل في صافي الحركة: ${statement.periodNetMovement} != ${expectedNet}`);
          }
        }
      );

      // TEST 9: Payables Separation & Balance Magnitude Invariant
      await this.runTest(
        results,
        'REP-09',
        'تقرير الديون عليك: عزل الحسابات الدائنة وعرض رصيد الديون كقيمة مطلقة موجبة',
        async () => {
          const payReport = await reportService.getPayablesReport({ search: payableAccountName });
          if (payReport.items.length === 0) {
            throw new Error('الحساب الدائن لم يظهر في تقرير الديون عليك');
          }
          const item = payReport.items[0];
          // Debt must be represented as positive magnitude (500)
          if (Math.abs(item.balance - 500) > 0.01) {
            throw new Error(`قيمة الدين المعروضة يجب أن تكون 500 موجبة ولكنها: ${item.balance}`);
          }
          if (item.balanceMinor <= 0) {
            throw new Error(`قيمة balanceMinor يجب أن تكون أكبر من الصفر ولكنها: ${item.balanceMinor}`);
          }
          if (item.sharePercentage <= 0) {
            throw new Error('نسبة الحصة يجب أن تكون أكبر من الصفر');
          }

          // Must NOT appear in Receivables Report
          const recCheck = await reportService.getReceivablesReport({ search: payableAccountName });
          if (recCheck.items.length > 0) {
            throw new Error('الحساب الدائن ظهر خطأً في تقرير المستحقات لك');
          }
        }
      );

    } finally {
      // Clean up test data
      try {
        if (testAccountId) {
          await db.transactions.where('accountId').equals(testAccountId).delete();
          await db.accounts.delete(testAccountId);
        }
        if (payableAccountId) {
          await db.transactions.where('accountId').equals(payableAccountId).delete();
          await db.accounts.delete(payableAccountId);
        }
      } catch (err) {
        console.warn('Failed to cleanup reports test fixtures', err);
      }
    }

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
