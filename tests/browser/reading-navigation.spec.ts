import { test, expect, articleId, installReadingRoutes } from './fixtures';

test('a combined first page and detail avoid duplicate reads and are not reused on Back', async ({ page }) => {
  const { detail } = await installReadingRoutes(page);
  const requests: string[] = [];
  page.on('request', request => {
    const url = new URL(request.url());
    if (url.pathname.startsWith('/api/')) requests.push(url.pathname + url.search);
  });
  const session = { authenticated: true, entitled: true, admin: false, user: { id: 'reader' } };
  let homeTitle = '首屏通知';
  await page.route('**/api/session?view=home', route => route.fulfill({ json: {
    ...session, home: {
      articles: [{ ...detail.article, title: homeTitle }], total: 1, page: 1, pageSize: 20,
      sources: [{ id: 'academic', siteId: 'university', name: '教务处', url: 'https://example.edu/', lastRunAt: null, articleCount: 1 }],
    },
  } }));
  await page.route('**/api/session', route => route.fulfill({ json: {
    ...session, account: {
      status: 'available', access: true, subscriptionLimit: { kind: 'limited', value: 7 },
      email: { status: 'verified', address: 'reader@example.test' },
    },
  } }));
  await page.route(`**/api/articles/${articleId}`, route => route.fulfill({ json: {
    ...detail, revisions: [detail.revision],
  } }));
  await page.goto('/');
  await page.getByRole('link', { name: '首屏通知' }).click();
  await expect(page.getByRole('heading', { level: 1, name: detail.article.title })).toBeVisible();
  await page.getByRole('button', { name: '历史版本' }).click();
  await expect(page.locator('.feed-history-list li')).toHaveCount(1);
  expect(requests.splice(0)).toEqual(['/api/session?view=home', `/api/articles/${articleId}`]);
  homeTitle = '返回后更新的通知';
  await page.goBack();
  await expect(page.getByRole('link', { name: homeTitle, exact: true })).toBeFocused();
  expect(requests.splice(0)).toEqual(['/api/session?view=home']);
  homeTitle = '点击首页后更新的通知';
  await page.locator('.feed-brand').first().click();
  await expect(page.getByRole('link', { name: homeTitle, exact: true })).toBeVisible();
  expect(requests.splice(0)).toEqual(['/api/session?view=home']);
  session.entitled = false;
  await page.locator('.feed-brand').first().click();
  await expect(page.getByRole('heading', { name: '没有访问权限' })).toBeVisible();
  await expect(page.locator('.notice-row')).toHaveCount(0);
  expect(requests.splice(0)).toEqual(['/api/session?view=home']);
  session.entitled = true;
  await page.getByRole('link', { name: '账户', exact: true }).click();
  await expect(page.getByText('reader@example.test')).toBeVisible();
  expect(requests).toEqual(['/api/session']);
});

test('after expiry the account navigation remains the sign-in target', async ({ page }) => {
  await installReadingRoutes(page);
  await page.goto('/');
  await expect(page.locator('.notice-row')).toHaveCount(1);
  await page.route('**/api/session', route => route.fulfill({ json: { authenticated: false, entitled: false } }));
  await page.getByRole('link', { name: '账户', exact: true }).click();
  await expect(page).toHaveURL('/login?next=%2Faccount');
  await expect(page.getByRole('link', { name: '登录并开始阅读', exact: true }))
    .toHaveAttribute('href', '/auth/login?next=%2Faccount');
});

