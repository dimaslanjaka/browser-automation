import moment from 'moment';
import { PageContext, PuppeteerPageType } from '../../puppeteer/context/PageContext.js';
import { maximizeWindow, pageScreenshot, typeAndTrigger } from '../../puppeteer_utils.js';
import { sleep } from '../../utils/browser.js';

export interface SkrinDataCheckerOptions {
  fromDate?: string;
  toDate?: string;
  screenshot?: boolean;
  screenshotPath?: string;
}

/**
 * Navigates to the screening page, searches by NIK and date range,
 * removes duplicate rows from the screening grid, optionally takes a screenshot, and returns row count.
 */
export async function skrinDataChecker(
  pageCtx: PuppeteerPageType,
  nik: string,
  tanggalEntry: string,
  options?: SkrinDataCheckerOptions
): Promise<number> {
  const page = pageCtx instanceof PageContext || ('raw' in pageCtx && 'page' in pageCtx)
    ? (pageCtx as PageContext)
    : PageContext.fromPage(pageCtx as any);

  await page.goto('https://sumatera.sitb.id/sitb2024/skrining', {
    waitUntil: 'networkidle0'
  });

  await page.waitForSelector('#nik_peserta', { visible: true });

  await page.evaluate((targetNik) => {
    const input = document.getElementById('nik_peserta') as HTMLInputElement | null;
    if (input) {
      input.value = targetNik;
      input.dispatchEvent(new Event('input', { bubbles: true }));
    }
  }, nik);

  const parsedDate = moment(tanggalEntry, ['DD/MM/YYYY', 'YYYY-MM-DD'], true);
  const fromDate = options?.fromDate ?? `01/${String(parsedDate.month() + 1).padStart(2, '0')}/${parsedDate.year()}`;
  const toDate = options?.toDate ?? parsedDate.format('DD/MM/YYYY');

  await typeAndTrigger(pageCtx, '#from_tgl_skrining', fromDate);
  await typeAndTrigger(pageCtx, '#to_tgl_skrining', toDate);

  await page.click('#btnCari');

  await page.waitForSelector('#grid_ta_skrining', { visible: true });
  await sleep(1000);

  // Remove duplicate rows by clicking delete button and confirming modal
  let duplicatesRemoved = 0;

  while (true) {
    // Get all rows and their data
    const rowData = await page.evaluate(() => {
      const tbody = document.querySelector('#grid_ta_skrining tbody');
      if (!tbody) return [];

      const rows = Array.from(tbody.querySelectorAll('tr'));
      return rows.map((row, rowIndex) => {
        const cells = Array.from(row.querySelectorAll('td'));
        // Skip first column (row number) and last column (action buttons)
        const dataCells = cells.slice(1, -1);
        const rowKey = dataCells.map((c) => c.textContent?.trim() || '').join('|');
        return { rowIndex, rowKey };
      });
    });

    console.log(`Grid has ${rowData.length} row(s)`);
    if (rowData.length > 0) {
      console.log(
        'Row keys:',
        rowData.map((r) => r.rowKey)
      );
    }

    // Find duplicates (keep first occurrence)
    const seen = new Set<string>();
    const duplicateIndices: number[] = [];

    for (const { rowIndex, rowKey } of rowData) {
      if (seen.has(rowKey)) {
        duplicateIndices.push(rowIndex);
      } else {
        seen.add(rowKey);
      }
    }

    console.log(`Found ${duplicateIndices.length} duplicate row(s) to remove`);

    if (duplicateIndices.length === 0) break;

    // Delete each duplicate row (process from last to first to keep indices valid)
    for (const rowIndex of duplicateIndices.reverse()) {
      const deleteSelector = `#grid_ta_skrining tbody tr:nth-child(${rowIndex + 1}) .v-close.k-grid-Delete`;
      try {
        console.log(`Attempting to delete row ${rowIndex + 1} with selector: ${deleteSelector}`);
        await page.waitForSelector(deleteSelector, { visible: true, timeout: 5000 });
        await page.click(deleteSelector);

        // Wait for confirmation modal
        await page.waitForSelector('#dialogconfirm_wnd_title', { visible: true, timeout: 5000 });
        await sleep(300);

        // Click "Ya" to confirm deletion
        await page.waitForSelector('#dialogconfirm #yesButton', { visible: true, timeout: 5000 });
        await page.click('#dialogconfirm #yesButton');

        // Wait for modal to close
        await page
          .waitForSelector('#dialogconfirm_wnd_title', { hidden: true, timeout: 5000 })
          .catch(() => {});
        await sleep(500);

        duplicatesRemoved++;
        console.log(`Successfully deleted row ${rowIndex + 1}`);
      } catch (err) {
        console.warn(`Failed to delete row ${rowIndex + 1}:`, err);
      }
    }

    // Wait for grid to refresh after batch of deletions
    await sleep(1000);
  }

  if (duplicatesRemoved > 0) {
    console.log(`Deleted ${duplicatesRemoved} duplicate row(s) from grid`);
  }

  // Optional screenshot utility
  if (options?.screenshot && options?.screenshotPath) {
    await maximizeWindow(page);
    await sleep(1000);
    await pageScreenshot(page, {
      path: options.screenshotPath,
      selector: '#grid_ta_skrining',
      type: 'jpeg',
      quality: 70
    });
  }

  const rowCount = await page.evaluate(() => {
    const tbody = document.querySelector('#grid_ta_skrining tbody');
    if (!tbody) return 0;
    const rows = Array.from(tbody.querySelectorAll('tr'));
    if (rows.length === 1 && rows[0].textContent?.includes('No data to display')) {
      return 0;
    }
    return rows.length;
  });

  return rowCount;
}
