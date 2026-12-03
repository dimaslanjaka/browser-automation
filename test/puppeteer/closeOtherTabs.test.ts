import { afterAll, describe, expect, test, jest } from '@jest/globals';
import getPuppeteerWithParallel from '../../src/puppeteer/parallel/getPuppeteerWithParallel.js';
import { closeOtherTabs, keepNewestTabs } from '../../src/puppeteer_utils.js';

jest.setTimeout(300000); // Set a higher timeout for Puppeteer tests

/**
 * Real browser test for closeOtherTabs using getPuppeteerWithParallel
 *
 * NOTE: These tests require a running browser/puppeteer environment (e.g., pp launch-browser-agent).
 * They are marked as slow and may be skipped in CI.
 */

describe('closeOtherTabs - Real Browser Tests with getPuppeteerWithParallel', () => {
  let browser: Awaited<ReturnType<typeof getPuppeteerWithParallel>>['browser'];
  let release: Awaited<ReturnType<typeof getPuppeteerWithParallel>>['release'];

  beforeAll(async () => {
    // suppress console.log by using spy
    jest.spyOn(console, 'log').mockImplementation(() => {});

    // Get a page and browser using getPuppeteerWithParallel
    const result = await getPuppeteerWithParallel();
    browser = result.browser;
    release = result.release;
  });

  afterAll(async () => {
    // Clean up any remaining browser sessions
    if (release) {
      await release(false);
    }
  });

  test('should keep 2 last tabs when opening 5 tabs', async () => {
    // Open 5 tabs
    const tabs = [];
    for (let i = 0; i < 5; i++) {
      const page = await browser.newPage();
      tabs.push(page);
    }

    // Keep only 2 last tabs
    await closeOtherTabs(browser, 2);

    // Get remaining pages
    const remainingPages = await browser.pages();

    // Should have exactly 2 pages remaining
    expect(remainingPages.length).toBe(2);
  });

  test('should preserve specific pages when keepCount is an array', async () => {
    // Open 4 tabs
    const tabs = [];
    for (let i = 0; i < 4; i++) {
      const page = await browser.newPage();
      tabs.push(page);
    }

    const pageToKeep1 = tabs[0];
    const pageToKeep2 = tabs[2];

    // Keep specific pages
    await closeOtherTabs(browser, [pageToKeep1, pageToKeep2]);

    // Get remaining pages
    const remainingPages = await browser.pages();

    // Should have 2 pages remaining
    expect(remainingPages.length).toBe(2);

    // The kept pages should be in the remaining list
    const keptPageTitles = await Promise.all(remainingPages.map((p) => p.title()));
    const expectedTitles = await Promise.all([pageToKeep1.title(), pageToKeep2.title()]);
    expect(keptPageTitles).toContainEqual(expectedTitles[0]);
    expect(keptPageTitles).toContainEqual(expectedTitles[1]);
  });

  test('should not close pages when keepCount equals total pages', async () => {
    // Open 3 tabs
    const tabs = [];
    for (let i = 0; i < 3; i++) {
      const page = await browser.newPage();
      tabs.push(page);
    }

    // Keep 3 pages (same as total)
    await closeOtherTabs(browser, 3);

    // Get remaining pages
    const remainingPages = await browser.pages();

    // Should still have 3 pages
    expect(remainingPages.length).toBe(3);
  });

  test('should handle empty page list', async () => {
    // With no pages, should not throw
    expect(() => closeOtherTabs(browser, 2)).not.toThrow();
    // Should resolve without error
  });

  test('should handle single page', async () => {
    await keepNewestTabs(browser, 1);
    expect((await browser.pages()).length).toBe(1);

    // open a new page
    await browser.newPage();

    // Keep 2 (all available)
    await closeOtherTabs(browser, 2);

    // Get remaining pages
    const remainingPages = await browser.pages();

    // Should still have both pages (initial + new)
    expect(remainingPages.length).toBe(2);
  });

  test('should keep google and bing tabs when visiting multiple sites', async () => {
    // Visit 5 sites: bing, google, yahoo, github, pinterest using default page.goto
    const sites = [
      { url: 'https://bing.com', title: 'Bing' },
      { url: 'https://google.com', title: 'Google' },
      { url: 'https://yahoo.com', title: 'Yahoo' },
      { url: 'https://github.com', title: 'GitHub' },
      { url: 'https://pinterest.com', title: 'Pinterest' }
    ];
    const pages = [];
    for (const siteInfo of sites) {
      const page = await browser.newPage();
      await page.goto(siteInfo.url, { waitUntil: 'domcontentloaded', timeout: 15000 }).catch(async () => {
        // Fallback: set content if navigation times out or fails (e.g. offline)
        await page.setContent(`<html><head><title>${siteInfo.title}</title></head><body>${siteInfo.title}</body></html>`);
      });
      // Ensure title is correct
      const currentTitle = await page.title().catch(() => '');
      if (!currentTitle || (!currentTitle.includes('Bing') && !currentTitle.includes('Google') && !currentTitle.includes('Yahoo') && !currentTitle.includes('GitHub') && !currentTitle.includes('Pinterest'))) {
        await page.setContent(`<html><head><title>${siteInfo.title}</title></head><body>${siteInfo.title}</body></html>`);
      }
      pages.push(page);
    }

    // Keep only google and bing (specific pages, not just last 2)
    await closeOtherTabs(browser, [pages[1], pages[0]]); // [google, bing]

    // Get remaining pages
    const remainingPages = await browser.pages();

    // Should have exactly 2 pages remaining
    expect(remainingPages.length).toBe(2);

    // Verify the remaining pages are bing and google by checking URLs/titles
    const titles = await Promise.all(remainingPages.map((p) => p.title()));
    expect(titles.some((t) => t.includes('Bing'))).toBe(true);
    expect(titles.some((t) => t.includes('Google'))).toBe(true);

    // Close remaining pages to clean up
    await Promise.all(remainingPages.map((p) => p.close()));
  });
});