test.describe('touch search results', () => {
  test.use({ hasTouch: true, viewport: { width: 390, height: 844 } });

  test('the title and PDF hit have separate 44px targets all the way to their edges', async ({ page }) => {
    const { detail } = await installReadingRoutes(page, { kind: 'pdf' });
    const match = { label: '通知原件 · 第 2 页', href: `/reader/${articleId}/attachment-1.pdf?page=2` };
    await page.route('**/api/articles?*', route => route.fulfill({
      json: { articles: [{ ...detail.article, title: '考试通知', match }], total: 1, page: 1, pageSize: 20, searchKind: 'related' },
    }));
    await page.goto('/?q=考试');
    const title = page.getByRole('link', { name: '考试通知', exact: true });
    const pdf = page.getByRole('link', { name: match.label });
    await expect(pdf).toBeVisible();
    await page.evaluate(() => document.fonts.ready);
    for (const link of [title, pdf]) {
      const hit = await link.evaluate(el => {
        const box = el.getBoundingClientRect();
        const at = (y: number) => document.elementFromPoint(box.left + 20, y)?.closest('a') === el;
        return { width: box.width, height: box.height, top: at(box.top + 1), bottom: at(box.bottom - 1) };
      });
      expect(hit.width).toBeGreaterThanOrEqual(44);
      expect(hit.height).toBeGreaterThanOrEqual(44);
      expect(hit.top && hit.bottom).toBe(true);
    }
    const box = (await title.boundingBox())!;
    expect(box.y + box.height).toBeLessThanOrEqual((await pdf.boundingBox())!.y);
    await title.tap({ position: { x: 20, y: box.height - 2 } });
    await expect(page).toHaveURL(`/articles/${articleId}`);
    await page.goBack();
    await pdf.tap({ position: { x: 20, y: 2 } });
    await expect(page).toHaveURL(match.href);
    await expect(page.getByText('2 / 2')).toBeVisible();
  });
});

test('Chinese search opens the reading route and browser Back restores the search', async ({ page }) => {
  const { detail } = await installReadingRoutes(page);
  await page.goto('/');
  await expect(page).toHaveTitle('重大通知存档 · CQU Feed');
  await page.getByRole('searchbox', { name: '搜索通知' }).fill('优异生');
  const response = page.waitForResponse(value => {
    const url = new URL(value.url());
    return url.pathname === '/api/articles' && url.searchParams.get('q') === '优异生';
  });
  await page.getByRole('button', { name: '搜索', exact: true }).click();
  await response;
  await page.getByRole('link', { name: detail.article.title, exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`/articles/${articleId}$`));
  await expect(page.getByRole('heading', { level: 1, name: detail.article.title })).toBeVisible();
  await expect(page).toHaveTitle(`${detail.article.title} · CQU Feed`);
  await expect(page.getByText('请根据学校要求开展优异生培养工作。')).toBeVisible();
  await page.goBack();
  await expect(page).toHaveTitle('重大通知存档 · CQU Feed');
  await expect(page.getByRole('searchbox', { name: '搜索通知' })).toHaveValue('优异生');
  await expect(page.getByRole('link', { name: detail.article.title, exact: true })).toBeVisible();
});

test('a Youth Learning listing opens the original without archive controls', async ({ page }) => {
  const { detail } = await installReadingRoutes(page);
  const original = 'https://mp.weixin.qq.com/s/listed-article';
  await page.route(`**/api/articles/${articleId}`, route => route.fulfill({ json: {
    article: { ...detail.article, status: 'linked', url: original, bodyText: '', capturedAt: null },
    attachments: [],
  } }));
  await page.goto(`/articles/${articleId}`);
  await expect(page.getByRole('link', { name: '阅读微信公众号原文' })).toHaveAttribute('href', original);
  await expect(page.getByRole('button', { name: '历史版本' })).toHaveCount(0);
  await expect(page.getByRole('link', { name: '返回通知列表' })).toBeVisible();
});

