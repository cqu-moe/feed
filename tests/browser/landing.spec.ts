import type { Page } from '@playwright/test';
import { test, expect, installReadingRoutes } from './fixtures';

async function openAnonymousLanding(page: Page, next: string) {
  await installReadingRoutes(page, { authenticated: false });
  await page.goto(`/login?next=${encodeURIComponent(next)}`);
  await expect(page.getByRole('heading', { level: 1, name: /^重大通知/ })).toBeVisible();
}

test('anonymous landing keeps initial JavaScript below 600 kB', async ({ page }) => {
  await openAnonymousLanding(page, '/');
  const scriptBytes = await page.evaluate(() => performance.getEntriesByType('resource')
    .filter(entry => /\.(?:js|mjs)$/.test(new URL(entry.name).pathname))
    .reduce((total, entry) => total + (entry as PerformanceResourceTiming).decodedBodySize, 0));
  expect(scriptBytes).toBeGreaterThan(0);
  expect(scriptBytes).toBeLessThan(600_000);
});

test('saved theme applies before the app starts under a self-only script policy', async ({ page }) => {
  await installReadingRoutes(page, { authenticated: false });
  await page.addInitScript(() => localStorage.setItem('cqu-moe-theme', 'dark'));
  let releaseApp!: () => void;
  const appReleased = new Promise<void>(resolve => { releaseApp = resolve; });
  await page.route(/\/assets\/index-[^/]+\.js$/, async route => {
    await appReleased;
    await route.continue();
  });
  await page.route(/\/login\?/, async route => {
    const response = await route.fetch();
    await route.fulfill({ response, headers: {
      ...response.headers(),
      'content-security-policy': "script-src 'self'",
    } });
  });
  await page.goto('/login?next=%2F', { waitUntil: 'commit' });
  try {
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  } finally {
    releaseApp();
  }
  await expect(page.getByRole('heading', { level: 1, name: /^重大通知/ })).toBeVisible();
});

test('anonymous landing CTAs preserve a safe return target', async ({ page }) => {
  const cases = [
    { next: '/subscriptions?view=saved', authNext: '/subscriptions?view=saved' },
    { next: 'https://redirect.example.test/', authNext: '/' },
  ];

  for (const { next, authNext } of cases) {
    await openAnonymousLanding(page, next);
    const expectedHref = `/auth/login?next=${encodeURIComponent(authNext)}`;
    for (const name of ['登录并开始阅读', '进入通知列表']) {
      const login = page.getByRole('link', { name, exact: true });
      await expect(login).toHaveAttribute('href', expectedHref);
      const contrast = await login.evaluate(link => {
        const styles = getComputedStyle(link);
        return styles.backgroundColor !== styles.color;
      });
      expect(contrast).toBe(true);
    }
    await page.getByRole('link', { name: '了解功能' }).click();
    await page.getByRole('button', { name: '订阅更新' }).click();
    await expect(page.getByRole('link', { name: '登录并设置订阅' }))
      .toHaveAttribute('href', '/auth/login?next=%2Fsubscriptions');
    await page.keyboard.press('Escape');
    await expect(page.getByRole('button', { name: '订阅更新' })).toBeFocused();
  }
});

test('public landing keeps articles and search behind login', async ({ page }) => {
  const requests: string[] = [];
  page.on('request', request => {
    if (new URL(request.url()).pathname.startsWith('/api/articles')) requests.push(request.url());
  });
  await openAnonymousLanding(page, '/subscriptions');
  await expect(page.locator('article, input, [href^="/articles/"], [href="#landing-archive"]')).toHaveCount(0);
  await expect(page.locator('body')).not.toContainText(/通知示例|试搜通知|关于期中考试安排的通知|课程补选工作安排/);
  await expect(page.getByRole('link', { name: '登录并开始阅读' })).toBeInViewport();
  await expect(page.getByRole('button', { name: '常见问题' })).toBeVisible();
  expect(requests).toEqual([]);
});

