import Bluebird from 'bluebird';
import minimist from 'minimist';
import { connect } from '../puppeteer/parallel/utils.js';
import type { Browser } from 'puppeteer';
import { loadCsvData } from '../../data/index.js';
import { ExcelRowData } from '../../globals.js';
import { getNumbersOnly } from '../utils/browser.js';
import { createSkrinDatabase } from '../database/shared.js';
import { processData } from './skrin/direct-process-data.js';
import { closeOtherTabs } from '../puppeteer_utils.js';
import { PageContext } from '../puppeteer/context/PageContext.js';
import { array_shuffle } from 'sbg-utility';

const database = createSkrinDatabase();

const parallelRunsFromEnv = Number(process.env.SKRIN_PARALLEL_RUNS);
const retryAttemptsFromEnv = Number(process.env.SKRIN_RETRY_ATTEMPTS);
const retryDelayMsFromEnv = Number(process.env.SKRIN_RETRY_DELAY_MS);

const cliArgs = minimist(process.argv.slice(2), {
  string: ['concurrent'],
  boolean: ['help', 'skip-validate-db', 'skip-current-month-validation', 'skip-current-year-validation'],
  alias: {
    c: 'concurrent',
    h: 'help',
    v: 'skip-validate-db',
    m: 'skip-current-month-validation',
    y: 'skip-current-year-validation'
  }
});

const parallelRunsFromCli = Number(cliArgs.concurrent);
const hasValidParallelRunsFromCli = Number.isInteger(parallelRunsFromCli) && parallelRunsFromCli > 0;

const parallelRuns = hasValidParallelRunsFromCli
  ? parallelRunsFromCli
  : Number.isFinite(parallelRunsFromEnv) && parallelRunsFromEnv > 0
    ? Math.floor(parallelRunsFromEnv)
    : 2;
const retryAttempts =
  Number.isFinite(retryAttemptsFromEnv) && retryAttemptsFromEnv > 0 ? Math.floor(retryAttemptsFromEnv) : 2;
const retryDelayMs = Number.isFinite(retryDelayMsFromEnv) && retryDelayMsFromEnv > 0 ? retryDelayMsFromEnv : 3000;
const activeBrowsers = new Set<Browser>();
let isShuttingDown = false;

// Infer ProcessData options type from imported function and read CLI overrides
type ProcessDataOptions = Parameters<typeof processData>[3];
// Removed cliValidateDb, now using skip-validate-db
const cliSkipValidateDb =
  typeof cliArgs['skip-validate-db'] !== 'undefined' ? Boolean(cliArgs['skip-validate-db']) : undefined;
const cliSkipMonth =
  typeof cliArgs['skip-current-month-validation'] !== 'undefined'
    ? Boolean(cliArgs['skip-current-month-validation'])
    : undefined;
const cliSkipYear =
  typeof cliArgs['skip-current-year-validation'] !== 'undefined'
    ? Boolean(cliArgs['skip-current-year-validation'])
    : undefined;

// Defaults chosen to match interactive/loop mode behavior: validate DB by default in parallel runs
const processDataOptions: ProcessDataOptions = {
  skipValidateDb: typeof cliSkipValidateDb !== 'undefined' ? cliSkipValidateDb : false,
  skipCurrentMonthValidation: typeof cliSkipMonth !== 'undefined' ? cliSkipMonth : false,
  skipCurrentYearValidation: typeof cliSkipYear !== 'undefined' ? cliSkipYear : false
};

if (cliArgs.help) {
  const helpLines = [
    'Usage: node skrin.parallel [options]',
    '',
    'Options:',
    '  --concurrent, -c <n>   Number of parallel workers (default: 2)',
    '  --skip-validate-db, -v  Skip validation against DB (default: false)',
    '  --skip-current-month-validation, -m  Skip current month validation (default: false)',
    '  --skip-current-year-validation, -y   Skip current year validation (default: false)',
    '  --help, -h             Show this help message'
  ];
  helpLines.forEach((l) => console.log(l));
  process.exit(0);
}

if (cliArgs.concurrent !== undefined && !hasValidParallelRunsFromCli) {
  console.warn(`Invalid --concurrent value: ${String(cliArgs.concurrent)}. Falling back to configured default.`);
}