for (const [status, title] of [
  [401, '登录已过期'],
  [403, '这篇通知暂时无法访问'],
  [404, '未找到这篇通知'],
] as const) {
  test(`a detail response of ${status} exposes no notice content or files`, async ({ page }) => {
    const { detail } = await installReadingRoutes(page, { kind: 'pdf', detailStatus: status });
    const fileRequests: string[] = [];
    page.on('request', request => {
      if (new URL(request.url()).pathname.includes('/files/')) fileRequests.push(request.url());
    });
    await page.goto(`/articles/${articleId}`);
    await expect(page.getByRole('heading', { name: title, exact: true })).toBeVisible();
    await expect(page).toHaveTitle(`${title} · CQU Feed`);
    await expect(page.getByRole('heading', { name: detail.article.title, exact: true })).toHaveCount(0);
    await expect(page.getByText('请根据学校要求开展优异生培养工作。')).toHaveCount(0);
    await expect(page.getByRole('link', { name: /通知原件|网页快照|优异生申请表/ })).toHaveCount(0);
    expect(fileRequests).toEqual([]);
  });
}

test('a failed detail request can recover without treating the error as notice content', async ({ page }) => {
  const { detail } = await installReadingRoutes(page, { detailStatus: 500 });
  await page.goto(`/articles/${articleId}`);
  await expect(page.getByRole('heading', { name: '暂时无法加载通知' })).toBeVisible();
  await expect(page.getByRole('heading', { name: detail.article.title })).toHaveCount(0);
  await page.route(`**/api/articles/${articleId}`, route => route.fulfill({ json: detail }));
  await page.getByRole('button', { name: '重新加载', exact: true }).click();
  await expect(page.getByRole('heading', { level: 1, name: detail.article.title })).toBeVisible();
  await expect(page.getByText('请根据学校要求开展优异生培养工作。')).toBeVisible();
});

test('return link restores the selected row, filters, page and reading position', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  const { detail } = await installReadingRoutes(page);
  const articles = Array.from({ length: 20 }, (_, index) => index === 12 ? detail.article : {
    ...detail.article, id: String(index + 1).padStart(24, '0'), title: '教务处通知 ' + (index + 1),
  });
  await page.route('**/api/articles?*', route => route.fulfill({
    json: { articles, total: 42, page: 2, pageSize: 20 },
  }));
  await page.goto('/?source=academic&from=2026-09-01&page=2');
  const title = page.getByRole('link', { name: detail.article.title });
  await expect(title).toBeVisible();
  const listUrl = page.url();
  const visibleRows = await page.locator('.notice-row').evaluateAll(rows =>
    rows.filter(row => row.getBoundingClientRect().bottom <= innerHeight).length);
  expect(visibleRows).toBeGreaterThanOrEqual(7);
  const targetTop = await title.evaluate(link => {
    link.scrollIntoView({ block: 'center' });
    return link.getBoundingClientRect().top;
  });
  await title.click();
  await expect(page.getByText('请根据学校要求开展优异生培养工作。')).toBeVisible();
  const content = await page.locator('.feed-reading-body').boundingBox();
  expect(content!.y).toBeLessThan(350);
  expect(content!.width).toBeGreaterThan(960);
  await page.getByRole('button', { name: '历史版本' }).click();
  await page.getByRole('button', { name: /查看版本/ }).last().click();
  await expect(page.getByText(/正在阅读 .+ 的历史版本/)).toBeVisible();
  const back = page.getByRole('link', { name: '返回通知列表' });
  await expect(back).toHaveAttribute('href', '/?source=academic&from=2026-09-01&page=2');
  await back.click();
  await expect(page).toHaveURL(listUrl);
  await expect(page.getByText(/正在阅读 .+ 的历史版本/)).toHaveCount(0);
  await expect(title).toBeFocused();
  await expect(page.getByText('第 2 / 3 页')).toBeVisible();
  await expect.poll(async () => Math.abs((await title.boundingBox())!.y - targetTop)).toBeLessThan(2);
  await title.click();
  await expect(page.getByText('请根据学校要求开展优异生培养工作。')).toBeVisible();
  await page.goBack();
  await expect(page).toHaveURL(listUrl);
  await expect(title).toBeFocused();
  await expect.poll(async () => Math.abs((await title.boundingBox())!.y - targetTop)).toBeLessThan(2);
  await page.goForward();
  await expect(page.getByRole('heading', { level: 1, name: detail.article.title })).toBeVisible();
  await page.goBack();
  await expect(title).toBeFocused();
  await expect.poll(async () => Math.abs((await title.boundingBox())!.y - targetTop)).toBeLessThan(2);
});

