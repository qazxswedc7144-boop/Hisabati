export const EXCEL_MIME_TYPE =
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

export async function createExcelWorkbookBlob(
  worksheetName: string,
  rows: Array<Array<string | number>>,
  columnWidths: number[]
): Promise<Blob> {
  // Load the large spreadsheet engine only when a user starts an export.
  const { default: ExcelJS } = await import('exceljs');
  const workbook = new ExcelJS.Workbook();
  workbook.creator = 'Hisabati';
  workbook.created = new Date();
  workbook.modified = new Date();

  const worksheet = workbook.addWorksheet(worksheetName);
  worksheet.views = [{ rightToLeft: true }];
  worksheet.columns = columnWidths.map((width) => ({ width }));
  worksheet.addRows(rows);

  const output = await workbook.xlsx.writeBuffer();
  const bytes = new Uint8Array(output);
  const arrayBuffer = bytes.buffer.slice(
    bytes.byteOffset,
    bytes.byteOffset + bytes.byteLength
  ) as ArrayBuffer;

  return new Blob([arrayBuffer], { type: EXCEL_MIME_TYPE });
}
