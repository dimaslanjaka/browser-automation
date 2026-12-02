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
