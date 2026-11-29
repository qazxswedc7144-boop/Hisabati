import {
  AccountStatementReport,
  ReceivablesReport,
  PayablesReport,
  FinancialSummaryReport,
} from '@/shared/types';
import { createExcelWorkbookBlob } from './export/excelWorkbook';

export class ExcelGeneratorService {
  public downloadBlob(blob: Blob, filename: string): void {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  }

  public async generateStatementExcel(
    statement: AccountStatementReport,
    currency: string = 'ر.س'
  ): Promise<Blob> {
    const data: Array<Array<string | number>> = [
      ['حساباتي | Hisabati — كشف حساب مالي رسمي'],
      ['اسم الحساب:', statement.account.name, '', 'رقم الهاتف:', statement.account.phone || '—'],
      ['الفترة الزمنية:', `${statement.dateRange.startDate} إلى ${statement.dateRange.endDate}`, '', 'تاريخ الاستخراج:', new Date().toISOString().split('T')[0]],
      ['العملة:', currency, '', 'حالة الحساب:', statement.account.archived ? 'مؤرشف' : 'نشط'],
      [],
      ['الملخص المالي للفترة'],
      ['الرصيد الافتتاحي', 'إجمالي لك (مدين +)', 'إجمالي عليك (دائن -)', 'صافي حركة الفترة', 'الرصيد الختامي'],
      [statement.openingBalance, state���q�^