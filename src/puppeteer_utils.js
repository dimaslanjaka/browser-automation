import fs from 'fs';
import path from 'path';
import { chromium } from 'playwright-extra';
import puppeteer from 'puppeteer-extra';
import StealthPlugin from 'puppeteer-extra-plugin-stealth';
import { array_unique, isEmpty } from 'sbg-utility';
import { fileURLToPath } from 'url';
import { PuppeteerCookies } from './puppeteer/Cookies.js';
import {
  fetchAndSaveFingerprintToCache,
  getLatestCachedFingerprint,
  getRandomCachedFingerprint
} from './puppeteer/fingerprint_utils.js';
import { extractFormValues } from './puppeteer/getFormValuesFromFrame.js';
import goWithRetry from './puppeteer/goWithRetry.js';
import {
  GLOBAL_PROFILES_DIR,
  launchWithProfileFallback,
  reserveClusterUserDataDir,
  reserveNextFallbackProfileDir
} from './puppeteer/profile-manager.js';
import { sleep } from './utils/browser.js';
export { elementExists } from './puppeteer/elementExists.js';
export { elementsContainText } from './puppeteer/elementsContainText.js';
export { elementWithTextExists } from './puppeteer/elementWithTextExists.js';
export { getActivePage } from './puppeteer/getActivePage.js';
export { getFormValuesFromFrame } from './puppeteer/getFormValuesFromFrame.js';
export { getFallbackProfileDir } from './puppeteer/profile-manager.js';
export { triggerInputChange } from './puppeteer/triggerInputChange.js';

/**
 * Types into a Kendo UI combobox and validates the visible input value.
 * Kendo UI comboboxes have a visible .k-input wrapper and a hidden actual input.
 * The hidden input stores internal IDs, so we validate against the visible .k-input.
 *
 * @param {import('./puppeteer/context/PageContext.js').PuppeteerPageType} page - The Puppeteer page instance.
 * @param {string} containerSelector - The CSS selector for the Kendo UI combobox container (e.g., '#field_item_risiko_5_id')
 * @param {string} value - The value to type/select.
 * @param {boolean} [debug=false] - Enable debug logging for each step.
 * @returns {Promise<void>} - A promise that resolves after typing and triggering events.
 */
export async function typeAndTriggerKendo(page, containerSelector, value, debug = false) {
  const log = debug ? (...args) => console.log('[typeAndTriggerKendo]', ...args) : () => {};

  // First check if the container element exists and is visible
  // Some fields may be hidden (display: none) depending on previous selections
  log('Checking if container exists and is visible:', containerSelector);
  const containerVisible = await page.evaluate((sel) => {
    const el = document.querySelector(sel);
    if (!el) return { exists: false, visible: false };
    const style = window.getComputedStyle(el);
    return {
      exists: true,
      visible: style.display !== 'none' && style.visibility !== 'hidden' && el.offsetWidth > 0 && el.offsetHeight > 0
    };
  }, containerSelector);

  if (!containerVisible.exists) {
    log('Container does not exist, skipping:', containerSelector);
    return;
  }

  if (!containerVisible.visible) {
    log('Container is hidden (display: none or similar), skipping:', containerSelector);
    return;
  }

  // Find the visible .k-input inside the container
  const visibleSelector = `${containerSelector} .k-input`;

  log('Waiting for visible selector:', visibleSelector);
  await page.waitForSelector(visibleSelector, { visible: true });
  log('Found visible selector, focusing...');
  await page.focus(visibleSelector);

  // Clear and type into visible input - more thorough clear
  log('Clearing input...');
  await page.evaluate((sel) => {
    const input = document.querySelector(sel);
    if (input) {
      input.value = '';
      input.dispatchEvent(new Event('input', { bubbles: true }));
      input.dispatchEvent(new Event('change', { bubbles: true }));
    }
  }, visibleSelector);
  await page.focus(visibleSelector);
  await page.keyboard.down('Control');
  await page.keyboard.press('a');
  await page.keyboard.up('Control');
  await page.keyboard.press('Delete');

  log('Typing value:', value);
  await page.type(visibleSelector, value, { delay: 100 });

  // wait for dropdown to appear and filter
  log('Waiting for dropdown to filter...');
  await sleep(1000);

  // Use ArrowDown+Enter after filtering - more reliable than click which drops first char
  // First verify the dropdown has filtered to our value
  log('Verifying dropdown filtered...');
  const dropdownFiltered = await page.evaluate(
    (sel, targetValue) => {
      const listItems = document.querySelectorAll(
        '.k-list-container .k-item, .k-animation-container .k-list .k-item, .k-dropdown .k-list .k-item'
      );
      for (const item of listItems) {
        const text = item.textContent?.trim();
        if (text === targetValue || text?.toLowerCase() === targetValue.toLowerCase()) {
          return true;
        }
      }
      return false;
    },
    visibleSelector,
    value
  );

  if (!dropdownFiltered) {
    log('WARNING: Dropdown may not have filtered to expected value, continuing anyway...');
  }

  // Use keyboard navigation - select first (filtered) item
  log('Pressing ArrowDown to select filtered item...');
  await page.keyboard.press('ArrowDown');
  await sleep(100);
  log('Pressing Enter to confirm...');
  await page.keyboard.press('Enter');

  await sleep(400);

  // Validate the value on the visible .k-input (not the hidden input, which stores internal IDs)
  // Retry once if validation fails due to timing
  // Use case-insensitive comparison for Kendo UI dropdown values
  log('Validating value...');
  let currentValue = await page.$eval(visibleSelector, (el) => el.value);
  if (currentValue.toLowerCase() !== value.toLowerCase()) {
    log('Validation failed on first attempt. Expected:', value, 'Got:', currentValue, 'Retrying...');
    await sleep(200);
    currentValue = await page.$eval(visibleSelector, (el) => el.value);
    if (currentValue.toLowerCase() !== value.toLowerCase()) {
      log('Validation failed on retry. Expected:', value, 'Got:', currentValue);
      throw new Error(
        `[typeAndTriggerKendo] Failed to set value for selector "${containerSelector}". Expected: "${value}", but got: "${currentValue}"`
      );
    }
  }
  log('Success! Value set to:', currentValue);
}

/**
 * Peeks into a Kendo UI combobox dropdown and returns all available options
 * without selecting anything. Opens the dropdown via the expand/select arrow
 * button, reads the option text list, then closes the dropdown by pressing Escape.
 *
 * @param {import('./puppeteer/context/PageContext.js').PuppeteerPageType} page - The Puppeteer page instance.
 * @param {string} containerSelector - The CSS selector for the Kendo UI combobox container (e.g., '#field_item_kelurahan_ktp_id_id')
 * @param {boolean} [debug=false] - Enable debug logging for each step.
 * @returns {Promise<string[]>} - An array of option text values currently visible in the dropdown list.
 * @throws Will throw if the container or visible input cannot be found.
 */
export async function peekKendoDropdown(page, containerSelector, debug = false) {
  const log = debug ? (...args) => console.log('[peekKendoDropdown]', ...args) : () => {};

  log('Checking if container exists and is visible:', containerSelector);
  const containerVisible = await page.evaluate((sel) => {
    const el = document.querySelector(sel);
    if (!el) return { exists: false, visible: false };
    const style = window.getComputedStyle(el);
    return {
      exists: true,
      visible: style.display !== 'none' && style.visibility !== 'hidden' && el.offsetWidth > 0 && el.offsetHeight > 0
    };
  }, containerSelector);

  if (!containerVisible.exists) {
    throw new Error(`[peekKendoDropdown] Container not found: ${containerSelector}`);
  }

  if (!containerVisible.visible) {
    throw new Error(`[peekKendoDropdown] Container is hidden: ${containerSelector}`);
  }

  // The visible .k-input inside the container (combobox input field)
  const visibleSelector = `${containerSelector} .k-input`;
  log('Found visible selector:', visibleSelector);

  await page.waitForSelector(visibleSelector, { visible: true });
  await page.focus(visibleSelector);

  // Click the expand arrow button (k-select > k-icon) to open the dropdown list
  const selectArrowSelector = `${containerSelector} .k-select .k-icon`;
  log('Clicking expand arrow:', selectArrowSelector);
  await page.click(selectArrowSelector);

  // Wait for the dropdown list to become visible
  await sleep(500);

  // Read all option texts from the Kendo listbox
  const options = await page.evaluate(() => {
    const listItems = document.querySelectorAll(
      '.k-list-container .k-item, .k-animation-container .k-list .k-item, .k-dropdown .k-list .k-item'
    );
    const texts = [];
    for (const item of listItems) {
      const text = item.textContent?.trim();
      if (text) texts.push(text);
    }
    return texts;
  });

  log('Options found:', options.length);

  // Close the dropdown by pressing Escape so the page state is unchanged
  await page.keyboard.press('Escape');
  await sleep(200);

  return options;
}

