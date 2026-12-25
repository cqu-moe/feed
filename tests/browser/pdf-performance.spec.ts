import { articleId, expect, installReadingRoutes, makePdf, revisionId, test } from './fixtures';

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
  await expect(page.getByLabel('PDF 第 1 页')).toBeInViewport();
  expect(sessions).toBe(1);
});

test('scrolling a long mixed-size document reuses cached page positions', async ({ page }) => {
  await page.addInitScript(() => {
    const descriptor = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetTop');
    const getter = descriptor?.get;
    if (!getter) return;
    const state = { reads: 0 };
    Object.defineProperty(window, '__feedOffsetReads', { value: state });
    Object.defineProperty(HTMLElement.prototype, 'offsetTop', {
      ...descriptor,
      get() {
        state.reads += 1;
        return getter.call(this);
      },
    });
    const workerPostMessage = Worker.prototype.postMessage as (
      this: Worker,
      message: unknown,
      options?: StructuredSerializeOptions | Transferable[],
    ) => void;
    Worker.prototype.postMessage = function(
      this: Worker,
      message: unknown,
      options?: StructuredSerializeOptions | Transferable[],
    ) {
      const send = () => workerPostMessage.call(this, message, options);
      const workerMessage = message as { action?: string; data?: { pageIndex?: number } };
      if (workerMessage?.action === 'GetPage' && (workerMessage.data?.pageIndex ?? 0) >= 3) {
        window.setTimeout(send, 10);
        return;
      }
      send();
    };
  });
  await installReadingRoutes(page, { kind: 'pdf', pdf: mixedLongPdf() });

  await page.goto(`/reader/${articleId}/revisions/${revisionId}/attachment-1.pdf`);
  await expect(page.getByText('PERFORMANCE PAGE 1', { exact: true })).toBeInViewport({ ratio: 0.2 });
  expect(await page.locator('[data-feed-page-state="pending"]').count()).toBeGreaterThan(0);
  const reader = page.getByRole('region', { name: 'PDF 连续阅读' });
  await reader.evaluate(element => { element.scrollTop = 240; });
  const readingScrollTop = await reader.evaluate(element => element.scrollTop);
  const lastPage = page.getByLabel('PDF 第 120 页');
  await expect(page.locator('[data-feed-page-state="pending"]')).toHaveCount(0, { timeout: 15_000 });
  await expect.poll(async () => {
    const box = await lastPage.boundingBox();
    return box ? box.width / box.height : 0;
  }, { timeout: 15_000 }).toBeGreaterThan(1.2);
  expect(await reader.evaluate(element => element.scrollTop)).toBeCloseTo(readingScrollTop, 0);
  await expect(page.getByText('1 / 120')).toBeVisible();

  await page.evaluate(() => {
    const state = (window as Window & { __feedOffsetReads?: { reads: number } }).__feedOffsetReads;
    if (state) state.reads = 0;
  });
  await page.getByRole('button', { name: '下一页' }).click();
  await expect(page.getByText('2 / 120')).toBeVisible();
  const offsetReads = await page.evaluate(() => (
    (window as Window & { __feedOffsetReads?: { reads: number } }).__feedOffsetReads?.reads ?? 0
  ));
  expect(offsetReads).toBeLessThan(120);
  expect(await page.evaluate(() => document.querySelectorAll('canvas').length)).toBeLessThanOrEqual(8);
});

test('compact zoom controls restore 100 percent and support keyboard navigation', async ({ page }) => {
  await installReadingRoutes(page, { kind: 'pdf', pdf: makePdf(3) });
  await page.goto(`/reader/${articleId}/revisions/${revisionId}/attachment-1.pdf`);
  await expect(page.getByText('PDF PAGE 1', { exact: true })).toBeInViewport({ ratio: 0.2 });

  const zoomIn = page.getByRole('button', { name: '放大' });
  const zoomOut = page.getByRole('button', { name: '缩小' });
  const reset = page.getByRole('button', { name: /还原缩放/ });
  await zoomIn.click();
  await expect(reset).toHaveText('120%');
  await reset.click();
  await expect(reset).toHaveText('100%');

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

test.describe('narrow touch reader', () => {
  test.use({ hasTouch: true, viewport: { width: 320, height: 640 } });
  test('embedded controls are reachable without horizontal scrolling', async ({ page }) => {
    await installReadingRoutes(page, { kind: 'pdf', pdf: mixedLongPdf() });
    await page.goto(`/articles/${articleId}`);
    const frame = page.frameLocator('iframe').first();
    const toolbar = frame.getByRole('toolbar');
    await expect(frame.getByText('PERFORMANCE PAGE 1', { exact: true })).toBeVisible();
    await expect(frame.getByText('1 / 120')).toBeVisible();
    await frame.getByRole('button', { name: '下一页' }).tap();
    await expect(frame.getByText('2 / 120')).toBeVisible();
    // Measure the resting hit areas after the button's pressed animation settles.
    await expect.poll(() => toolbar.evaluate(element => ({
      excess: element.scrollWidth - element.clientWidth,
      buttons: [...element.querySelectorAll('button,a')].map(button => {
        const { left, right, width, height } = button.getBoundingClientRect();
        return left >= 0 && right <= innerWidth && width >= 44 && height >= 44;
      }),
    }))).toEqual({ excess: 0, buttons: [true, true, true, true, true, true] });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  });
});
