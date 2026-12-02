import Bluebird from 'bluebird';
import moment from 'moment';
import { fs, writefile } from 'sbg-utility';
import path from 'upath';
import { loadCsvData } from '../../../data/index.js';
import { ExcelRowData } from '../../../globals.js';
import { createSkrinDatabase } from '../../database/shared.js';
import { maximizeWindow, pageScreenshot, typeAndTrigger } from '../../puppeteer_utils.js';
import { autoLoginAndEnterSkriningPage } from '../../skrin_puppeteer.js';
import { getNumbersOnly, sleep } from '../../utils/browser.js';
import { imageFileToDataUrl, openImageExternally } from '../../utils/image.js';
import { decryptJson, encryptJson } from '../../utils/json-crypto.js';
import md5 from '../../utils/md5.js';
import { isValidNik } from '../../utils/xlsx/fixData.js';
import getPuppeteerWithParallel from './getPuppeteerWithParallel.js';

export const IMAGE_DATABASE_PATH = 'tmp/screenshot/metadata.bin';
export const IMAGE_DATABASE: Record<string, string> = fs.existsSync(IMAGE_DATABASE_PATH)
  ? decryptJson(fs.readFileSync(IMAGE_DATABASE_PATH, 'utf-8'), process.env.VITE_JSON_SECRET)
  : {};

// Build the local JPEG path from the NIK so tmp screenshots can be reused.
export function getTmpScreenshotPath(nik: string) {
  return path.join(process.cwd(), 'tmp', 'screenshot', `${md5(nik)}.jpg`);
}

// Resolve the published encrypted asset path stored in IMAGE_DATABASE.
export function getPublishedScreenshotPath(nik: string) {
  const imagePath = IMAGE_DATABASE[nik];
  if (!imagePath || !imagePath.startsWith('/assets/data/screenshots/')) return undefined;

  return path.join(process.cwd(), 'public', imagePath);
}

// Convert a tmp JPEG to an encrypted public .bin asset and update the in-memory index.
export function publishScreenshotFromTmp(data: ExcelRowData, tmpFilePath: string) {
  const outDir = path.join(process.cwd(), 'public', 'assets', 'data', 'screenshots');
  if (!fs.existsSync(outDir)) fs.mkdirSync(outDir, { recursive: true });

  const outFilename = `${md5(data.nik)}.bin`;
  const outPath = path.join(outDir, outFilename);
  const tmpOut = path.join(process.cwd(), 'tmp', `${md5(data.nik)}-${process.pid}.bin`);
  const uri = imageFileToDataUrl(tmpFilePath);

  writefile(tmpOut, encryptJson(uri, process.env.VITE_JSON_SECRET));
  fs.renameSync(tmpOut, outPath);
  IMAGE_DATABASE[data.nik] = `/assets/data/screenshots/${outFilename}`;
}

/**
 * Core scraping function
 */
let lastLoginTime = 0;

/**
 * Fetches and saves a screening screenshot for a single NIK.
 *
 * @param data The row to process.
 * @param page The active Puppeteer page.
 * @param options Processing options for custom NIKs and opening screenshots.
 * @returns A promise that resolves with an object indicating if valid data was found.
 */