/**
 * Get the absolute path of the current script.
 * @constant {string} __filename - The file path of the current module.
 * @constant {string} __dirname - The directory path of the current module.
 */
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

/**
 * The absolute path for the user data directory.
 * @constant {string} userDataDir - The path to store browser profile data.
 */
export const userDataDir = path.join(GLOBAL_PROFILES_DIR, 'profile1');

/**
 * @type {import('puppeteer').Browser | null}
 */
let puppeteer_browser = null;
/**
 * @type {import('playwright').Browser | null}
 */
let playwright_browser = null;
/**
 * @type {import('puppeteer-cluster').Cluster | null}
 */
let puppeteer_cluster = null;

/**
 * Checks whether a Chromium user data directory appears to be in use.
 *
 * @param {string} targetUserDataDir - User data directory path to check.
 * @returns {boolean}
 */

/**
 * Returns the first available fallback profile directory path.
 *
 * @param {number} [startIndex=1] - First profile index to probe.
 * @param {string[]} [excludedDirs=[]] - Directories to skip when selecting fallback profile.
 * @returns {string}
 */
// `getFallbackProfileDir` is re-exported from `src/puppeteer/getFallbackProfileDir.js`

// Functions moved to ./puppeteer/profile-manager.js

/**
 * Launches or reuses a Puppeteer browser instance using `puppeteer-extra` with optional stealth plugin.
 *
 * @async
 * @function getPuppeteer
 * @param {import('./puppeteer_utils-d.d.ts').getPuppeteerOptions} [options] - Configuration options for launching Puppeteer.
 * @returns {Promise<import('./puppeteer_utils-d.d.ts').GetPuppeteerSingleReturn>} Resolves with `page`, `browser`, and `puppeteer`.
 *
 * @example
 * const { page, browser } = await getPuppeteer({ headless: true });
 * await page.goto('https://example.com');
 * // ...
 * await browser.close();
 *
 * @example
 * // Use random cached fingerprint or fetch new one if cache is empty
 * const { page, browser } = await getPuppeteer({
 *   stealth: {
 *     mode: 'fingerprint',
 *     fingerprintStrategy: 'random-or-fetch'
 *   }
 * });
 */
export async function getPuppeteer(options = {}) {
  /** @type {import('./puppeteer_utils-d.d.ts').getPuppeteerOptions} */
  const defaultOptions = {
    headless: false,
    userDataDir: userDataDir,
    executablePath: 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    args: [
      '--start-maximized',
      '--disable-features=HeavyAdIntervention',
      '--disable-features=AdInterestGroupAPI',
      '--disable-popup-blocking',
      '--no-default-browser-check',
      '--no-first-run',
      '--ignore-certificate-errors',
      '--hide-crash-restore-bubble',
      '--autoplay-policy=no-user-gesture-required',
      '--disable-infobars',
      '--disable-blink-features=AutomationControlled'
    ],
    // Remove Puppeteer's automation switch to avoid the "controlled by automated software" infobar
    ignoreDefaultArgs: ['--enable-automation'],
    reuse: true,
    autoSwitchProfileDir: true,
    devtools: false,
    stealth: {
      mode: 'default',
      fingerprintStrategy: 'fetch',
      fingerprintTags: ['Microsoft Windows', 'Chrome']
    }
  };
  const merged = { ...defaultOptions, ...options };
  const { autoSwitchProfileDir, stealth, ...launchOptions } = merged;

  const stealthMode = stealth?.mode ?? 'default';
  const fingerprintStrategy = stealth?.fingerprintStrategy ?? 'fetch';
  const fingerprintTags = stealth?.fingerprintTags ?? ['Microsoft Windows', 'Chrome'];
  const fingerprintScreenSize = stealth?.screenSize ?? undefined;

  /** @type {import('puppeteer')} */
  let puppeteer_module = puppeteer;

  /** @type {string | null} */
  let fingerprint = null;

  // Prepare stealth plugin based on options
  if (stealthMode === 'stealth' || stealthMode === 'default') {
    puppeteer_module.use(StealthPlugin());
  } else if (stealthMode === 'fingerprint') {
    const fingerprintPlugin = await import('puppeteer-with-fingerprints').then((mod) => {
      mod.plugin.setServiceKey('');
      return mod.plugin;
    });

    // Determine fingerprint strategy
    if (fingerprintStrategy === 'random-cached') {
      fingerprint = await getRandomCachedFingerprint(fingerprintTags, fingerprintScreenSize);
      if (!fingerprint) {
        console.warn('No cached fingerprints available, fetching new one');
        const fetched = await fetchAndSaveFingerprintToCache({
          tags: fingerprintTags,
          ...(fingerprintScreenSize || {})
        });
        fingerprint = fetched?.fingerprint ?? null;
      }
    } else if (fingerprintStrategy === 'latest-cached') {
      fingerprint = await getLatestCachedFingerprint(fingerprintTags, fingerprintScreenSize);
      if (!fingerprint) {
        console.warn('No cached fingerprints available, fetching new one');
        const fetched = await fetchAndSaveFingerprintToCache({
          tags: fingerprintTags,
          ...(fingerprintScreenSize || {})
        });
        fingerprint = fetched?.fingerprint ?? null;
      }
    } else if (fingerprintStrategy === 'random-or-fetch') {
      fingerprint = await getRandomCachedFingerprint(fingerprintTags, fingerprintScreenSize);
      if (!fingerprint) {
        console.log('Cache empty, fetching new fingerprint');
        const fetched = await fetchAndSaveFingerprintToCache({
          tags: fingerprintTags,
          ...(fingerprintScreenSize || {})
        });
        fingerprint = fetched?.fingerprint ?? null;
      }
    } else {
      const fetched = await fetchAndSaveFingerprintToCache({ tags: fingerprintTags, ...(fingerprintScreenSize || {}) });
      fingerprint = fetched?.fingerprint ?? null;
    }

    if (isEmpty(fingerprint)) {
      throw new Error('Failed to obtain a valid fingerprint using strategy: ' + fingerprintStrategy);
    }

    // When fingerprint was fetched via `fetchAndSaveFingerprintToCache` it is already cached.

    fingerprintPlugin.useFingerprint(fingerprint);
    puppeteer_module = fingerprintPlugin;
  }

  let actualProfileDir = merged.userDataDir;
  if (!puppeteer_browser || !puppeteer_browser.connected || !merged.reuse) {
    // If a remote browser WebSocket endpoint is provided, connect instead of launching.
    if (launchOptions.browserWSEndpoint) {
      try {
        puppeteer_browser = await puppeteer.connect({ browserWSEndpoint: launchOptions.browserWSEndpoint });
        const page = await puppeteer_browser.newPage();
        return { page, browser: puppeteer_browser, puppeteer };
      } catch (err) {
        console.warn('Failed to connect to provided browserWSEndpoint, falling back to launch:', err?.message || err);
        // fall through to launch path
      }
    }
    if (launchOptions.executablePath && !fs.existsSync(launchOptions.executablePath)) {
      launchOptions.executablePath = undefined; // Use Puppeteer's default Chromium
    }

    let usedProfileDir = merged.userDataDir;
    puppeteer_browser = await launchWithProfileFallback({
      launchFn: async (currentLaunchOptions) => {
        usedProfileDir = currentLaunchOptions.userDataDir;
        if (stealthMode === 'fingerprint') {
          const clonedArgs = [...currentLaunchOptions.args];
          // remove --user-data-dir from args to avoid conflicts with fingerprint profile management
          // remove --start-maximized from args for fingerprint mode
          const filteredArgs = clonedArgs.filter(
            (arg) => !arg.startsWith('--user-data-dir=') && arg !== '--start-maximized'
          );
          const args = [
            ...filteredArgs,
            '--disable-features=HeavyAdIntervention', // Disable Chrome's blocking of intrusive ads
            '--disable-features=AdInterestGroupAPI', // Prevents blocking based on ad interest group
            '--disable-popup-blocking', // Disable pop-up blocking
            '--no-default-browser-check',
            '--no-first-run',
            '--ignore-certificate-errors',
            '--hide-crash-restore-bubble',
            '--autoplay-policy=no-user-gesture-required',
            // Use a subdirectory for fingerprint profile to avoid conflicts
            '--user-data-dir=' + path.join(currentLaunchOptions.userDataDir, 'browser-with-fingerprints')
          ];

          const fingerprintObj = JSON.parse(fingerprint);
          if (fingerprintObj.ua) args.push('--user-agent=' + fingerprintObj.ua);
          if (fingerprintObj.lang) args.push('--lang=' + fingerprintObj.lang);
          return await puppeteer_module.launch({
            args: array_unique(args),
            headless: currentLaunchOptions.headless,
            devtools: currentLaunchOptions.devtools
          });
        }

        return await puppeteer.launch(currentLaunchOptions);
      },
      launchOptions,
      autoSwitchProfileDir,
      launcherName: 'Puppeteer'
    });
    actualProfileDir = usedProfileDir;
  }

  const page = await puppeteer_browser.newPage();
  const cookie = new PuppeteerCookies(actualProfileDir);
  // goto can be called as (url, options) or (page, url, options)
  const goto = (pageOrUrl, url, options) => {
    if (typeof pageOrUrl === 'string') {
      // (url, options)
      return goWithRetry(page, pageOrUrl, { ...url, cookie });
    } else {
      // (page, url, options)
      return goWithRetry(pageOrUrl, url, { ...options, cookie });
    }
  };
  return {
    page,
    browser: puppeteer_browser,
    puppeteer: puppeteer_module,
    profileDir: actualProfileDir,
    cookie,
    goto,
    navigate: goto
  };
}

