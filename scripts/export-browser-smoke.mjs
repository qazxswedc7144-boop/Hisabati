import assert from 'node:assert/strict';
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE);
import ExcelJS from 'exceljs';

const browser = await chromium.launch({ headless: true });
try {
  const context = await browser.newContext({ acceptDownloads: true });
  const page = await context.newPage();
  await page.goto('http://127.0.0.1:4173/export-browser-smoke.html', {
    waitUntil: 'networkidle',
  });

  const [download] = await Promise.all([
    page.waitForEvent('download', { timeout: 30_000 }),
    page.locator('#export').click(),
  ]);

  assert.match(download.suggestedFilename(), /^قائمة_الحسابات_\d{4}-\d{2}-\d{2}\.xlsx$/);
  const filePath = await download.path();
  assert.ok(filePath, 'Browser did not provide a downloaded file path');

  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.readFile(filePath);
  const sheet = workbook.getWorksheet('قائمة الحسابات');
  assert.ok(sheet, 'Downloaded XLSX is missing the Arabic worksheet');
  assert.equal(sheet.views[0]?.rightToLeft, true, 'Worksheet RTL flag was not preserved');
  assert.equal(sheet.getCell('B11').value, 'حساب اختبار عربي');
  assert.equal(sheet.getCell('F11').value, 125.5);
  assert.equal(typeof sheet.getCell('F11').value, 'number');

  const result = await page.evaluate(() => window.__exportResult);
  assert.equal(result?.success, true, 'Export service failed: ' + (result?.error ?? 'unknown error'));
  console.log('Browser export smoke test passed: downloaded XLSX opened and Arabic/RTL/numeric cells verified.');
} finally {
  await browser.close();
}
