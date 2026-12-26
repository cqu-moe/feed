import { gunzipSync } from 'node:zlib';
import { test, expect, installReadingRoutes, articleId, revisionId, makePdf } from './fixtures';
import type { Page } from '@playwright/test';

test.skip(process.env.VITE_POSTHOG_PROJECT_TOKEN !== 'phc_feed_browser_test', 'Run with the dedicated local telemetry fixture build.');

type CapturedEvent = { event: string; properties: Record<string, unknown> };

async function observeEvents(page: Page) {
  // The SDK filters both webdriver and headless client hints. Model a normal
  // browser only in this local fixture; all capture requests stay intercepted.
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'webdriver', { get: () => false });
    // Some Chromium builds return a fresh client-hints object on each access.
    // Model a browser without this optional API instead of mutating one copy.
    Object.defineProperty(navigator, 'userAgentData', { get: () => undefined });
  });
  const events: CapturedEvent[] = [];
  await page.context().route('**/__telemetry/**', async route => {
    const request = route.request();
    if (request.method() === 'POST') {
      const body = request.postDataBuffer();
      if (body?.length) {
        const decoded = body[0] === 0x1f && body[1] === 0x8b ? gunzipSync(body).toString() : body.toString();
        const formData = decoded.startsWith('data=') ? new URLSearchParams(decoded).get('data') : null;
        const json = formData === null ? decoded : formData.startsWith('{') || formData.startsWith('[')
          ? formData : Buffer.from(formData, 'base64').toString();
        const payload = JSON.parse(json);
        const batch = Array.isArray(payload) ? payload : payload.batch ?? [payload];
        events.push(...batch.filter((item: CapturedEvent) => typeof item.event === 'string'));
      }
    }
    await route.fulfill({ json: { status: 1, featureFlags: {}, featureFlagPayloads: {}, sessionRecording: false } });
  });
  return events;
}

const pdfOpens = (events: CapturedEvent[], id: string) => events.filter(event => event.event === 'feed_item_opened'
  && event.properties.operation === 'pdf_read' && event.properties.article_id === id);
const sentinelArticleId = 'abcdef1234567890abcdef12';

// The next real document-open event drains the same external SDK queue, so the
// absence assertion does not depend on an arbitrary sleep or an internal hook.
async function flushThroughAnotherDocument(page: Page, events: CapturedEvent[]) {
  await page.evaluate(path => {
    history.pushState(null, '', path);
    dispatchEvent(new PopStateEvent('popstate'));
  }, `/reader/${sentinelArticleId}/revisions/${revisionId}/attachment-1.pdf`);
  await expect(page.getByText('PDF PAGE 1', { exact: true })).toBeVisible();
  await expect.poll(() => pdfOpens(events, sentinelArticleId).length, { timeout: 20_000 }).toBe(1);
}

test('one standalone PDF open stays one event through page and zoom changes', async ({ page }) => {
  const recorder: string[] = [];
  page.on('request', request => {
    if (new URL(request.url()).pathname.includes('posthog-recorder')) recorder.push(request.url());
  });
  await installReadingRoutes(page, { kind: 'pdf', pdf: makePdf(3) });
  const events = await observeEvents(page);
  await page.goto(`/reader/${articleId}/revisions/${revisionId}/attachment-1.pdf`);
  await expect(page.getByText('PDF PAGE 1', { exact: true })).toBeVisible();
  await expect.poll(() => pdfOpens(events, articleId).length, { timeout: 20_000 }).toBe(1);
  await page.getByRole('button', { name: '下一页' }).click();
  await expect(page.getByText('2 / 3')).toBeVisible();
  await page.getByRole('button', { name: '放大' }).click();
  await page.mouse.move(640, 450);
  for (let step = 0; step < 12; step += 1) {
    await page.mouse.wheel(0, 400);
    await page.waitForTimeout(100);
    if (await page.getByText('3 / 3').isVisible()) break;
  }
  await expect(page.getByText('3 / 3')).toBeVisible();
  await expect(page.locator('.pdfViewer .page[data-page-number="3"]')).toBeInViewport({ ratio: 0.1 });
  for (let step = 0; step < 12; step += 1) {
    await page.mouse.wheel(0, -400);
    await page.waitForTimeout(100);
    if (await page.getByText('2 / 3').isVisible()) break;
  }
  await expect(page.getByText('2 / 3')).toBeVisible();
  await expect(page.locator('.pdfViewer .page[data-page-number="2"]')).toBeInViewport({ ratio: 0.1 });
  await page.getByRole('button', { name: '上一页' }).click();
  await expect(page.getByText('1 / 3')).toBeVisible();
  await flushThroughAnotherDocument(page, events);
  expect(pdfOpens(events, articleId)).toHaveLength(1);
  expect(recorder).toEqual([]);
});

test('an embedded PDF does not add a standalone open event', async ({ page }) => {
  await installReadingRoutes(page, { kind: 'pdf', pdf: makePdf(3) });
  const events = await observeEvents(page);
  await page.goto(`/articles/${articleId}`);
  const frame = page.frameLocator('iframe[title="通知原件.pdf PDF 预览"]');
  await expect(frame.getByText('PDF PAGE 1', { exact: true })).toBeVisible();
  await frame.getByRole('button', { name: '下一页' }).click();
  await expect(frame.getByText('2 / 3')).toBeVisible();
  await flushThroughAnotherDocument(page, events);
  expect(pdfOpens(events, articleId)).toHaveLength(0);
});