/**
 * Launches or reuses a Puppeteer Cluster instance using `puppeteer-extra`.
 *
 * @async
 * @function getPuppeteerCluster
 * @param {import('./puppeteer_utils-d.d.ts').GetPuppeteerClusterOptions} [options] - Direct puppeteer-cluster launch options.
 * @returns {Promise<import('./puppeteer_utils-d.d.ts').GetPuppeteerClusterReturn>} Resolves with `cluster` and `puppeteer`.
 */
export async function getPuppeteerCluster(options = {}) {
  const defaultPuppeteerOptions = {
    headless: false,
    userDataDir: userDataDir,
    // executablePath: 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    args: [
      '--disable-features=HeavyAdIntervention',
      '--disable-features=AdInterestGroupAPI',
      '--disable-popup-blocking',
      '--no-default-browser-check',
      '--no-first-run',
      '--ignore-certificate-errors',
      '--hide-crash-restore-bubble',
      '--autoplay-policy=no-user-gesture-required',
      '--disable-infobars',
      '--disable-blink-features=AutomationControlled'
    ],
    // Remove Puppeteer's automation switch to avoid the "controlled by automated software" infobar
    ignoreDefaultArgs: ['--enable-automation'],
    devtools: false
  };

  const {
    reuse = true,
    autoSwitchProfileDir = true,
    puppeteerOptions: customPuppeteerOptions = {},
    ...clusterLaunchOptions
  } = options;
  let puppeteerOptions = { ...defaultPuppeteerOptions, ...customPuppeteerOptions };

  puppeteer.use(StealthPlugin());

  if (puppeteerOptions.executablePath && !fs.existsSync(puppeteerOptions.executablePath)) {
    puppeteerOptions.executablePath = undefined;
  }

  try {
    const { Cluster } = await import('puppeteer-cluster');
    const normalizedClusterLaunchOptions = { ...clusterLaunchOptions };
    const usesBrowserConcurrency = normalizedClusterLaunchOptions.concurrency === Cluster.CONCURRENCY_BROWSER;
    const reservedUserDataDirs = new Set();

    const createProfileDir = (index) => path.join(GLOBAL_PROFILES_DIR, `profile${index + 1}`);

    const resolvedInitialUserDataDir = puppeteerOptions.userDataDir ? path.resolve(puppeteerOptions.userDataDir) : '';
    puppeteerOptions.userDataDir = reserveClusterUserDataDir({
      preferredUserDataDir: resolvedInitialUserDataDir || userDataDir,
      reservedUserDataDirs,
      autoSwitchProfileDir,
      fallbackProfileStartIndex: 1
    });
    if (puppeteerOptions.userDataDir) {
      fs.mkdirSync(puppeteerOptions.userDataDir, { recursive: true });
    }

    if (Array.isArray(normalizedClusterLaunchOptions.perBrowserOptions)) {
      let targetConcurrency = Number(normalizedClusterLaunchOptions.maxConcurrency);
      if (!Number.isInteger(targetConcurrency) || targetConcurrency < 1) {
        targetConcurrency = normalizedClusterLaunchOptions.perBrowserOptions.length || 1;
        normalizedClusterLaunchOptions.maxConcurrency = targetConcurrency;
      }

      const normalizedPerBrowserOptions = normalizedClusterLaunchOptions.perBrowserOptions
        .slice(0, targetConcurrency)
        .map((browserOption, index) => {
          const mergedBrowserOption = {
            ...puppeteerOptions,
            ...(browserOption || {})
          };

          const defaultForIndex = createProfileDir(index);
          const assignedUserDataDir = reserveClusterUserDataDir({
            preferredUserDataDir: mergedBrowserOption.userDataDir || defaultForIndex,
            reservedUserDataDirs,
            autoSwitchProfileDir,
            fallbackProfileStartIndex: index + 1
          });

          if (assignedUserDataDir) {
            fs.mkdirSync(assignedUserDataDir, { recursive: true });
          }

          return {
            ...mergedBrowserOption,
            userDataDir: assignedUserDataDir
          };
        });

      while (normalizedPerBrowserOptions.length < targetConcurrency) {
        const nextIndex = normalizedPerBrowserOptions.length;
        const defaultForIndex = createProfileDir(nextIndex);
        const assignedUserDataDir = reserveClusterUserDataDir({
          preferredUserDataDir: defaultForIndex,
          reservedUserDataDirs,
          autoSwitchProfileDir,
          fallbackProfileStartIndex: nextIndex + 1
        });
        if (assignedUserDataDir) {
          fs.mkdirSync(assignedUserDataDir, { recursive: true });
        }
        normalizedPerBrowserOptions.push({
          ...(normalizedPerBrowserOptions.at(-1) || {}),
          userDataDir: assignedUserDataDir
        });
      }

      normalizedClusterLaunchOptions.perBrowserOptions = normalizedPerBrowserOptions;
    } else {
      const targetConcurrency = Number(normalizedClusterLaunchOptions.maxConcurrency);
      const isMultiBrowser = Number.isInteger(targetConcurrency) && targetConcurrency > 1;

      if (isMultiBrowser && usesBrowserConcurrency) {
        normalizedClusterLaunchOptions.perBrowserOptions = Array.from({ length: targetConcurrency }, (_, index) => {
          const defaultForIndex = createProfileDir(index);
          const assignedUserDataDir = reserveClusterUserDataDir({
            preferredUserDataDir: defaultForIndex,
            reservedUserDataDirs,
            autoSwitchProfileDir,
            fallbackProfileStartIndex: index + 1
          });
          if (assignedUserDataDir) {
            fs.mkdirSync(assignedUserDataDir, { recursive: true });
          }

          return {
            ...puppeteerOptions,
            userDataDir: assignedUserDataDir
          };
        });

        const { userDataDir: _ignoredUserDataDir, ...sharedPuppeteerOptions } = puppeteerOptions;
        puppeteerOptions = sharedPuppeteerOptions;
      }
    }

    if (!puppeteer_cluster || !reuse) {
      try {
        puppeteer_cluster = await Cluster.launch({
          ...normalizedClusterLaunchOptions,
          puppeteer,
          puppeteerOptions
        });
      } catch (error) {
        const errorMessage = String(error?.message || error || '').toLowerCase();
        const isProfileInUseError =
          errorMessage.includes('already running for') ||
          errorMessage.includes('userdatadir') ||
          errorMessage.includes('user data dir');

        if (autoSwitchProfileDir && isProfileInUseError) {
          const retryUsedDirs = new Set();

          if (puppeteerOptions.userDataDir) {
            retryUsedDirs.add(path.resolve(puppeteerOptions.userDataDir));
          }

          if (Array.isArray(normalizedClusterLaunchOptions.perBrowserOptions)) {
            for (const browserOption of normalizedClusterLaunchOptions.perBrowserOptions) {
              if (browserOption?.userDataDir) {
                retryUsedDirs.add(path.resolve(browserOption.userDataDir));
              }
            }
          }

          if (Array.isArray(normalizedClusterLaunchOptions.perBrowserOptions)) {
            normalizedClusterLaunchOptions.perBrowserOptions = normalizedClusterLaunchOptions.perBrowserOptions.map(
              (browserOption, index) => ({
                ...(browserOption || {}),
                userDataDir: reserveNextFallbackProfileDir(retryUsedDirs, index + 1)
              })
            );
          } else {
            puppeteerOptions.userDataDir = reserveNextFallbackProfileDir(retryUsedDirs, 1);
          }

          console.warn('Cluster launch failed because userDataDir is busy, retrying with next profileN directory.');

          puppeteer_cluster = await Cluster.launch({
            ...normalizedClusterLaunchOptions,
            puppeteer,
            puppeteerOptions
          });
        } else {
          throw error;
        }
      }
      // Event handler to be called in case of problems
      puppeteer_cluster.on('taskerror', (err, data) => {
        console.log(`Error on cluster task: ${err.message}`, { cluster_data: data });
      });
    }

    return { cluster: puppeteer_cluster, puppeteer };
  } catch (err) {
    throw new Error(`puppeteer-cluster is required when using getPuppeteerCluster: ${err.message}`);
  }
}

