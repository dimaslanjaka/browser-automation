/**
 * Checks if a visible success notification with the class `.k-notification-success`
 * is present on the page.
 *
 * @param {import('../../puppeteer/context/PageContext.js').PuppeteerPageType} page - The Puppeteer Page or PageContext instance.
 * @returns {Promise<boolean>} - Resolves to `true` if a visible success notification is found, otherwise `false`.
 */
export async function isSuccessNotificationVisible(page) {
  return await page.evaluate(() => {
    const elements = document.querySelectorAll('.k-notification-success');
    for (const el of elements) {
      const style = window.getComputedStyle(el);
      const rect = el.getBoundingClientRect();
      const isVisible =
        style.display !== 'none' &&
        style.visibility !== 'hidden' &&
        parseFloat(style.opacity) > 0 &&
        rect.width > 0 &&
        rect.height > 0;

      if (isVisible) {
        const text = el.innerText || el.textContent || '';
        if (/data berhasil ditambahkan/i.test(text)) return true;
      }
    }
    return false;
  });
}

/**
 * Waits up to 5 minutes for the success notification to appear.
 * Returns true if visible within the timeout, false otherwise.
 *
 * @param {import('../../puppeteer/context/PageContext.js').PuppeteerPageType} page - The Puppeteer Page or PageContext instance.
 * @returns {Promise<boolean>} - Resolves to `true` if the success notification is visible within the timeout, `false` otherwise.
 */
export async function waitForSuccessNotification(page) {
  const waitStart = Date.now();
  while (true) {
    if (await isSuccessNotificationVisible(page)) {
      console.log('✅ Success notification is visible');
      return true;
    }
    const elapsedSeconds = Math.floor((Date.now() - waitStart) / 1000);
    if (elapsedSeconds >= 300) {
      process.stdout.write('\n');
      process.stderr.write(`❌ Timed out waiting for success notification after ${elapsedSeconds} seconds.\n`);
      return false;
    }
    await new Promise((r) => setTimeout(r, 1000));
    process.stdout.write(`\rWaiting for success notification modal to be visible... ${elapsedSeconds}s elapsed`);
  }
}
