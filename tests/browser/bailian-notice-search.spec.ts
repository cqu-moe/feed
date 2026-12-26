import { expect, installReadingRoutes, test } from './fixtures';

const sources = [
  { id: 'academic', siteId: 'university', siteName: '重庆大学', name: '教务处通知', url: 'https://example.edu/', lastRunAt: null, articleCount: 1 },
  { id: 'youth', siteId: 'university', siteName: '重庆大学', name: '团委通知', url: 'https://youth.example.edu/', lastRunAt: null, articleCount: 1 },
  { id: 'library', siteId: 'library', siteName: '图书馆', name: '馆务公告', url: 'https://library.example.edu/', lastRunAt: null, articleCount: 1 },
];

test('related search commits combined filters once and separates failure from recovery', async ({ page }) => {
  await installReadingRoutes(page, { sources });
  let articlesStatus = 200;
  const articleRequests: string[] = [];
  await page.route('**/api/articles?*', async route => {
    const url = new URL(route.request().url());
    if (url.pathname !== '/api/articles') return route.fallback();
    articleRequests.push(url.pathname + url.search);
    if (articlesStatus !== 200) {
      return route.fulfill({ status: articlesStatus, json: { error: '检索服务暂时不可用' } });
    }
    return route.fulfill({
      json: {
        articles: [{
          id: 'related-notice',
          title: '关于补考安排的通知',
          sourceId: 'academic',
          sourceName: '教务处通知',
          url: 'https://example.edu/make-up-exam',
          publishedAt: '2026-10-28',
          capturedAt: null,
          status: 'complete',
          attachmentCount: 1,
          excerpt: '符合条件的同学可在下一学期初申请补考。',
          match: { label: '附件：补考安排.pdf', href: '/reader/related-notice/attachment-1.pdf?page=2' },
        }],
        total: 1,
        page: 1,
        pageSize: 20,
        searchKind: 'related',
      },
    });
  });

  await page.goto('/');
  const searchBox = page.getByRole('searchbox', { name: '搜索通知' });
  await searchBox.fill('挂科以后还能怎么参加考试');
  await page.getByRole('button', { name: '全部来源' }).click();
  await page.getByRole('button', { name: '展开重庆大学' }).click();
  await page.getByRole('checkbox', { name: '教务处通知' }).check();
  await page.getByRole('tab', { name: '发布日期' }).click();
  await page.getByLabel('发布开始日期').fill('2026-10-01');
  await page.getByLabel('发布结束日期').fill('2026-10-31');
  expect(articleRequests).toEqual([]);
  await page.getByRole('button', { name: '应用筛选' }).click();
  await expect(page.getByText('相关通知 1 条')).toBeVisible();

  expect(articleRequests).toEqual([
    '/api/articles?q=%E6%8C%82%E7%A7%91%E4%BB%A5%E5%90%8E%E8%BF%98%E8%83%BD%E6%80%8E%E4%B9%88%E5%8F%82%E5%8A%A0%E8%80%83%E8%AF%95&site=university&source=academic&from=2026-10-01&to=2026-10-31',
  ]);
  await expect(page.getByText('符合条件的同学可在下一学期初申请补考。')).toBeVisible();
  await expect(page.getByRole('link', { name: '附件：补考安排.pdf' })).toHaveAttribute(
    'href',
    '/reader/related-notice/attachment-1.pdf?page=2',
  );
  await expect(page.locator('.notice-pagination')).toHaveCount(0);

  await page.getByRole('button', { name: '搜索', exact: true }).click();
  await searchBox.pressSequentially('不会触发请求', { delay: 20 });
  await expect(page.getByText('相关通知 1 条')).toBeVisible();
  expect(articleRequests).toHaveLength(1);

  articlesStatus = 503;
  await searchBox.fill('缓考');
  await page.getByRole('button', { name: '搜索', exact: true }).click();
  await expect(page.getByRole('button', { name: '重新加载', exact: true })).toBeVisible();
  await expect(page.getByRole('link', { name: '关于补考安排的通知', exact: true })).toHaveCount(0);
  await expect(page.getByRole('searchbox', { name: '搜索通知' })).toHaveValue('缓考');

  articlesStatus = 200;
  await page.getByRole('button', { name: '重新加载', exact: true }).click();
  await expect(page.getByText('相关通知 1 条')).toBeVisible();
});

test('a source-only notice URL keeps its committed source', async ({ page }) => {
  const requests: string[] = [];
  await installReadingRoutes(page);
  await page.route('**/api/articles?*', async route => {
    const url = new URL(route.request().url());
    if (url.pathname !== '/api/articles') return route.fallback();
    requests.push(url.pathname + url.search);
    return route.fulfill({ json: { articles: [], total: 0, page: 1, pageSize: 20 } });
  });

  await page.goto('/?source=academic');
  await expect(page.getByRole('button', { name: '教务处' })).toBeVisible();
  await page.getByRole('button', { name: '搜索', exact: true }).click();
  expect(requests).toEqual(['/api/articles?source=academic']);
});