/**
 * Launches a new browser instance using Playwright or reuses an existing one.
 *
 * @async
 * @function getPlaywright
 * @param {import('./puppeteer_utils-d.d.ts').getPlaywrightOptions} [options] - Optional configuration for launching Playwright
 * @returns {Promise<{
 *   page: import('playwright').Page,
 *   browser: import('playwright').Browser,
 *   context: import('playwright').BrowserContext,
 *   playwright: typeof import('playwright').chromium
 * }>}
 * Resolves with an object containing:
 * - `page`: A new Playwright `Page` instance.
 * - `browser`: The launched or reused Playwright `Browser` instance.
 * - `context`: The Playwright `BrowserContext` instance.
 * - `playwright`: The Playwright `chromium` module reference.
 */
export async function getPlaywright(options = {}) {
  const defaultOptions = {
    headless: false,
    userDataDir: userDataDir,
    executablePath: 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    args: [
      '--disable-features=HeavyAdIntervention',
      '--disable-features=AdInterestGroupAPI',
      '--disable-popup-blocking',
      '--no-default-browser-check',
      '--no-first-run',
      '--ignore-certificate-errors',
      '--hide-crash-restore-bubble',
      '--autoplay-policy=no-user-gesture-required',
      '--disable-infobars',
      '--disable-blink-features=AutomationControlled'
    ],
    reuse: true,
    autoSwitchProfileDir: true
  };
  const merged = { ...defaultOptions, ...options };
  const { autoSwitchProfileDir, ...launchOptions } = merged;

  // Always use stealth plugin
  chromium.use(StealthPlugin());

  if (!playwright_browser || !playwright_browser.isConnected() || !merged.reuse) {
    if (launchOptions.executablePath && !fs.existsSync(launchOptions.executablePath)) {
      launchOptions.executablePath = undefined; // Use Playwright's default Chromium
    }

    playwright_browser = await launchWithProfileFallback({
      launchFn: async (currentLaunchOptions) => await chromium.launch(currentLaunchOptions),
      launchOptions,
      autoSwitchProfileDir,
      launcherName: 'Playwright'
    });
  }

  const page = await playwright_browser.newPage();
  const context = await page.context();
  return { page, browser: playwright_browser, context, playwright: chromium };
}

/**
 * Closes the Puppeteer browser instance.
 * @async
 * @function closePuppeteer
 */
export async function closePuppeteer() {
  if (puppeteer_cluster) {
    try {
      await puppeteer_cluster.close();
    } catch (e) {
      console.warn('Error closing puppeteer-cluster:', e.message || e);
    }
    puppeteer_cluster = null;
  }

  if (puppeteer_browser) {
    await puppeteer_browser.close();
    puppeteer_browser = null;
  }
}

/**
 * Clears an input field, types a value into it, and triggers input and change events.
 * Validates the value was set correctly with retry logic for slow-loading fields.
 *
 * @param {import('./puppeteer/context/PageContext.js').PuppeteerPageType} page - The Puppeteer page or PageContext instance.
 * @param {string} selector - The CSS selector for the input field (e.g., 'input[name="nama_peserta"]' or '#field_item_provinsi_ktp_id input[type="text"]').
 * @param {string} value - The value to type into the input field.
 * @param {Object} [options] - Additional options.
 * @param {boolean} [options.skip=false] - If true, skip typing when element doesn't exist or isn't visible (logs warning instead of throwing).
 * @returns {Promise<void>} - A promise that resolves after typing and triggering events.
 * @throws {Error} When the value cannot be set after all retry attempts (unless options.skip is true).
 *
 * @example
 * // Basic usage
 * await typeAndTrigger(page, '#nik', '1234567890123456');
 *
 * @example
 * // Skip if field not available
 * await typeAndTrigger(page, '#optional_field', 'value', { skip: true });
 */
/**
 * Clears an input field by focusing, setting its value to empty, dispatching input and change events,
 * and selecting and deleting its contents via keyboard.
 *
 * @param {import('puppeteer').Page} page - The Puppeteer page instance.
 * @param {string} selector - The CSS selector for the input field.
 * @returns {Promise<void>} - A promise that resolves after clearing the input field.
 *
 * @example
 * await clearInput(page, '#my-input');
 */
export async function clearInput(page, selector) {
  await page.focus(selector);
  await page.evaluate((s) => {
    const input = document.querySelector(s);
    if (input) {
      input.value = '';
      input.dispatchEvent(new Event('input', { bubbles: true }));
      input.dispatchEvent(new Event('change', { bubbles: true }));
    }
  }, selector);
  await page.focus(selector);
  await page.keyboard.down('Control');
  await page.keyboard.press('a');
  await page.keyboard.up('Control');
  await page.keyboard.press('Delete');
}

export async function typeAndTrigger(page, selector, value, options = { skip: false }) {
  if (options.skip) {
    const exists = await isElementExist(page, selector);
    if (!exists) {
      console.warn(`Selector ${selector} does not exist on the page. Skipping...`);
      return;
    }
    const visible = await isElementVisible(page, selector);
    if (!visible) {
      console.warn(`Selector ${selector} exists but is not visible. Skipping...`);
      return;
    }
  }

  // Clear the input field initially
  await clearInput(page, selector);

  // Type the new value
  await page.type(selector, value, { delay: 100 });

  // Trigger input and change events
  await page.evaluate((sel) => {
    const input = document.querySelector(sel);
    if (input) {
      input.dispatchEvent(new Event('input', { bubbles: true }));
      input.dispatchEvent(new Event('change', { bubbles: true }));
    }
  }, selector);
  await page.keyboard.press('Tab');
  await sleep(300);

  // Validate that the value was set correctly (case-insensitively) - with retry for slow fields
  let currentValue = await page.$eval(selector, (el) => el.value);
  if (currentValue.toLowerCase() !== value.toLowerCase()) {
    console.warn(
      `[typeAndTrigger] Value mismatch for selector "${selector}". Expected: "${value}", but got: "${currentValue}". Retrying...`
    );
    await sleep(500); // Increased delay for slow fields
    await page.waitForSelector(selector, { visible: true });

    // Clear before retry to prevent text accumulation
    await clearInput(page, selector);
    await page.type(selector, value, { delay: 100 });

    // Trigger events again
    await page.evaluate((sel) => {
      const input = document.querySelector(sel);
      if (input) {
        input.dispatchEvent(new Event('input', { bubbles: true }));
        input.dispatchEvent(new Event('change', { bubbles: true }));
      }
    }, selector);
    await sleep(500); // Increased delay for slow fields

    currentValue = await page.$eval(selector, (el) => el.value);
    if (currentValue.toLowerCase() !== value.toLowerCase()) {
      // Final attempt
      await clearInput(page, selector);
      await page.type(selector, value, { delay: 100 });
      await page.evaluate((sel) => {
        const input = document.querySelector(sel);
        if (input) {
          input.dispatchEvent(new Event('input', { bubbles: true }));
          input.dispatchEvent(new Event('change', { bubbles: true }));
        }
      }, selector);
      await sleep(500);
      currentValue = await page.$eval(selector, (el) => el.value);
      if (currentValue.toLowerCase() !== value.toLowerCase()) {
        throw new Error(
          `[typeAndTrigger] Failed to set value for selector "${selector}". Expected: "${value}", but got: "${currentValue}"`
        );
      }
    }
  }
}

/**
 * Check if the element exists and optionally if it is visible
 * @param {import('puppeteer').Page} page - The Puppeteer page instance.
 * @param {string} selector
 * @param {Object} [options] - Options object
 * @param {boolean} [options.visible=true] - Whether to check if the element is visible
 * @returns {Promise<boolean>} - Returns true if the element exists (and is visible if visible=true), otherwise false.
 */
export async function isElementExist(page, selector, options = {}) {
  const { visible = true } = options;
  const element = await page.$(selector);
  if (!element) return false;
  if (!visible) return true;
  // Check visibility using the same logic as isElementVisible
  return await page.evaluate((sel) => {
    const elem = document.querySelector(sel);
    if (!elem) return false;
    const style = window.getComputedStyle(elem);
    return (
      style.display !== 'none' &&
      style.visibility !== 'hidden' &&
      elem.offsetWidth > 0 &&
      elem.offsetHeight > 0 &&
      style.opacity !== '0'
    );
  }, selector);
}

