import Bluebird from 'bluebird';
import path from 'node:path';
import { array_shuffle, writefile } from 'sbg-utility';
import { loadCsvData } from '../../../data/index.js';
import { ExcelRowData } from '../../../globals.js';
import { createSkrinDatabase } from '../../database/shared.js';
import { closeOtherTabs } from '../../puppeteer_utils.js';
import type { ProcessDataResult } from '../../runner/skrin/direct-process-data.js';
import { processData } from '../../runner/skrin/direct-process-data.js';
import { PageContext } from '../context/PageContext.js';
import getPuppeteerWithParallel from './getPuppeteerWithParallel.js';

export async function parallelSkrin(opts: {
  loop?: boolean;
  randomize?: boolean;
  max?: number;
  argv: Record<string, any>;
}) {
  const { browser, release } = await getPuppeteerWithParallel();
  const argv = opts.argv;
  const cliSkipValidateDb =
    typeof argv['skip-validate-db'] !== 'undefined' ? Boolean(argv['skip-validate-db']) : undefined;
  const cliSkipMonth =
    typeof argv['skip-current-month-validation'] !== 'undefined'
      ? Boolean(argv['skip-current-month-validation'])
      : undefined;

  const database = createSkrinDatabase();
  const cliSkipYear =
    typeof argv['skip-current-year-validation'] !== 'undefined'
      ? Boolean(argv['skip-current-year-validation'])
      : undefined;

  let dataKunto: ExcelRowData[];
  if (cliSkipValidateDb) {
    dataKunto = await loadCsvData<ExcelRowData>();
  } else {
    dataKunto = await Bluebird.filter(await loadCsvData<ExcelRowData>(), async (data) => {
      const existing = await database.getLogById(String(data.nik));
      return !(existing && existing.data);
    });
  }

  function exitWorker(code = 0): never {
    console.log('Leaving browser running. Exiting worker.');
    try {
      release(false);
    } catch (_err) {
      // ignore release errors
    }
    if (dataKunto.length > 0) {
      console.log(`Data left: ${dataKunto.length} item(s)`);
    }
    process.exit(code);
  }

  if (!Array.isArray(dataKunto) || dataKunto.length === 0) {
    console.warn('No data available to process.');
    exitWorker(0);
  }

  const options: Parameters<typeof processData>[3] = {
    skipValidateDb: cliSkipValidateDb ?? false,
    skipCurrentMonthValidation: cliSkipMonth ?? false,
    skipCurrentYearValidation: cliSkipYear ?? false
  };

  // Track previous page to keep it open for pending AJAX
  let previousPage = null;
  let currentIndex = 0;

  async function processOne(data: ExcelRowData): Promise<ProcessDataResult> {
    // Create new page for each item
    const newPage = await browser.newPage();

    // Set tab title to current index and NIK
    currentIndex++;
    await newPage.evaluate(
      (idx, data) => {
        document.title = `${idx} ${data.nik} done`;
      },
      currentIndex,
      data
    );

    // Protect both the new page AND the previous page (keep last tab open for some minutes)
    await closeOtherTabs(browser, [newPage, previousPage].filter(Boolean));

    // Update previousPage for next iteration
    previousPage = newPage;

    try {
      const result = await processData(PageContext.fromPage(newPage), data, database, options);
      if (result.status !== 'success') {
        try {
          const html = await newPage.content();
          const filePath = path.join('tmp', 'html_errors', `error-${data.nik}-${Date.now()}.html`);
          writefile(filePath, html);
        } catch (_err) {
          // ignore html capture errors
        }
      }
      return result;
    } catch (err) {
      try {
        const html = await newPage.content();
        const filePath = path.join('tmp', 'html_errors', `error-${data.nik}-${Date.now()}.html`);
        writefile(filePath, html);
      } catch (_err) {
        // ignore html capture errors
      }
      return {
        status: 'error' as const,
        reason: 'process_data_exception',
        description: err instanceof Error ? err.message : String(err)
      };
    }
  }

  if (opts.loop) {
    const max = typeof opts.max === 'number' && opts.max > 0 ? opts.max : Infinity;
    let processed = 0;

    for (const data of array_shuffle(dataKunto)) {
      if (processed >= max) break;
      processed++;
      console.log(`Processing item ${processed}${isFinite(max) ? `/${max}` : ''}`);

      const result = await processOne(data);
      if (result.status !== 'success') {
        console.warn('Unexpected result status for item', processed, result);
      } else {
        console.log('Processed:', result);
      }
    }

    exitWorker(0);
  } else {
    // Apply randomization if requested
    const dataToProcess = opts.randomize ? array_shuffle(dataKunto) : dataKunto;
    const data = dataToProcess.shift();

    if (!data) {
      console.warn('No item to process.');
      exitWorker(0);
    }

    const result = await processOne(data);

    if (result.status !== 'success') {
      console.warn('Unexpected result status:', result.status, result);
      console.log('Leaving browser running due to unexpected status. Exiting worker with error.');
      exitWorker(1);
    }

    console.log(result);
    exitWorker(0);
  }
}

export default parallelSkrin;