test('related-card links only accept safe same-origin reader destinations', async ({ page }) => {
  await installReadingRoutes(page);
  await page.route('**/api/articles?*', route => route.fulfill({
    json: {
      articles: [
        {
          id: 'safe-link',
          title: '安全匹配通知',
          sourceId: 'academic',
          sourceName: '教务处',
          url: 'https://example.edu/safe',
          publishedAt: null,
          capturedAt: null,
          status: 'complete',
          attachmentCount: 0,
          excerpt: '安全命中片段',
          match: { label: '安全附件', href: '/reader/safe-link/attachment.pdf?page=3' },
        },
        {
          id: 'unsafe-link',
          title: '外部链接通知',
          sourceId: 'academic',
          sourceName: '教务处',
          url: 'https://example.edu/unsafe',
          publishedAt: null,
          capturedAt: null,
          status: 'complete',
          attachmentCount: 0,
          excerpt: '外部命中片段',
          match: { label: '外部附件', href: 'https://evil.example/reader/attachment.pdf' },
        },
      ],
      total: 2,
      page: 1,
      pageSize: 20,
      searchKind: 'related',
    },
  }));

  await page.goto('/?q=命中');
  await expect(page.getByText('安全命中片段')).toBeVisible();
  await expect(page.getByText('外部命中片段')).toBeVisible();
  await expect(page.getByRole('link', { name: '安全附件' })).toHaveAttribute(
    'href',
    '/reader/safe-link/attachment.pdf?page=3',
  );
  await expect(page.getByRole('link', { name: '外部附件' })).toHaveCount(0);
  await expect(page.getByText('外部附件')).toBeVisible();
});

test('cross-site selection, draft cancellation, removal and browser history preserve filters', async ({ page }) => {
  await installReadingRoutes(page, { sources });
  let sessions = 0;
  const queries: string[] = [];
  page.on('request', request => {
    const url = new URL(request.url());
    if (url.pathname === '/api/session') sessions++;
    if (url.pathname === '/api/articles') queries.push(url.search);
  });
  await page.goto('/');
  const trigger = page.getByRole('button', { name: '全部来源' });
  await trigger.click();
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('button', { name: '展开重庆大学' }).click();
  await dialog.getByRole('checkbox', { name: '教务处通知' }).check();
  await expect(dialog.getByRole('checkbox', { name: /重庆大学/ })).toHaveAttribute('aria-checked', 'mixed');
  await dialog.getByRole('searchbox').fill('馆务');
  await dialog.getByRole('checkbox', { name: '馆务公告' }).check();
  await dialog.getByRole('tab', { name: '发布日期' }).click();
  await dialog.getByLabel('发布开始日期').fill('2026-09-01');
  await dialog.getByRole('tab', { name: /站点和栏目/ }).click();
  await expect(dialog.getByRole('searchbox')).toHaveValue('馆务');
  await dialog.getByRole('button', { name: '应用筛选' }).click();
  const combined = '?source=academic&source=library&from=2026-09-01';
  await expect.poll(() => queries).toEqual(['', combined]);
  const applied = page.getByRole('button', { name: '2 个站点 · 2 个栏目' });
  await expect(applied).toBeFocused();
  await applied.click();
  await dialog.getByRole('button', { name: '清空来源' }).click();
  await page.keyboard.press('Escape');
  await expect(applied).toBeFocused();
  expect(new URL(page.url()).search).toBe(combined);
  await page.getByRole('button', { name: '移除图书馆' }).click();
  await expect(page.getByRole('button', { name: '教务处通知' })).toBeVisible();
  await expect.poll(() => queries.at(-1)).toBe('?site=university&source=academic&from=2026-09-01');
  await page.goBack();
  await expect(applied).toBeVisible();
  await expect.poll(() => queries.at(-1)).toBe(combined);
  await page.goForward();
  await expect(page.getByRole('button', { name: '教务处通知' })).toBeVisible();
  await page.getByRole('button', { name: '移除日期 2026-09-01 起' }).click();
  await expect.poll(() => queries.at(-1)).toBe('?site=university&source=academic');
  await page.getByRole('button', { name: '清除筛选' }).click();
  await expect(trigger).toBeVisible();
  await expect.poll(() => queries.at(-1)).toBe('');
  expect(sessions).toBe(1);
});