export async function findData(
  data: ExcelRowData,
  page: import('../context/PageContext.js').PageContext,
  options?: {
    normalizedTargets?: string[];
    openScreenshots?: boolean;
    fromDate?: string;
    toDate?: string;
    screenshoot?: boolean;
  }
): Promise<{ result: boolean }> {
  const now = Date.now();
  if (!page || page.isClosed()) {
    throw new Error('Puppeteer page is not available');
  }

  // Reuse the tmp JPEG path for this NIK when taking a fresh screenshot.
  const tmpFilePath = getTmpScreenshotPath(data.nik);

  // Refresh login if the page is stale, the session is old, or not logged in (title doesn't contain "SITB welcome panel").
  const title = await page.title();
  const isLoggedIn = /SITB welcome panel/i.test(title);
  if (!page.url().includes('/skrining') || now - lastLoginTime > 10 * 60 * 1000 || !isLoggedIn) {
    await autoLoginAndEnterSkriningPage(page);
    lastLoginTime = now;
  }

  // Navigate to the screening page and fill the NIK and date range fields.
  await page.goto('https://sumatera.sitb.id/sitb2024/skrining', {
    waitUntil: 'networkidle0'
  });

  await page.waitForSelector('#nik_peserta', { visible: true });

  await page.evaluate((nik) => {
    const input = document.getElementById('nik_peserta') as HTMLInputElement | null;
    if (input) {
      input.value = nik;
      input.dispatchEvent(new Event('input', { bubbles: true }));
    }
  }, data.nik);

  const fromDate = options?.fromDate ?? `01/${String(moment().month() + 1).padStart(2, '0')}/${moment().year()}`;
  const toDate = options?.toDate ?? moment().format('DD/MM/YYYY');

  await typeAndTrigger(page, '#from_tgl_skrining', fromDate);
  await typeAndTrigger(page, '#to_tgl_skrining', toDate);

  await page.click('#btnCari');

  await page.waitForSelector('#grid_ta_skrining', { visible: true });

  await page.waitForFunction(() => {
    const tbody = document.querySelector('#grid_ta_skrining tbody');
    return tbody && tbody.querySelectorAll('tr').length > 0;
  });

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
        await page.waitForSelector('#dialogconfirm_wnd_title', { hidden: true, timeout: 5000 }).catch(() => {});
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

  // Take screenshot after duplicates are removed (if enabled)
  const { screenshoot = true } = options || {};
  if (screenshoot) {
    await maximizeWindow(page);
    await sleep(1000);

    await pageScreenshot(page, {
      path: tmpFilePath,
      selector: '#grid_ta_skrining',
      type: 'jpeg',
      quality: 70
    });

    await sleep(500);

    console.log(`Screenshot saved: ${path.relative(process.cwd(), tmpFilePath)}`);

    const { normalizedTargets = [], openScreenshots = false } = options || {};

    if (openScreenshots) {
      await openImageExternally(tmpFilePath);
    }

    if (normalizedTargets.length > 0 && normalizedTargets.includes(getNumbersOnly(data.nik))) {
      delete IMAGE_DATABASE[data.nik];
    }

    try {
      publishScreenshotFromTmp(data, tmpFilePath);
    } catch {
      IMAGE_DATABASE[data.nik] = `/tmp/screenshot/${path.basename(tmpFilePath)}`;
    }

    const tmpPath = path.join(process.cwd(), 'tmp', `${md5(data.nik)}-${process.pid}.json`);
    writefile(tmpPath, encryptJson(IMAGE_DATABASE, process.env.VITE_JSON_SECRET));
    fs.renameSync(tmpPath, IMAGE_DATABASE_PATH);
  }

  // Determine result: true if grid has rows that are not empty and not duplicated
  const hasValidRows = await page.evaluate(() => {
    const tbody = document.querySelector('#grid_ta_skrining tbody');
    if (!tbody) return false;
    const rows = Array.from(tbody.querySelectorAll('tr'));
    return rows.length > 0;
  });

  return { result: hasValidRows };
}

/**
 * Processes screening data, reusing existing screenshots when possible and fetching new ones when needed.
 */
