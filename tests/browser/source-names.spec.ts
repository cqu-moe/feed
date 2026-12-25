import { expect, installReadingRoutes, test } from './fixtures';
import type { Source } from '../../src/api';
import { createSourceCatalog } from '../../src/source-catalog';

const duplicateSources = [
  { id: 'a-notice', siteId: 'site-a', siteName: '学院 A', name: '学院 A · 通知公告', url: 'https://a.example.edu/', lastRunAt: null, articleCount: 1 },
  { id: 'a-other', siteId: 'site-a', siteName: '学院 A', name: '其它', url: 'https://a.example.edu/', lastRunAt: null, articleCount: 1 },
  { id: 'b-notice', siteId: 'site-b', siteName: '学院 B', name: '通知公告', url: 'https://b.example.edu/', lastRunAt: null, articleCount: 1 },
  { id: 'b-other', siteId: 'site-b', siteName: '学院 B', name: '其它', url: 'https://b.example.edu/', lastRunAt: null, articleCount: 1 },
] satisfies Source[];

test('source catalog resolves each origin by id and normalizes legacy prefixed names', () => {
  const catalog = createSourceCatalog(duplicateSources);

  expect(catalog.getOrigin('a-notice', '学院 B · 通知公告')).toEqual({ site: '学院 A', column: '通知公告' });
  expect(catalog.getOrigin('b-notice', '学院 A · 通知公告')).toEqual({ site: '学院 B', column: '通知公告' });
  expect(catalog.getOrigin('missing', '旧站点 · 旧栏目 · 补充')).toEqual({ site: '旧站点', column: '旧栏目 · 补充' });
  expect(catalog.getOrigin('missing', '无站点栏目')).toEqual({ site: '无站点栏目', column: '' });
  expect(catalog.sites.flatMap(site => site.items).map(item => item.label)).toEqual([
    '学院 A · 通知公告',
    '学院 A · 其它',
    '学院 B · 通知公告',
    '学院 B · 其它',
  ]);

  const unique = createSourceCatalog([{ ...duplicateSources[0], id: 'unique', siteId: 'unique-site', siteName: '独立站点', name: '独立站点 · 唯一栏目' }]);
  expect(unique.sites[0].items[0].label).toBe('唯一栏目');
  expect(unique.getFilterLabel('unique')).toBe('独立站点 · 唯一栏目');
});

test('duplicate column names stay distinguishable in filters, summaries, tags and the directory', async ({ page }) => {
  const { detail } = await installReadingRoutes(page, { sources: duplicateSources });
  const articles = ['a-notice', 'b-notice'].map((sourceId, index) => ({
    ...detail.article, id: String(index + 1).padStart(24, '0'), sourceId, sourceName: '通知公告',
  }));
  await page.route('**/api/articles', route => route.fulfill({
    json: { articles, total: articles.length, page: 1, pageSize: 20 },
  }));

  await page.goto('/');
  const origins = page.locator('.notice-origin');
  await expect(origins.nth(0).locator('span')).toHaveText(['学院 A', '通知公告']);
  await expect(origins.nth(1).locator('span')).toHaveText(['学院 B', '通知公告']);
  await page.getByRole('button', { name: '全部来源' }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByRole('searchbox').fill('通知公告');
  await expect(dialog.getByRole('checkbox', { name: '学院 A · 通知公告', exact: true })).toBeVisible();
  await expect(dialog.getByRole('checkbox', { name: '学院 B · 通知公告', exact: true })).toBeVisible();
  await dialog.getByRole('checkbox', { name: '学院 A · 通知公告', exact: true }).check();
  await dialog.getByRole('button', { name: '应用筛选' }).click();
  await expect(page.getByRole('button', { name: '学院 A · 通知公告', exact: true })).toBeVisible();

  await page.getByRole('button', { name: '学院 A · 通知公告', exact: true }).click();
  await dialog.getByRole('searchbox').fill('通知公告');
  await dialog.getByRole('checkbox', { name: '学院 B · 通知公告', exact: true }).check();
  await dialog.getByRole('button', { name: '应用筛选' }).click();
  await expect(page.getByRole('button', { name: '移除学院 A · 通知公告', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: '移除学院 B · 通知公告', exact: true })).toBeVisible();
  await page.getByRole('button', { name: '移除学院 A · 通知公告', exact: true }).click();
  await expect(page.getByRole('button', { name: '学院 B · 通知公告', exact: true })).toBeVisible();

  await page.goto('/sources');
  await page.locator('.directory-site > summary').nth(0).click();
  await page.locator('.directory-site > summary').nth(1).click();
  await expect(page.locator('.directory-column > summary').filter({ hasText: '学院 A · 通知公告' })).toBeVisible();
  await expect(page.locator('.directory-column > summary').filter({ hasText: '学院 B · 通知公告' })).toBeVisible();
  await expect(page.locator('.directory-column > summary').filter({ hasText: '学院 A · 其它' })).toBeVisible();
  await expect(page.locator('.directory-column > summary').filter({ hasText: '学院 B · 其它' })).toBeVisible();
});