/**
 * @param {import('puppeteer').Page} page - The Puppeteer page instance.
 * @param {string} selector
 * @returns {Promise<boolean>}
 */
export async function isElementVisible(page, selector) {
  return await page.evaluate((sel) => {
    const elem = document.querySelector(sel);
    if (!elem) return false;

    const style = window.getComputedStyle(elem);
    return (
      style.display !== 'none' &&
      style.visibility !== 'hidden' &&
      elem.offsetWidth > 0 &&
      elem.offsetHeight > 0 &&
      style.opacity !== '0'
    );
  }, selector);
}

/**
 * Helper function to set value in an iframe element
 * @param {import('puppeteer').Page} page - Puppeteer page object
 * @param {string} iframeSelector - CSS selector for the iframe
 * @param {string} elementSelector - CSS selector for the target element (use #id for IDs)
 * @param {string} value - Value to set
 * @param {Object} options - Options object
 * @param {boolean} options.triggerEvents - Whether to trigger change/input events
 * @param {boolean} options.handleDisabled - Whether to temporarily enable disabled elements
 */
export async function setIframeElementValue(page, iframeSelector, elementSelector, value, options = {}) {
  const { triggerEvents = true, handleDisabled = true } = options;

  await page.evaluate(
    ({ iframeSelector, elementSelector, value, triggerEvents, handleDisabled }) => {
      const iframe = document.querySelector(iframeSelector);
      if (!iframe || !iframe.contentDocument) {
        throw new Error(`Iframe not found or not accessible: ${iframeSelector}`);
      }

      const element = iframe.contentDocument.querySelector(elementSelector);

      if (!element) {
        throw new Error(`Element not found: ${elementSelector}`);
      }

      let wasDisabled = false;
      if (handleDisabled && element.disabled) {
        wasDisabled = true;
        element.disabled = false;
      }

      // Set the value
      element.value = value;

      // Trigger events if requested
      if (triggerEvents) {
        const changeEvent = new iframe.contentWindow.Event('change', { bubbles: true });
        element.dispatchEvent(changeEvent);

        const inputEvent = new iframe.contentWindow.Event('input', { bubbles: true });
        element.dispatchEvent(inputEvent);
      }

      // Restore disabled state if it was originally disabled
      if (wasDisabled) {
        element.disabled = true;
      }

      return true;
    },
    { iframeSelector, elementSelector, value, triggerEvents, handleDisabled }
  );
}

/**
 * Clears an input field inside an iframe, types a value into it, and triggers input and change events.
 * This is the iframe-compatible version of typeAndTrigger.
 *
 * @param {import('puppeteer').Page} page - The Puppeteer page instance.
 * @param {string} iframeSelector - CSS selector for the iframe.
 * @param {string} elementSelector - CSS selector for the input field inside the iframe (use #id for IDs, .class for classes, etc.).
 * @param {string} value - The value to type into the input field.
 * @param {Object} options - Options object
 * @param {number} options.delay - Typing delay in milliseconds
 * @param {boolean} options.clearFirst - Whether to clear the field before typing
 * @returns {Promise<void>} - A promise that resolves after typing and triggering events.
 */
export async function typeAndTriggerIframe(page, iframeSelector, elementSelector, value, options = {}) {
  const { delay = 100, clearFirst = true } = options;

  await page.evaluate(
    ({ iframeSelector, elementSelector, value, delay, clearFirst }) => {
      const iframe = document.querySelector(iframeSelector);
      if (!iframe || !iframe.contentDocument) {
        throw new Error(`Iframe not found or not accessible: ${iframeSelector}`);
      }

      const element = iframe.contentDocument.querySelector(elementSelector);

      if (!element) {
        throw new Error(`Element not found: ${elementSelector}`);
      }

      // Focus the element
      element.focus();

      // Clear the field if requested
      if (clearFirst) {
        element.value = '';
        element.dispatchEvent(new iframe.contentWindow.Event('input', { bubbles: true }));
      }

      // Type the value character by character with delay
      let currentValue = element.value;
      const typeChar = (char, index) => {
        return new Promise((resolve) => {
          setTimeout(() => {
            currentValue += char;
            element.value = currentValue;

            // Trigger input event for each character
            element.dispatchEvent(new iframe.contentWindow.Event('input', { bubbles: true }));
            resolve();
          }, index * delay);
        });
      };

      // Type all characters
      const typePromises = Array.from(value).map((char, index) => typeChar(char, index));

      return Promise.all(typePromises).then(() => {
        // More robust event triggering after typing is complete
        const events = ['input', 'change', 'blur', 'keyup'];
        events.forEach((eventType) => {
          const event = new iframe.contentWindow.Event(eventType, {
            bubbles: true,
            cancelable: true
          });
          element.dispatchEvent(event);
        });

        // Also trigger jQuery events if jQuery is available in the iframe
        if (typeof iframe.contentWindow.$ !== 'undefined' && iframe.contentWindow.$(element).length) {
          iframe.contentWindow.$(element).trigger('change').trigger('blur');
        }

        // For datepicker or special inputs, also trigger specific events
        if (
          element.id.includes('tgl') ||
          element.classList.contains('datepicker') ||
          element.getAttribute('data-role') === 'datepicker'
        ) {
          const specificEvents = ['datechange', 'dp.change', 'changeDate'];
          specificEvents.forEach((eventType) => {
            try {
              const event = new iframe.contentWindow.Event(eventType, {
                bubbles: true,
                cancelable: true
              });
              element.dispatchEvent(event);
            } catch (_e) {
              // Ignore if event type doesn't exist
            }
          });
        }

        // Simulate tab key press by blurring the element
        element.blur();

        return true;
      });
    },
    { iframeSelector, elementSelector, value, delay, clearFirst }
  );

  // Add a small delay after typing completion
  await sleep(1000);
}

/**
 * Types a value into an input field inside an iframe using Puppeteer's Frame API.
 *
 * @param {import('puppeteer').Page} page - The Puppeteer page instance.
 * @param {string} iframeSelector - CSS selector for the iframe.
 * @param {string} elementSelector - CSS selector for the input field inside the iframe.
 * @param {string} value - The value to type into the input field.
 * @param {Object} [options] - Options object.
 * @param {number} [options.delay=100] - Typing delay in milliseconds.
 * @param {boolean} [options.clearFirst=false] - Whether to clear the field before typing.
 * @returns {Promise<void>} - A promise that resolves after typing is complete.
 */
export async function typeToIframe(page, iframeSelector, elementSelector, value, options = {}) {
  const { delay = 100, clearFirst = false } = options;
  const iframeElement = await page.$(iframeSelector);
  const iframe = await iframeElement.contentFrame();
  await iframe.focus(elementSelector);
  if (clearFirst) {
    // Clear the input field inside the iframe
    await iframe.evaluate((selector) => {
      const el = document.querySelector(selector);
      if (el) {
        el.value = '';
        el.dispatchEvent(new Event('input', { bubbles: true }));
      }
    }, elementSelector);
    await iframe.type(elementSelector, '', { delay });
  }
  await iframe.type(elementSelector, value, { delay });
  await iframe.evaluate((selector) => {
    const el = document.querySelector(selector);
    if (el) {
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
    }
  }, elementSelector);
  await page.keyboard.press('Tab'); // Simulate tab key press to blur
  await sleep(300); // Wait for any potential UI updates after typing
}

/**
 * Check if an element exists and is visible inside an iframe
 * @param {import('puppeteer').Page} page - The Puppeteer page instance.
 * @param {string} iframeSelector - CSS selector for the iframe
 * @param {string} elementSelector - CSS selector for the target element inside the iframe (use #id for IDs)
 * @param {Object} options - Options object
 * @param {boolean} options.checkVisibility - Whether to check if element is visible (default: true)
 * @returns {Promise<boolean>} - Returns true if the element exists and is visible inside the iframe
 */
export async function isIframeElementVisible(page, iframeSelector, elementSelector, options = {}) {
  const { checkVisibility = true } = options;

  try {
    return await page.evaluate(
      ({ iframeSelector, elementSelector, checkVisibility }) => {
        const iframe = document.querySelector(iframeSelector);
        if (!iframe || !iframe.contentDocument) {
          return false;
        }

        const element = iframe.contentDocument.querySelector(elementSelector);

        if (!element) {
          return false;
        }

        // If we don't need to check visibility, just return true since element exists
        if (!checkVisibility) {
          return true;
        }

        // Check if element is visible using the iframe's window for getComputedStyle
        const style = iframe.contentWindow.getComputedStyle(element);
        const isVisible =
          style.display !== 'none' &&
          style.visibility !== 'hidden' &&
          element.offsetWidth > 0 &&
          element.offsetHeight > 0 &&
          style.opacity !== '0';

        return isVisible;
      },
      { iframeSelector, elementSelector, checkVisibility }
    );
  } catch (_error) {
    // If there's an error (e.g., iframe not accessible), return false
    return false;
  }
}