function sleep(ms: number) {
  return new Promise<void>((resolve) => setTimeout(resolve, ms));
}

async function closeAllBrowsers() {
  const browsers = [...activeBrowsers];
  if (!browsers.length) return;

  await Promise.allSettled(
    browsers.map(async (browser) => {
      await browser
        .close()
        .then(() => activeBrowsers.delete(browser))
        .catch((error) => {
          console.error('Failed to close browser during shutdown:', error);
        });
    })
  );
}

async function closeDatabase() {
  try {
    if (!database.isClosed()) {
      await database.close();
    }
  } catch (error) {
    console.error('Error while closing database:', error);
  }
}

async function shutdownAndExit(code: number) {
  if (isShuttingDown) return;
  isShuttingDown = true;

  try {
    await closeAllBrowsers();
    await closeDatabase();
  } catch (error) {
    console.error('Error while shutting down resources:', error);
  } finally {
    process.exit(code);
  }
}

async function processRowWithRetry(row: ExcelRowData, browser: Browser, workerIndex: number) {
  for (let attempt = 1; attempt <= retryAttempts; attempt++) {
    // Create new page first, then close other tabs while protecting this new page
    const page = await browser.newPage();

    // Keep the current page (being used for processing) + 1 other tab, close the rest
    // This ensures the processing tab won't be closed during retries
    await closeOtherTabs(browser, [page]);

    try {
      await processData(PageContext.fromPage(page), row, database, processDataOptions);

      // Success: keep the page open for a bit to let any pending AJAX complete
      // Don't close it immediately - let the next iteration's closeOtherTabs handle it
      // or let it be closed when browser closes
      return;
    } catch (error) {
      const isLastAttempt = attempt === retryAttempts;
      console.error(
        `Error processing data for NIK: ${row.nik} on worker ${workerIndex} (attempt ${attempt}/${retryAttempts}):`,
        error
      );

      if (isLastAttempt) {
        // On final failure, close the page since we're done with this row
        try {
          await page.close();
        } catch {
          // ignore
        }
        return;
      }

      await sleep(retryDelayMs * attempt);
    }
  }
}

async function main() {
  try {
    let dataKunto: ExcelRowData[];
    if (processDataOptions.skipValidateDb) {
      dataKunto = array_shuffle(await loadCsvData<ExcelRowData>());
    } else {
      dataKunto = await Bluebird.resolve(await loadCsvData<ExcelRowData>())
        .filter(async (data: ExcelRowData) => {
          const existing = await database.getLogById(getNumbersOnly(data.nik));
          return !(existing && existing.data);
        })
        .then(array_shuffle);
    }

    const totalRows = dataKunto.length;
    let processedRows = 0;

    await Bluebird.map(
      Array.from({ length: parallelRuns }),
      async (_, workerIndex) => {
        const browser = await connect();
        activeBrowsers.add(browser);

        try {
          for (let i = workerIndex; i < dataKunto.length; i += parallelRuns) {
            const row = dataKunto[i];
            if (!row) {
              continue;
            }

            const beforeRemaining = Math.max(totalRows - processedRows, 0);
            console.log(
              `[worker ${workerIndex}] Before processing NIK ${row.nik}: ${beforeRemaining} data left (including current).`
            );

            await processRowWithRetry(row, browser, workerIndex);

            processedRows += 1;
            const afterRemaining = Math.max(totalRows - processedRows, 0);
            console.log(`[worker ${workerIndex}] After processing NIK ${row.nik}: ${afterRemaining} data left.`);
          }
        } finally {
          await browser
            .close()
            .then(() => activeBrowsers.delete(browser))
            .catch((error) => {
              console.error(`Failed to close browser for worker ${workerIndex}:`, error);
            });
        }
      },
      { concurrency: parallelRuns }
    );
  } catch (error) {
    console.error('Error during page operations:', error);
  } finally {
    await closeDatabase();
  }
}

process.on('SIGINT', () => {
  console.log('SIGINT received. Closing all browsers...');
  void shutdownAndExit(130);
});

main().catch((error) => {
  console.error('Error launching browser:', error);
  void shutdownAndExit(1);
});