test.describe('mobile notice filters', () => {
  test.use({ hasTouch: true, viewport: { width: 390, height: 844 } });

  // WebKit rounds intersections of centered dialogs by a fraction of a pixel.
  const fullyVisible = { ratio: 0.999 };
  const columns = Array.from({ length: 4 }, (_, site) =>
    Array.from({ length: 9 }, (_, index) => ({
      ...sources[0], id: `s${site}-${index}`, siteId: `s${site}`, siteName: `学院 ${site}`,
      name: `学院 ${site} · 学生工作 · 通知公告 ${index}`,
    }))).flat();
  const query = new URLSearchParams({ q: '学生证补办' });
  for (const column of columns) {
    if (!column.id.endsWith('-0')) query.append('source', column.id);
  }

  test('the tree scrolls on its own and both tabs keep their actions on screen', async ({ page }) => {
    await installReadingRoutes(page, { sources: columns });
    await page.goto('/?' + query);
    await page.getByRole('button', { name: /32 个栏目/ }).tap();
    const dialog = page.getByRole('dialog');
    const tree = dialog.locator('.notice-tree');
    const apply = dialog.getByRole('button', { name: '应用筛选' });
    await expect(tree.getByRole('checkbox')).toHaveCount(40);
    for (const [width, height] of [[390, 844], [844, 390], [568, 320], [320, 568]]) {
      await page.setViewportSize({ width, height });
      // A tap auto-scrolls. Check the scroll owner and the visible footer first.
      await expect.poll(() => dialog.evaluate(el => el.scrollHeight - el.clientHeight)).toBe(0);
      await expect(apply).toBeInViewport(fullyVisible);
      await expect(dialog.getByRole('button', { name: '清空来源' })).toBeInViewport(fullyVisible);
      await tree.evaluate(el => { el.scrollTop = el.scrollHeight; });
      await expect(tree.getByRole('checkbox').last()).toBeInViewport(fullyVisible);
      await expect(dialog.getByRole('searchbox')).toBeInViewport(fullyVisible);
      await dialog.getByRole('tab', { name: /发布日期/ }).tap();
      await expect(apply).toBeInViewport(fullyVisible);
      await dialog.getByRole('tab', { name: /站点和栏目/ }).tap();
    }
    // With the browser chrome taking up most of the height, the search field
    // and the tree share the scrolling panel. The actions still stay outside.
    await page.setViewportSize({ width: 690, height: 248 });
    await tree.getByRole('checkbox').last().scrollIntoViewIfNeeded();
    await expect(tree.getByRole('checkbox').last()).toBeInViewport(fullyVisible);
    await expect(apply).toBeInViewport(fullyVisible);
    await apply.tap();
    await expect(dialog).toBeHidden();
    expect(new URL(page.url()).searchParams.getAll('source')).toEqual(query.getAll('source'));
  });

  test('a large selection leaves room for the first result and can be edited by site', async ({ page }) => {
    const { detail } = await installReadingRoutes(page, { sources: columns });
    await page.goto('/?' + query);
    const summary = page.getByRole('button', { name: '4 个站点 · 32 个栏目' });
    for (const width of [320, 390, 416]) {
      await page.setViewportSize({ width, height: 568 });
      await expect(summary).toBeVisible();
      await expect(page.getByRole('button', { name: /^移除学院/ })).toHaveCount(0);
      await expect(page.getByRole('link', { name: detail.article.title })).toBeInViewport(fullyVisible);
      const labels = page.locator('.notice-filter-trigger > span');
      await expect(labels).toHaveCount(2);
      expect(await labels.evaluateAll(nodes => nodes.every(el => el.scrollWidth <= el.clientWidth))).toBe(true);
    }
    await summary.tap();
    const dialog = page.getByRole('dialog');
    await dialog.getByRole('searchbox').fill('学院 3');
    await dialog.getByRole('checkbox', { name: '学院 3 · 学生工作 · 通知公告 1' }).uncheck();
    await dialog.getByRole('button', { name: '应用筛选' }).tap();
    await expect(page.getByRole('button', { name: '4 个站点 · 31 个栏目' })).toBeVisible();
    expect(new URL(page.url()).searchParams.getAll('source')).toEqual(
      query.getAll('source').filter(id => id !== 's3-1'));
    await page.goBack();
    await expect(summary).toBeVisible();
  });
});

