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
   ���q�^