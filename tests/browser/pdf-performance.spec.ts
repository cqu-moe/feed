import { articleId, expect, installReadingRoutes, makePdf, revisionId, test } from './fixtures';
import type { Locator } from '@playwright/test';

function mixedLongPdf() {
  return makePdf(Array.from({ length: 120 }, (_, index) => ({
    width: index % 2 === 0 ? 612 : 792,
    height: index % 2 === 0 ? 792 : 612,
    text: `PERFORMANCE PAGE ${index + 1}`,
  })));
}

test('scroll during first-page URL normalization does not reload the session', async ({ page }) => {
  await installReadingRoutes(page, { kind: 'pdf', pdf: makePdf(3) });
  let sessions = 0;
  page.on('request', request => {
    if (new URL(request.url()).pathname === '/api/session') sessions++;
  });
  await page.addInitScript(() => {
    // Deliver the initial positioning scroll before React commits the new search params.
    const replace = history.replaceState.bind(history);
    history.replaceState = (...args) => {
      replace(...args);
      if (location.search === '?page=1') {
        history.replaceState = replace;
        document.querySelector('[aria-label="PDF 连续阅读"]')!.dispatchEvent(new Event('scroll'));
      }
    };
  });
  await page.goto(`/reader/${articleId}/revisions/${revisionId}/attachment-1.pdf`);
  await expect(page.getByText('PDF PAGE 1', { exact: true })).toBeVisible();
  await expect(page).toHaveURL(/\?page=1$/);
  await page.getByRole('button', { name: '下一页' }).click();
  await expect(page).toHaveURL(/\?page=2$/);
  await page.goBack();
  await expect(page).toHaveURL(/\?page=1$/);
  await expect(page.locator('.pdfViewer .page[data-page-number="1"]')).toBeInViewport();
  expect(sessions).toBe(1);
});

test('all three landscape pages visible at once on a phone are painted without scrolling', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const pdf = makePdf(Array.from({ length: 3 }, () => ({ width: 1280, height: 720 })));
  await installReadingRoutes(page, { kind: 'pdf', pdf });
  await page.goto(`/reader/${articleId}/revisions/${revisionId}/attachment-1.pdf`);
  const reader = page.getByRole('region', { name: 'PDF 连续阅读' });
  for (const number of [1, 2, 3]) {
    const sheet = reader.locator(`.page[data-page-number="${number}"]`);
    await expect(sheet.locator('canvas')).toBeInViewport({ ratio: 0.95 });
    await expect(sheet.getByText(`PDF PAGE ${number}`, { exact: true })).toBeVisible();
  }
  expect(await reader.evaluate(el => el.scrollHeight - el.clientHeight)).toBe(0);
});

test('long PDFs avoid repeated full layout scans during loading and navigation', async ({ page }) => {
  await page.addInitScript(() => {
    const state = { reads: 0 };
    Object.defineProperty(window, '__feedOffsetReads', { value: state });
    for (const key of ['offsetTop', 'offsetLeft', 'offsetWidth', 'offsetHeight']) {
      const descriptor = Object.getOwnPropertyDescriptor(HTMLElement.prototype, key)!;
      Object.defineProperty(HTMLElement.prototype, key, {
        ...descriptor,
        get() {
          if (this.matches('.pdfViewer .page')) state.reads++;
          return descriptor.get!.call(this);
        },
      });
    }
  });
  const reads = () => page.evaluate(() => (
    (window as Window & { __feedOffsetReads?: { reads: number } }).__feedOffsetReads!.reads
  ));
  await installReadingRoutes(page, { kind: 'pdf', pdf: mixedLongPdf() });
  await page.goto(`/reader/${articleId}/revisions/${revisionId}/attachment-1.pdf`);
  await expect(page.getByText('PERFORMANCE PAGE 1', { exact: true })).toBeInViewport({ ratio: 0.2 });
  const reader = page.getByRole('region', { name: 'PDF 连续阅读' });
  await reader.evaluate(element => { element.scrollTop = 240; });
  const lastPage = page.locator('.pdfViewer .page[data-page-number="120"]');
  await expect.poll(async () => {
    const box = await lastPage.boundingBox();
    return box ? box.width / box.height : 0;
  }, { timeout: 15_000 }).toBeGreaterThan(1.2);
  expect(await reader.evaluate(element => element.scrollTop)).toBeCloseTo(240, 0);
  await expect(page.getByText('1 / 120')).toBeVisible();
  const loadingReads = await reads();
  expect(loadingReads).toBeGreaterThan(0);
  expect(loadingReads).toBeLessThan(120 * 4);
  await page.getByRole('button', { name: '下一页' }).click();
  await expect(page.getByText('PERFORMANCE PAGE 2', { exact: true })).toBeInViewport({ ratio: 0.2 });
  await expect(page.getByText('2 / 120')).toBeVisible();
  expect((await reads()) - loadingReads).toBeLessThan(120);
  expect(await page.locator('canvas').count()).toBeLessThanOrEqual(8);
});