/**
 * Check if a visible element inside an iframe (matched by selector) contains specific text
 * @param {import('puppeteer').Page} page - Puppeteer page instance
 * @param {string} iframeSelector - CSS selector for the iframe
 * @param {string} parentSelector - Selector for the parent container to scope the search (e.g., modal wrapper)
 * @param {string} textToMatch - Substring to match inside the parent element
 * @returns {Promise<boolean>}
 */
export async function isIframeTextVisible(page, iframeSelector, parentSelector, textToMatch) {
  const iframeHandle = await page.$(iframeSelector);
  if (!iframeHandle) return false;

  const frame = await iframeHandle.contentFrame();
  if (!frame) return false;

  // Get all matching parent elements inside iframe
  const parents = await frame.$$(parentSelector);
  for (const parent of parents) {
    const text = await frame.evaluate((el) => el.innerText, parent);

    if (!text.trim().toLowerCase().includes(textToMatch.toLowerCase())) continue;

    // Check visibility more accurately
    const visible = await frame.evaluate((el) => {
      const style = window.getComputedStyle(el);
      return (
        style.display !== 'none' &&
        style.visibility !== 'hidden' &&
        parseFloat(style.opacity) > 0 &&
        el.offsetParent !== null
      );
    }, parent);

    if (visible) return true;
  }

  return false;
}

/**
 * Find a visible element inside an iframe whose text content contains a given substring.
 *
 * @param {import('puppeteer').Page} page - Puppeteer Page instance
 * @param {string} iframeSelector - CSS selector for the iframe
 * @param {string} parentSelector - Selector for the container to search within
 * @param {string} textToMatch - Substring to match (case-insensitive)
 * @returns {Promise<import('puppeteer').ElementHandle | null>} - The matched element handle, or null if not found
 */
export async function findIframeElementByText(page, iframeSelector, parentSelector, textToMatch) {
  const iframeHandle = await page.$(iframeSelector);
  if (!iframeHandle) return null;

  const frame = await iframeHandle.contentFrame();
  if (!frame) return null;

  const parents = await frame.$$(parentSelector);
  for (const parent of parents) {
    const text = await frame.evaluate((el) => el.innerText, parent);
    if (!text?.toLowerCase().includes(textToMatch.toLowerCase())) continue;

    const visible = await frame.evaluate((el) => {
      const style = window.getComputedStyle(el);
      return (
        style.display !== 'none' &&
        style.visibility !== 'hidden' &&
        parseFloat(style.opacity) > 0 &&
        el.offsetParent !== null
      );
    }, parent);

    if (visible) return parent; // ✅ return element handle
  }

  return null;
}

/**
 * Click an element inside an iframe
 * @param {import('puppeteer').Page} page - The Puppeteer page instance.
 * @param {string} iframeSelector - CSS selector for the iframe
 * @param {string} elementSelector - CSS selector for the target element inside the iframe
 * @param {Object} options - Options object
 * @param {boolean} options.checkVisibility - Whether to check if element is visible before clicking (default: true)
 * @returns {Promise<boolean>} - Returns true if click was successful, false otherwise
 */
export async function clickIframeElement(page, iframeSelector, elementSelector, options = {}) {
  const { checkVisibility = true } = options;

  try {
    return await page.evaluate(
      ({ iframeSelector, elementSelector, checkVisibility }) => {
        const iframe = document.querySelector(iframeSelector);
        if (!iframe || !iframe.contentDocument) {
          throw new Error(`Iframe not found or not accessible: ${iframeSelector}`);
        }

        const element = iframe.contentDocument.querySelector(elementSelector);

        if (!element) {
          throw new Error(`Element not found: ${elementSelector}`);
        }

        // Check visibility if requested
        if (checkVisibility) {
          const style = iframe.contentWindow.getComputedStyle(element);
          const isVisible =
            style.display !== 'none' &&
            style.visibility !== 'hidden' &&
            element.offsetWidth > 0 &&
            element.offsetHeight > 0 &&
            style.opacity !== '0';

          if (!isVisible) {
            throw new Error(`Element is not visible: ${elementSelector}`);
          }
        }

        // Click the element
        element.click();
        return true;
      },
      { iframeSelector, elementSelector, checkVisibility }
    );
  } catch (error) {
    console.error(`Failed to click iframe element: ${error.message}`);
    return false;
  }
}

/**
 * Extracts attribute values and common properties from input and textarea elements.
 *
 * NOTE: This function is executed inside the browser context (for example via `$$eval`).
 * It returns plain JSON-serializable objects and must not rely on external variables or
 * runtime helpers.
 *
 * @param {HTMLInputElement[]|HTMLTextAreaElement[]} elements - Array of input or textarea elements from the DOM.
 * @returns {Array<{[attrName: string]: string, name: string, value: string, id: string, disabled: string, isVisible: string, label: string}>} Array of plain objects. Each object contains:
 *  - all original element attributes as string keys (e.g. `type`, `maxlength`, ...)
 *  - `name` {string} - element name or empty string
 *  - `value` {string} - current element value
 *  - `id` {string} - element id or empty string
 *  - `disabled` {string} - `'true'` or `'false'`
 *  - `isVisible` {string} - `'true'` or `'false'` based on layout visibility checks
 *  - `label` {string} - nearest `.form-item-label` text found by walking up to 6 parent levels
 *
 * Example return item:
 * ```js
 * { type: 'text', name: 'first_name', value: 'Alice', id: 'f1', disabled: 'false', isVisible: 'true', label: 'First name' }
 * ```
 */
// `extractFormValues` is implemented and exported from `src/puppeteer/getFormValuesFromFrame.js`

/**
 * Get values of all input and textarea elements within a container.
 * Works with both Page and Frame contexts.
 *
 * @param {import('puppeteer').Page|import('puppeteer').Frame} context - The Puppeteer page or frame instance.
 * @param {string} containerSelector - The CSS selector for the container.
 * @returns {Promise<ReturnType<typeof extractFormValues>>} - Returns an array of objects containing name, value, id, disabled, and all attributes of each input/textarea.
 */
export async function getFormValues(context, containerSelector) {
  return await context.$$eval(`${containerSelector} input, ${containerSelector} textarea`, extractFormValues);
}

// re-exported above from src/puppeteer/*

/**
 * Validates that a value was properly set in an iframe element and optionally retries with enhanced event triggering
 * @param {Object} page - Puppeteer page object
 * @param {string} iframeSelector - CSS selector for the iframe
 * @param {string} elementSelector - CSS selector for the element within the iframe
 * @param {string} expectedValue - Expected value that should be in the element
 * @param {Object} options - Options for retry behavior
 * @returns {Promise<boolean>} - True if validation passed, false otherwise
 */
export async function validateAndRetryIframeInput(page, iframeSelector, elementSelector, expectedValue, options = {}) {
  const { maxRetries = 3, retryDelay = 1000 } = options;

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    // Check if the value was properly set
    const currentValue = await page.evaluate(
      ({ iframeSelector, elementSelector }) => {
        const iframe = document.querySelector(iframeSelector);
        if (!iframe || !iframe.contentDocument) {
          return null;
        }

        const element = iframe.contentDocument.querySelector(elementSelector);
        return element ? element.value : null;
      },
      { iframeSelector, elementSelector }
    );

    if (currentValue === expectedValue) {
      return true;
    }

    if (attempt < maxRetries) {
      console.log(
        `Validation failed for ${elementSelector}, attempt ${attempt + 1}/${maxRetries + 1}. Expected: "${expectedValue}", Got: "${currentValue}". Retrying...`
      );

      // Enhanced retry with more aggressive event triggering
      await page.evaluate(
        ({ iframeSelector, elementSelector, expectedValue }) => {
          const iframe = document.querySelector(iframeSelector);
          if (!iframe || !iframe.contentDocument) {
            return;
          }

          const element = iframe.contentDocument.querySelector(elementSelector);
          if (!element) {
            return;
          }

          // Force set the value
          element.value = expectedValue;

          // Trigger all possible events that might be needed
          const allEvents = [
            'input',
            'change',
            'blur',
            'focus',
            'keyup',
            'keydown',
            'keypress',
            'paste',
            'cut',
            'beforeinput',
            'afterinput'
          ];

          allEvents.forEach((eventType) => {
            try {
              const event = new iframe.contentWindow.Event(eventType, {
                bubbles: true,
                cancelable: true
              });
              element.dispatchEvent(event);
            } catch (_e) {
              // Ignore if event type doesn't exist
            }
          });

          // Trigger jQuery events if available
          if (typeof iframe.contentWindow.$ !== 'undefined' && iframe.contentWindow.$(element).length) {
            iframe.contentWindow.$(element).trigger('change').trigger('blur').trigger('input');
          }

          // For Kendo UI components (common in enterprise apps)
          if (typeof iframe.contentWindow.kendo !== 'undefined') {
            const kendoWidget = iframe.contentWindow.kendo.widgetInstance(element);
            if (kendoWidget && typeof kendoWidget.trigger === 'function') {
              kendoWidget.trigger('change');
            }
          }
        },
        { iframeSelector, elementSelector, expectedValue }
      );

      await sleep(retryDelay);
    }
  }

  console.warn(`Failed to validate input after ${maxRetries + 1} attempts for ${elementSelector}`);
  return false;
}