export async function parallelSkrinCheck(options?: {
  specificNiks?: string[];
  force?: boolean;
  openScreenshots?: boolean;
  limit?: number;
  fromDate?: string;
  toDate?: string;
}) {
  const opts = {
    specificNiks: [] as string[],
    force: false,
    openScreenshots: false,
    fromDate: undefined as string | undefined,
    toDate: undefined as string | undefined,
    ...options
  };

  const { specificNiks, force, openScreenshots, limit, fromDate, toDate } = opts;

  const normalizedTargets: string[] = specificNiks.map(getNumbersOnly);

  if (normalizedTargets.length > 0) {
    console.log('Specific NIK mode:', normalizedTargets.join(', '));
  }

  if (force) {
    console.log('Force mode enabled: all data will be processed.');
  }

  const { page, release } = await getPuppeteerWithParallel();

  const database = createSkrinDatabase();

  const csvData = (await loadCsvData<ExcelRowData>()) as ExcelRowData[];

  console.log(`Loaded ${csvData.length} rows from CSV data.`);

  const dataKunto = await Bluebird.filter(csvData, async (data: ExcelRowData) => {
    // Only consider rows that already exist in the screening log database.
    const existing = await database.getLogById(getNumbersOnly(data.nik));
    if (!existing) return false;

    // Custom NIK mode should keep the row even if screenshots already exist.
    if (normalizedTargets.length > 0) return true;

    // Force mode processes the row without tmp/public screenshot checks.
    if (force) return true;

    // Reuse tmp/public state only in the default flow.
    const tmpFilePath = getTmpScreenshotPath(data.nik);
    const publishedFilePath = getPublishedScreenshotPath(data.nik);

    // If no tmp screenshot exists yet, fetch a new one.
    if (!fs.existsSync(tmpFilePath)) return true;

    // Keep the row when tmp exists but the published asset is missing.
    return !publishedFilePath || !fs.existsSync(publishedFilePath);
  });

  let toProcess: ExcelRowData[];

  if (normalizedTargets.length > 0) {
    toProcess = dataKunto.filter((d) => normalizedTargets.includes(getNumbersOnly(d.nik)));

    const foundSet = new Set(toProcess.map((d) => getNumbersOnly(d.nik)));
    const missing = normalizedTargets.filter((n) => !foundSet.has(n));

    if (missing.length > 0) {
      const fallback = dataKunto[0];
      for (const nik of missing) {
        toProcess.push({ ...fallback, nik: String(nik) });
      }
    }
  } else if (force) {
    toProcess = dataKunto;
  } else {
    const valid = dataKunto.filter((d) => isValidNik(d.nik));

    toProcess = valid.filter((data) => {
      if (!data.nik) return false;

      const published = getPublishedScreenshotPath(data.nik);
      return !published || !fs.existsSync(published);
    });
  }

  console.log(`Total data to process: ${toProcess.length}`);

  const limited = typeof limit === 'number' ? toProcess.slice(0, limit) : toProcess;

  // Limit the work set when requested from the CLI.
  if (limited !== toProcess) {
    console.log(`Applying limit: ${limit}, processing ${limited.length} item(s).`);
  }

  for (const data of limited) {
    const tmpFilePath = getTmpScreenshotPath(data.nik);
    const publishedFilePath = getPublishedScreenshotPath(data.nik);

    // If the public asset is gone but tmp exists, rebuild the encrypted asset without fetching again.
    if (publishedFilePath && !fs.existsSync(publishedFilePath) && fs.existsSync(tmpFilePath)) {
      console.log(`Reusing tmp screenshot for NIK ${data.nik} to republish encrypted asset.`);
      publishScreenshotFromTmp(data, tmpFilePath);

      const tmpPath = path.join(process.cwd(), 'tmp', `${md5(data.nik)}-${process.pid}.json`);
      writefile(tmpPath, encryptJson(IMAGE_DATABASE, process.env.VITE_JSON_SECRET));
      fs.renameSync(tmpPath, IMAGE_DATABASE_PATH);

      continue;
    }

    // Otherwise fetch a new screenshot from the site.
    console.log(`Fetching new screenshot for NIK ${data.nik}.`);
    await findData(data, page, {
      normalizedTargets,
      openScreenshots,
      fromDate,
      toDate
    });

    // break the loop for development testing
    // break;
  }

  release();
  process.exit(0);
}
