/**
 * Checks if a visible error notification with the class `.k-notification-error`
 * is present on the page. Specifically used to detect the NIK error message.
 *
 * @param {import('../../puppeteer/context/PageContext.js').PuppeteerPageType} page - The Puppeteer Page or PageContext instance.
 * @returns {Promise<boolean>} - Resolves to `true` if a visible error notification is found, otherwise `false`.
 */
export async function isNikErrorVisible(page) {
  return await page.evaluate(() => {
    const elements = document.querySelectorAll('.k-notification-error');
    for (const el of elements) {
      const style = window.getComputedStyle(el);
      const rect = el.getBoundingClientRect();
      const isVisible =
        style.display !== 'none' &&
        style.visibility !== 'hidden' &&
        parseFloat(style.opacity) > 0 &&
        rect.width > 0 &&
        rect.height > 0;

      if (!isVisible) continue;

      // Check if the notification content contains NIK error message (case-insensitive)
      const text = (el.innerText || el.textContent || '').toLowerCase();
      if (text.includes('nik harus 16 digit') || text.includes('nik error') || text.includes('nik tidak valid')) {
        return true;
      }
    }
    return false;
  });
}

export async function cleanNikErrorNotification(page) {
  let found = false;
  // Click the close button of the error notification if it exists (retry 3 times)
  for (let i = 0; i < 3; i++) {
    if (await isNikErrorVisible(page)) {
      found = true;
      console.log('NIK error notification found, attempting to close it...');
      try {
        await page.evaluate(() => {
          const closeButton = document.querySelector('.k-notification-error .wrong-pass img');
          if (closeButton) {
            closeButton.click();
          }
        });
      } catch {
        //
      }
      await page.waitForTimeout(500); // Wait for the notification to close
    } else {
      if (found) {
        console.log('NIK error notification has been closed.');
      } else {
        console.log('No NIK error notification found.');
      }
      break; // No error notification found, exit the loop
    }
  }
}