/**
 * Wait until DOM becomes stable (no changes for `quietTime` ms).
 *
 * @param {import('./puppeteer/context/PageContext.js').PuppeteerPageType} page
 * @param {number} quietTime - Time window where no mutations must occur (ms).
 * @param {number} timeout - Maximum total wait time (ms).
 */
export async function waitForDomStable(page, quietTime = 500, timeout = 5000) {
  if (quietTime > timeout) {
    timeout = quietTime + 5000; // extend timeout
  }

  await page.evaluate(
    ({ quietTime, timeout }) =>
      new Promise((resolve, reject) => {
        let timer = null;
        let finished = false;

        const observer = new MutationObserver(() => {
          if (timer) clearTimeout(timer);
          timer = setTimeout(done, quietTime);
        });

        function done() {
          if (finished) return;
          finished = true;
          observer.disconnect();
          resolve();
        }

        observer.observe(document, {
          childList: true,
          subtree: true,
          attributes: true,
          characterData: true
        });

        // Start initial quiet timer
        timer = setTimeout(done, quietTime);

        // Fail-safe timeout
        setTimeout(() => {
          if (finished) return;
          finished = true;
          observer.disconnect();
          reject(new Error('DOM did not stabilize within timeout'));
        }, timeout);
      }),
    { quietTime, timeout }
  );
}

/**
 * Wait until DOM becomes stable indefinitely (no timeout, no quietTime).
 * Resolves only when there are no more mutations for a full cycle.
 *
 * @param {import('./puppeteer/context/PageContext.js').PuppeteerPageType} page
 */
export async function waitForDomStableIndefinite(page) {
  await page.evaluate(
    () =>
      new Promise((resolve) => {
        let pendingMutations = false;

        const observer = new MutationObserver(() => {
          pendingMutations = true;
        });

        observer.observe(document, {
          childList: true,
          subtree: true,
          attributes: true,
          characterData: true
        });

        function checkStability() {
          if (!pendingMutations) {
            observer.disconnect();
            resolve();
          } else {
            pendingMutations = false;
            requestAnimationFrame(checkStability); // check again in next frame
          }
        }

        requestAnimationFrame(checkStability);
      })
  );
}

/**
 * Check if any element matching the selector contains the given text and is visible
 * @param {import('puppeteer').Page} page Puppeteer Page object
 * @param {string} selector CSS selector to match elements
 * @param {string} text Text content to match
 * @returns {Promise<boolean>} true if at least one element matches
 */
export async function anyElementWithTextExists(page, selector, text) {
  const elementHandles = await page.$$(selector); // get all matching elements

  for (const el of elementHandles) {
    const matchesText = await page.evaluate(
      (element, expectedText) => {
        // Normalize: lowercase, trim, remove special chars, collapse spaces
        const normalize = (str) => {
          if (!str) return '';
          return str
            .toLowerCase()
            .replace(/[^\p{L}\p{N} ]+/gu, ' ')
            .replace(/\s+/g, ' ')
            .trim();
        };
        const style = window.getComputedStyle(element);
        const isVisible = style && style.display !== 'none' && style.visibility !== 'hidden' && style.opacity !== '0';
        const elementText = normalize(element.textContent);
        const normalizedExpected = normalize(expectedText);
        return isVisible && elementText.includes(normalizedExpected);
      },
      el,
      text
    );

    if (matchesText) return true; // found a match
  }

  return false; // no matches found
}

// re-exported above from src/puppeteer/*

/**
 * Clears all cookies for the current page's domain using CDP.
 *
 * @param {import('puppeteer').Page} page - The Puppeteer page instance.
 */
export async function clearCurrentPageCookies(page) {
  const client = await page.createCDPSession();
  const url = new URL(page.url());

  // Get cookies for current domain
  const { cookies } = await client.send('Network.getCookies', {
    urls: [url.origin]
  });

  for (const cookie of cookies) {
    await client.send('Network.deleteCookies', {
      name: cookie.name,
      domain: cookie.domain,
      path: cookie.path // important, otherwise deletion may fail
    });
  }

  // Verify
  const { cookies: remaining } = await client.send('Network.getCookies', {
    urls: [url.origin]
  });

  if (remaining.length > 0) {
    console.warn(`⚠️ Some cookies not cleared for ${url.hostname}:`, remaining);
  } else {
    console.log(`✅ All cookies cleared for ${url.hostname}`);
  }

  const xclient = await page.target().createCDPSession();
  await xclient.send('Network.clearBrowserCookies');
}

/**
 * Clicks the first element matching the selector whose text content matches the given text (case-insensitive).
 *
 * This function searches for all elements matching the provided selector, normalizes their text content by removing
 * zero-width and special characters (keeping only letters, numbers, and spaces), collapses multiple spaces, trims,
 * and converts to lowercase. It then compares the normalized text to the provided `text` (also lowercased).
 *
 * If a match is found, the element is clicked and the function returns true. If no match is found, returns false.
 * Throws if no elements are found for the selector.
 *
 * @param {import('puppeteer').Page} page - Puppeteer Page instance
 * @param {string} selector - CSS selector to match elements
 * @param {string} text - Text to match (case-insensitive, normalized)
 * @returns {Promise<boolean>} true if an element was clicked, false otherwise
 * @throws {Error} If no elements are found for the given selector
 */
export async function clickElementByText(page, selector, text) {
  const elements = await page.$$(selector);
  if (elements.length === 0) {
    throw new Error(`No elements found for selector: ${selector}`);
  }

  for (const el of elements) {
    const elementText = await el.evaluate((el) => {
      let t = el.innerText || '';

      // Remove zero-width characters
      t = t.replace(/[\u200B-\u200D\uFEFF]/g, '');
      // Remove special characters but keep letters, numbers, spaces
      t = t.replace(/[^\p{L}\p{N} ]/gu, '');
      // Collapse multiple spaces and trim
      t = t.replace(/\s+/g, ' ').trim().toLowerCase();

      return t;
    });

    if (elementText === text.toLowerCase()) {
      await el.click();
      return true;
    }
  }
  return false;
}

/**
 * Closes the first tab (page) in the browser context if more than one tab is open.
 *
 * @param {import('puppeteer').Page|import('puppeteer').Browser} context - The Puppeteer Page or Browser instance.
 * If a Page is provided, its browser will be used to get all pages.
 * If a Browser is provided, its pages will be used directly.
 * The first tab will only be closed if there is more than one tab open.
 * @returns {Promise<void>}
 */
export async function closeFirstTab(context) {
  if (context && typeof context.browser === 'function') {
    const browser = context.browser();
    const pages = await browser.pages();
    if (pages.length > 1) {
      await pages[0].close();
    }
  } else if (context && typeof context.pages === 'function') {
    const pages = await context.pages();
    if (pages.length > 1) {
      await pages[0].close();
    }
  }
}

/**
 * Closes tabs (pages) in the browser context while preserving a given set or count of pages.
 *
 * If `instance` is a `Page`, its browser is used to list pages. If `instance` is a `Browser`,
 * its pages are used directly.
 *
 * The `keepCount` parameter supports two modes:
 * - number (legacy): keep that many most-recently opened/active pages (the newest N pages).
 * - array or `Set` of `Page` objects: explicitly preserve exactly those pages; all other pages
 *   will be closed. If a `Page` was passed as `instance` and `keepCount` is an array/Set, that
 *   page will be included among the protected pages.
 *
 * @param {import('puppeteer').Page|import('puppeteer').Browser} instance - The Puppeteer Page or Browser instance.
 *   If a Page is provided, its browser will be used to get all pages. If a Browser is provided, its pages will be used directly.
 * @param {number|import('puppeteer').Page[]|Set<import('puppeteer').Page>} [keepCount=2] - Number of pages to keep (legacy),
 *   or an array/Set of Page objects to explicitly protect.
 * @returns {Promise<void>}
 */