test('whole sites, partial matches and inclusive date presets on a narrow screen', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 640 });
  await page.clock.setFixedTime(new Date('2026-01-01T16:05:00Z'));
  await installReadingRoutes(page, { sources });
  await page.goto('/');
  await page.getByRole('button', { name: '全部来源' }).click();
  const dialog = page.getByRole('dialog');
  const site = dialog.getByRole('checkbox', { name: /重庆大学/ });
  await dialog.getByRole('searchbox').fill('教务');
  await site.check();
  await dialog.getByRole('searchbox').clear();
  await expect(site).toHaveAttribute('aria-checked', 'mixed');
  await site.click();
  await expect(site).toBeChecked();
  await dialog.getByRole('tab', { name: '发布日期' }).click();
  const from = dialog.getByLabel('发布开始日期');
  const to = dialog.getByLabel('发布结束日期');
  await from.fill('2026-01-02');
  await to.fill('2025-12-30');
  await dialog.getByRole('button', { name: '应用筛选' }).click();
  await expect(dialog.getByRole('alert')).toContainText('结束日期不能早于开始日期');
  await expect(to).toBeFocused();
  expect(new URL(page.url()).search).toBe('');
  await dialog.getByRole('button', { name: '近 7 天' }).click();
  await expect(from).toHaveValue('2025-12-27');
  await expect(to).toHaveValue('2026-01-02');
  await expect(dialog.getByRole('alert')).toHaveCount(0);
  await dialog.getByRole('button', { name: '应用筛选' }).click();
  await expect(page).toHaveURL(/\?site=university&from=2025-12-27&to=2026-01-02$/);
  await expect(page.getByRole('button', { name: '近 7 天' })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
});

test('refresh keeps a visible result until the new response, then presents empty results', async ({ page }) => {
  const { detail } = await installReadingRoutes(page, { sources });
  let finish!: () => void;
  const pending = new Promise<void>(resolve => { finish = resolve; });
  await page.route('**/api/articles?*', async route => {
    await pending;
    await route.fulfill({ json: { articles: [], total: 0, page: 1, pageSize: 20 } });
  });
  await page.goto('/');
  const title = page.getByRole('link', { name: detail.article.title });
  await expect(title).toBeVisible();
  await page.getByRole('searchbox', { name: '搜索通知' }).fill('未发布的通知');
  await page.getByRole('button', { name: '搜索', exact: true }).click();
  try {
    await expect(page.getByText('正在更新…')).toBeVisible();
    await expect(title).toBeVisible();
    await expect(title).toHaveAttribute('aria-disabled', 'true');
    const detailRequests: string[] = [];
    page.on('request', request => {
      if (new URL(request.url()).pathname === `/api/articles/${detail.article.id}`) {
        detailRequests.push(request.url());
      }
    });
    // Locator.click waits for aria-disabled to clear. Send a real click now,
    // while the replacement response is intentionally held back.
    const box = (await title.boundingBox())!;
    await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
    await title.focus();
    await page.keyboard.press('Enter');
    await expect(page).toHaveURL(/q=%E6%9C%AA%E5%8F%91%E5%B8%83%E7%9A%84%E9%80%9A%E7%9F%A5/);
    expect(detailRequests).toEqual([]);
  } finally { finish(); }
  await expect(page.getByText('没有找到匹配通知')).toBeVisible();
  await expect(title).toHaveCount(0);
  await page.getByRole('button', { name: '清除筛选' }).click();
  await expect(title).toBeVisible();
});

test('removing result tags preserves an unsubmitted search draft', async ({ page }) => {
  const { detail } = await installReadingRoutes(page, { sources });
  const requests: string[] = [];
  await page.route('**/api/articles?*', async route => {
    const url = new URL(route.request().url());
    if (url.pathname !== '/api/articles') return route.fallback();
    requests.push(url.search);
    await route.fulfill({
      json: { articles: [detail.article], total: 1, page: 1, pageSize: 20 },
    });
  });

  await page.goto('/?q=已提交&source=academic&source=library&from=2026-09-01');
  const searchBox = page.getByRole('searchbox', { name: '搜索通知' });
  await expect(page.getByRole('link', { name: detail.article.title })).toBeVisible();
  await searchBox.fill('尚未提交的新词');

  await page.getByRole('button', { name: '移除日期 2026-09-01 起' }).click();
  await expect(page).toHaveURL(/q=%E5%B7%B2%E6%8F%90%E4%BA%A4&source=academic&source=library$/);
  await expect(searchBox).toHaveValue('尚未提交的新词');
  await page.getByRole('button', { name: '移除教务处通知' }).click();
  await expect(page).toHaveURL(/q=%E5%B7%B2%E6%8F%90%E4%BA%A4&site=library$/);
  await expect(searchBox).toHaveValue('尚未提交的新词');
  await expect.poll(() => requests.at(-1)).toBe('?q=%E5%B7%B2%E6%8F%90%E4%BA%A4&site=library');

  await page.getByRole('button', { name: '搜索', exact: true }).click();
  await expect(page).toHaveURL(/q=%E5%B0%9A%E6%9C%AA%E6%8F%90%E4%BA%A4%E7%9A%84%E6%96%B0%E8%AF%8D&site=library$/);
  await expect(searchBox).toHaveValue('尚未提交的新词');
  await page.goBack();
  await expect(page).toHaveURL(/q=%E5%B7%B2%E6%8F%90%E4%BA%A4&site=library$/);
  await expect(searchBox).toHaveValue('已提交');
  await page.goForward();
  await expect(searchBox).toHaveValue('尚未提交的新词');
});