test('compact zoom controls restore fit-to-width and support keyboard navigation', async ({ page }) => {
  await installReadingRoutes(page, { kind: 'pdf', pdf: makePdf(3) });
  await page.goto(`/reader/${articleId}/revisions/${revisionId}/attachment-1.pdf`);
  await expect(page.getByText('PDF PAGE 1', { exact: true })).toBeInViewport({ ratio: 0.2 });

  const zoomIn = page.getByRole('button', { name: '放大' });
  const zoomOut = page.getByRole('button', { name: '缩小' });
  const reset = page.getByRole('button', { name: /还原缩放/ });
  const fit = await reset.innerText();
  await zoomIn.click();
  await expect.poll(async () => parseInt(await reset.innerText())).toBeGreaterThan(parseInt(fit));
  await reset.click();
  await expect(reset).toHaveText(fit);

  await zoomIn.focus();
  await page.keyboard.press('ArrowLeft');
  await page.keyboard.press('ArrowLeft');
  await expect(zoomOut).toBeFocused();
  await page.keyboard.press('End');
  await expect(page.getByRole('link', { name: '下载' })).toBeFocused();

  await page.setViewportSize({ width: 320, height: 640 });
  await expect(page.getByRole('link', { name: '下载' })).toBeVisible();
  const toolbarOverflow = await page.getByRole('toolbar', { name: 'PDF 翻页、缩放和下载' })
    .evaluate(element => element.scrollWidth - element.clientWidth);
  expect(toolbarOverflow).toBe(0);
  expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBe(0);
});

async function expectTouchToolbar(toolbar: Locator) {
  // Check the resting controls before tapping can scroll a clipped button into view.
  await expect.poll(() => toolbar.evaluate(element => ({
    excess: element.scrollWidth - element.clientWidth,
    buttons: [...element.querySelectorAll('button,a')].map(button => {
      const { left, right, width, height } = button.getBoundingClientRect();
      return left >= 0 && right <= innerWidth && width >= 44 && height >= 44;
    }),
  }))).toEqual({ excess: 0, buttons: [true, true, true, true, true, true] });
}

test.describe('narrow touch reader', () => {
  test.use({ hasTouch: true, viewport: { width: 320, height: 640 } });
  test('the download stays fully visible across phone toolbar breakpoints', async ({ page }) => {
    await installReadingRoutes(page, { kind: 'pdf', pdf: mixedLongPdf() });
    await page.goto(`/reader/${articleId}/revisions/${revisionId}/attachment-1.pdf?page=120`);
    const toolbar = page.getByRole('toolbar');
    await expect(toolbar.getByText('120 / 120')).toBeVisible();
    for (const width of [415, 416, 430, 440, 479, 480, 320]) {
      await page.setViewportSize({ width, height: 844 });
      await expectTouchToolbar(toolbar);
    }
    await expect(toolbar.getByText('120 / 120')).toBeVisible();
  });

  test('embedded controls are reachable without horizontal scrolling', async ({ page }) => {
    await installReadingRoutes(page, { kind: 'pdf', pdf: mixedLongPdf() });
    await page.goto(`/articles/${articleId}`);
    const frame = page.frameLocator('iframe').first();
    const toolbar = frame.getByRole('toolbar');
    await expect(frame.getByText('PERFORMANCE PAGE 1', { exact: true })).toBeVisible();
    await expect(frame.getByText('1 / 120')).toBeVisible();
    await frame.getByRole('button', { name: '下一页' }).tap();
    await expect(frame.getByText('2 / 120')).toBeVisible();
    await expectTouchToolbar(toolbar);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  });
});