export async function closeOtherTabs(instance, keepCount = 2) {
  // Accept either a Page or Browser instance
  let currentPage = null;
  let browser = null;

  if (instance && typeof instance.browser === 'function') {
    currentPage = instance; // instance is a Page
    browser = instance.browser();
  } else if (instance && typeof instance.pages === 'function') {
    browser = instance; // instance is a Browser
  } else {
    throw new Error('Instance must be a Puppeteer Page or Browser');
  }

  // If keepCount is an array/Set, preserve those pages (and currentPage if present)
  if (Array.isArray(keepCount) || keepCount instanceof Set) {
    const protectedPages = new Set();
    for (const p of keepCount) {
      if (p) protectedPages.add(p);
    }
    if (currentPage) protectedPages.add(currentPage);

    const pages = await browser.pages();
    if (pages.length <= protectedPages.size) return; // nothing to close

    const pagesToClose = pages.filter((page) => !protectedPages.has(page));
    for (const page of pagesToClose) {
      try {
        if (typeof page?.isClosed === 'function' && page.isClosed()) continue;
        await page.close();
      } catch (error) {
        const errorMessage = String(error?.message || error || '').toLowerCase();
        if (
          errorMessage.includes('no target with given id found') ||
          errorMessage.includes('target closed') ||
          errorMessage.includes('session closed')
        ) {
          continue;
        }
        throw error;
      }
    }

    return;
  }

  // Numeric keepCount: match closeExtraPages logic — repeatedly close the oldest page
  const keepNum = Math.max(0, Number(keepCount) || 2);
  // Close oldest pages until we have at most keepNum pages left
  while ((await browser.pages()).length > keepNum) {
    const pagesNow = (await browser.pages()).filter((p) => p);
    if (pagesNow.length === 0) break;
    try {
      const pageToClose = pagesNow[0];
      if (typeof pageToClose?.isClosed === 'function' && pageToClose.isClosed()) continue;
      await pageToClose.close();
    } catch (error) {
      const errorMessage = String(error?.message || error || '').toLowerCase();
      if (
        errorMessage.includes('no target with given id found') ||
        errorMessage.includes('target closed') ||
        errorMessage.includes('session closed')
      ) {
        continue;
      }
      throw error;
    }
  }
}

/**
 * Close oldest tabs, keeping the newest `keepCount` tabs open.
 * This is useful when you want to keep the most recently used/processed tabs
 * (e.g., to allow pending AJAX requests to complete).
 *
 * @param {import('puppeteer').Page|import('puppeteer').Browser} instance - The Puppeteer Page or Browser instance.
 * @param {number} [keepCount=2] - Number of newest pages to keep.
 * @returns {Promise<void>}
 */
export async function keepNewestTabs(instance, keepCount = 2) {
  // Accept either a Page or Browser instance
  let browser = null;

  if (instance && typeof instance.browser === 'function') {
    browser = instance.browser();
  } else if (instance && typeof instance.pages === 'function') {
    browser = instance; // instance is a Browser
  } else {
    throw new Error('Instance must be a Puppeteer Page or Browser');
  }

  const keepNum = Math.max(0, Number(keepCount) || 2);
  // Close oldest pages until we have at most keepNum pages left
  // (keeping the NEWEST pages since browser.pages() returns pages in creation order)
  while ((await browser.pages()).length > keepNum) {
    const pagesNow = (await browser.pages()).filter((p) => p);
    if (pagesNow.length === 0) break;
    try {
      const pageToClose = pagesNow[0]; // pagesNow[0] is the oldest page
      if (typeof pageToClose?.isClosed === 'function' && pageToClose.isClosed()) continue;
      await pageToClose.close();
    } catch (error) {
      const errorMessage = String(error?.message || error || '').toLowerCase();
      if (
        errorMessage.includes('no target with given id found') ||
        errorMessage.includes('target closed') ||
        errorMessage.includes('session closed')
      ) {
        continue;
      }
      throw error;
    }
  }
}

/**
 * Take a screenshot of the provided Puppeteer `page` or a specific element and save it to disk when
 * `options.path` is provided. Any directory portion of the path will be created automatically.
 *
 * @param {import('./puppeteer/context/PageContext.js').PuppeteerPageType} page - Puppeteer Page instance or PageContext wrapper.
 * @param {Object} [options] - Screenshot options.
 * @param {string} [options.path] - Filesystem path to write the screenshot. If omitted,
 *   Puppeteer's screenshot will still be created but this function resolves without
 *   returning the buffer.
 * @param {boolean} [options.fullPage=true] - Capture the full scrollable page (ignored if selector is set).
 * @param {string} [options.selector] - CSS selector for a specific element to screenshot.
 * @param {string} [options.type] - Image type to write: 'png', 'jpeg' or 'webp'.
 * @param {number} [options.quality] - Image quality (0-100) for lossy formats like 'jpeg' or 'webp'.
 * @returns {Promise<void>} Resolves when the screenshot operation completes.
 */
export async function pageScreenshot(page, options = {}) {
  const { path: screenshotPath, fullPage = true, selector, type, quality } = options;
  // auto create directory if not exists
  if (screenshotPath) {
    const dir = path.dirname(screenshotPath);
    if (dir && dir !== '.') {
      await fs.promises.mkdir(dir, { recursive: true });
    }
  }

  if (selector) {
    // Screenshot a specific element
    const element = await page.$(selector);
    if (!element) {
      throw new Error(`Element not found for selector: ${selector}`);
    }
    /** @type {import('puppeteer').ScreenshotOptions} */
    const opts = { path: screenshotPath };
    if (type) opts.type = type;
    if (quality) opts.quality = quality;
    await element.screenshot(opts);
    return;
  }

  // Try to avoid CDP errors when the page or document reports 0 width/height
  const getPageDimensions = async () => {
    try {
      return await page.evaluate(() => {
        const doc = document.documentElement || {};
        const body = document.body || {};
        const width = Math.max(doc.clientWidth || 0, doc.scrollWidth || 0, body.scrollWidth || 0);
        const height = Math.max(doc.clientHeight || 0, doc.scrollHeight || 0, body.scrollHeight || 0);
        return { width, height, devicePixelRatio: window.devicePixelRatio || 1 };
      });
    } catch (_e) {
      return { width: 0, height: 0, devicePixelRatio: 1 };
    }
  };

  let dims = await getPageDimensions();

  // If dimensions look invalid, attempt to set a sensible temporary viewport
  if (!dims.width || !dims.height) {
    try {
      const vw = Math.max(800, dims.width || 800);
      const vh = Math.max(600, dims.height || 600);
      await page.setViewport({ width: vw, height: vh });
      dims = await getPageDimensions();
    } catch (_e) {
      // ignore and rely on fallback below
    }
  }

  try {
    // If fullPage requested but dimensions are still zero, avoid fullPage to prevent ProtocolError
    /** @type {import('puppeteer').ScreenshotOptions} */
    const opts = { path: screenshotPath, fullPage: fullPage && dims.width > 0 && dims.height > 0 };
    if (type) opts.type = type;
    if (quality) opts.quality = quality;
    await page.screenshot(opts);
  } catch (err) {
    const msg = String(err?.message || err || '').toLowerCase();
    if (msg.includes('cannot take screenshot with 0 width') || msg.includes('0 width')) {
      try {
        const vw = Math.max(800, dims.width || 800);
        const vh = Math.max(600, dims.height || 600);
        await page.setViewport({ width: vw, height: vh });
        const opts = { path: screenshotPath, fullPage: false };
        if (type) opts.type = type;
        if (quality) opts.quality = quality;
        await page.screenshot(opts);
      } catch (_e) {
        throw err;
      }
    } else {
      throw err;
    }
  }
}

/**
 * Maximizes the browser window.
 * @param {import('./puppeteer/context/PageContext.js').PuppeteerPageType} page - Puppeteer Page instance or PageContext wrapper.
 */
export async function maximizeWindow(page) {
  const browser = page.browser();
  const session = await page.target().createCDPSession();
  const { windowId } = await session.send('Browser.getWindowForTarget');
  await session.send('Browser.setWindowBounds', {
    windowId,
    bounds: { windowState: 'maximized' }
  });

  const { width, height } = browser.wsEndpoint
    ? { width: 1920, height: 1080 }
    : await page.evaluate(() => ({ width: window.screen.availWidth, height: window.screen.availHeight }));
  await page.setViewport({ width, height });
}
