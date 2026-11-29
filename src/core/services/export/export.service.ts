import { createExcelWorkbookBlob } from './excelWorkbook';
import type { Account, CurrencyCode } from '@/shared/types';
import { formatCurrency, formatDate } from '@/core/utils/formatters';

export interface ExportOptions {
  currency: CurrencyCode;
  filterLabel: string;   // "الكل" | "لك عنده" | ...
  sortLabel: string;     // "الأحدث حركة" | ...
  appName?: string;      // "حساباتي"
}

export interface ExportResult {
  success: boolean;
  filename?: string;
  error?: string;
  method?: 'share' | 'download';
}

const CATEGORY_NAMES: Record<string, string> = {
  customer: 'عميل',
  supplier: 'مورد',
  personal: 'شخصي',
  other: 'أخرى',
};

export class AccountExportService {
  /**
   * Helper to trigger client-side download for a Blob
   */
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

  /**
   * Exports accounts list to Excel (.xlsx) file
   */
  public async exportToExcel(accounts: Account[], options: ExportOptions): Promise<ExportResult> {
    try {
      const today = new Date().toISOString().split('T')[0];
      const filename = `قائمة_الحسابات_${today}.xlsx`;

      // Financial totals
      let totalReceivables = 0; // لك عنده
      let totalPayable���q�^