test('mobile landing stays keyboard-usable and overflow-free in both themes', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await openAnonymousLanding(page, '/subscriptions');

  for (const theme of ['light', 'dark']) {
    await page.evaluate(nextTheme => localStorage.setItem('cqu-moe-theme', nextTheme), theme);
    await page.reload();
    await expect(page.locator('html')).toHaveAttribute('data-theme', theme);

    const help = page.getByRole('button', { name: '常见问题' });
    await help.focus();
    await page.keyboard.press('Enter');
    await expect(page.getByRole('dialog')).toBeVisible();
    const question = page.locator('summary').nth(1);
    await question.focus();
    await page.keyboard.press('Enter');
    await expect(page.locator('details').nth(1)).toHaveAttribute('open', '');
    await page.keyboard.press('Enter');
    await expect(page.locator('details').nth(1)).not.toHaveAttribute('open', '');
    await page.keyboard.press('Escape');
    await expect(help).toBeFocused();
    await expect(page.getByRole('link', { name: '登录并开始阅读' })).toBeInViewport();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  }
});

async function scrollToProgress(page: Page, progress: number) {
  await page.evaluate(value => {
    const root = document.documentElement;
    window.scrollTo({ top: value * (root.scrollHeight - root.clientHeight), behavior: 'instant' });
  }, progress);
}

async function flightState(page: Page) {
  return page.evaluate(() => {
    const box = (selector: string) => document.querySelector(selector)!.getBoundingClientRect();
    const plane = box('.fl-plane');
    const paper = box('.fl-paper');
    const envelope = box('.fl-envelope');
    const x = plane.left + plane.width / 2;
    const y = plane.top + plane.height / 2;
    return {
      onStamp: x > paper.left && x < paper.right && y > paper.top && y < paper.bottom,
      delivered: Math.abs(x - envelope.left - envelope.width / 2) < 2 && y > envelope.top + envelope.height * .6,
      sealed: box('.fl-lid').height > envelope.height * .98,
      inView: x > 0 && x < innerWidth && y > 0 && y < innerHeight,
      visibleRows: [...document.querySelectorAll('.fl-features li')].filter(row => +getComputedStyle(row).opacity > .99).length,
      overflow: document.documentElement.scrollWidth > innerWidth,
    };
  });
}

for (const width of [1440, 320]) {
  test(`landing flight follows scrolling both ways at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: width === 320 ? 568 : 900 });
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    if (width === 320) {
      // Exercise browsers with Web Animations but no native scroll timeline.
      await page.addInitScript(() => Object.defineProperty(window, 'ScrollTimeline', { value: undefined }));
    }
    await openAnonymousLanding(page, '/');
    await expect.poll(() => flightState(page)).toMatchObject({ onStamp: true, inView: true, sealed: false, overflow: false });
    await scrollToProgress(page, .44);
    await expect.poll(() => flightState(page)).toMatchObject({ onStamp: false, inView: true, delivered: false, overflow: false });
    await scrollToProgress(page, 1);
    await expect.poll(() => flightState(page)).toMatchObject({ delivered: true, sealed: true, visibleRows: 3, overflow: false });
    await page.getByRole('link', { name: '回到顶部' }).click();
    await expect.poll(() => flightState(page)).toMatchObject({ onStamp: true, inView: true, sealed: false });
  });
}

test('reduced motion leaves the illustration still and the guide readable, even after a preference change', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await openAnonymousLanding(page, '/');
  await scrollToProgress(page, .48);
  await expect.poll(() => flightState(page)).toMatchObject({ onStamp: false });
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await expect.poll(() => flightState(page)).toMatchObject({ onStamp: true, sealed: true, visibleRows: 3 });
  await page.getByRole('link', { name: '了解功能' }).click();
  await expect.poll(() => flightState(page)).toMatchObject({ onStamp: true, sealed: true, visibleRows: 3 });
  await page.getByRole('button', { name: '跨站搜索' }).click();
  await expect(page.getByRole('dialog').getByText(/输入关键词，搜索标题/)).toBeVisible();
});

test('a partially revealed feature keeps its hit target between pointer down and up', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await openAnonymousLanding(page, '/');
  await scrollToProgress(page, .74);
  const feature = page.getByRole('listitem').filter({ hasText: '订阅更新' });
  await expect.poll(() => feature.evaluate(row => {
    const opacity = Number(getComputedStyle(row).opacity);
    return opacity > .1 && opacity < .5;
  })).toBe(true);
  await feature.getByRole('button').click();
  await expect(page.getByRole('dialog').getByText('怎样接收关注栏目的更新？')).toBeFocused();
  await expect(page.getByRole('link', { name: '登录并设置订阅' })).toBeVisible();
});