test('a PDF search hit restores the fifteenth row after Back and Forward', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 820 });
  const { detail } = await installReadingRoutes(page, { kind: 'pdf' });
  const readerHref = `/reader/${articleId}/attachment-1.pdf?page=2`;
  const articles = Array.from({ length: 20 }, (_, index) => index === 14 ? {
    ...detail.article,
    match: { label: '附件：优异生通知原件.pdf', href: readerHref },
  } : {
    ...detail.article,
    id: String(index + 1).padStart(24, '0'),
    title: '教务处通知 ' + (index + 1),
  });
  await page.route('**/api/articles?*', route => route.fulfill({
    json: { articles, total: 20, page: 1, pageSize: 20, searchKind: 'related' },
  }));

  await page.goto('/?q=优异生');
  const readerHit = page.getByRole('link', { name: '附件：优异生通知原件.pdf' });
  await expect(readerHit).toBeVisible();
  const targetTop = await readerHit.evaluate(link => {
    link.scrollIntoView({ block: 'center' });
    return link.getBoundingClientRect().top;
  });
  expect(await page.evaluate(() => scrollY)).toBeGreaterThan(500);
  const listUrl = page.url();

  await readerHit.click();
  await expect(page).toHaveURL(new RegExp(`/reader/${articleId}/attachment-1\\.pdf\\?page=2$`));
  await expect(page.getByText('2 / 2')).toBeVisible();
  await page.goBack();
  await expect(page).toHaveURL(listUrl);
  await expect(readerHit).toBeFocused();
  await expect.poll(async () => Math.abs((await readerHit.boundingBox())!.y - targetTop)).toBeLessThan(2);

  await page.goForward();
  await expect(page.getByText('2 / 2')).toBeVisible();
  await page.goBack();
  await expect(readerHit).toBeFocused();
  await expect.poll(async () => Math.abs((await readerHit.boundingBox())!.y - targetTop)).toBeLessThan(2);
});

test('a late PDF response cannot cancel Back while the list session is being checked', async ({ page }) => {
  const { detail } = await installReadingRoutes(page, { kind: 'pdf' });
  const match = { label: '原件第 2 页', href: `/reader/${articleId}/attachment-1.pdf?page=2` };
  await page.route('**/api/articles?*', route => route.fulfill({
    json: { articles: [{ ...detail.article, match }], total: 1, page: 1, pageSize: 20, searchKind: 'related' },
  }));
  let releaseFile!: () => void;
  let releaseList!: () => void;
  const file = new Promise<void>(resolve => { releaseFile = resolve; });
  const list = new Promise<void>(resolve => { releaseList = resolve; });
  await page.route('**/api/files/**', async route => { await file; await route.fallback(); });
  await page.goto('/?q=材料');
  const listUrl = page.url();
  const hit = page.getByRole('link', { name: match.label });
  const pendingPdf = page.waitForRequest('**/api/files/**');
  await hit.click();
  await pendingPdf;
  await page.route('**/api/session', async route => { await list; await route.fallback(); });
  try {
    const rechecking = page.waitForRequest('**/api/session');
    await page.goBack();
    await rechecking;
    releaseFile();
    await expect(page.getByText('PDF PAGE 2', { exact: true })).toBeVisible();
    await expect(page).toHaveURL(listUrl);
  } finally {
    releaseFile();
    releaseList();
  }
  await expect(hit).toBeFocused();
  await expect(page).toHaveURL(listUrl);
});
