// Run against locally built Feed + pinned Auth Workers and the E2E reading archive.
// Never targets a remote account. Keep the synthetic login state in memory only.
import { strict as assert } from 'node:assert';
import { randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { chromium } from '@playwright/test';
import { setFeedEntitlements, startFeedRuntime } from './runtime.mjs';

const authDir = resolve(process.env.FEED_E2E_AUTH_CHECKOUT || '.e2e/auth-checkout');
const buildDir = resolve(process.argv[2] ?? '.e2e/bundles');
const rounds = Number(process.argv[3] ?? 5);
assert(Number.isInteger(rounds) && rounds > 0);
const { prepareAccount } = await import(join(authDir, 'e2e/prepare-account.mjs'));
const { TURNSTILE_SCRIPT_URL, fulfillTurnstileFixture } = await import(join(authDir, 'e2e/turnstile.mjs'));
const network = { offline: false, latency: 150, downloadThroughput: 1_000_000, uploadThroughput: 500_000 };
const rate = 4;
const options = { viewport: { width: 1440, height: 900 }, ignoreHTTPSErrors: true };
await mkdir('.e2e', { recursive: true });
const run = await mkdtemp(resolve('.e2e/perf-'));
const runtime = await startFeedRuntime({ buildDir, stateDir: join(run, 'state'), authDir });
const { feedOrigin } = runtime;
const article = '/articles/e2e000000000000000000002';
const pdf = '/reader/e2e000000000000000000003/revisions/e2e000000000000000000023/attachment-1.pdf';
let browser;

async function login(runtime) {
  const { feedOrigin, authOrigin } = runtime;
  const email = 'perf-' + randomBytes(8).toString('hex') + '@example.test';
  const password = 'Perf-' + randomBytes(18).toString('base64url');
  const { userId } = await prepareAccount({ ...runtime, db: runtime.authDb, origin: new URL(authOrigin).origin }, { email, password });
  await setFeedEntitlements(runtime.authDb, userId, { access: true, limit: 3 });
  const context = await browser.newContext(options);
  const page = await context.newPage();
  await page.route('**/*', route => {
    const url = new URL(route.request().url());
    if (url.origin + url.pathname === TURNSTILE_SCRIPT_URL) return fulfillTurnstileFixture(route);
    if (url.origin === feedOrigin || url.origin === new URL(authOrigin).origin) return route.continue();
    return route.abort();
  });
  await page.goto(feedOrigin + '/login');
  await page.getByRole('link', { name: '登录并开始阅读' }).first().click();
  await page.getByLabel('邮箱').fill(email);
  await page.locator('#password').fill(password);
  await page.getByRole('button', { name: '登录', exact: true }).click();
  await page.waitForSelector('.notice-row');
  return context;
}

// Alternate two isolated Worker builds on the same host. The browser here is
// just an authenticated HTTP client. Measure through the last decoded response.
async function compareReads(current, baselineDir) {
  await mkdir(join(run, 'baseline'));
  const baseline = await startFeedRuntime({
    buildDir: resolve(baselineDir), stateDir: join(run, 'baseline', 'state'), authDir,
  });
  try {
    const previous = await login(baseline);
    const pages = [previous.pages()[0], current.pages()[0]];
    const samples = { before: [], after: [] };
    for (let round = 0; round <= rounds; round++) {
      for (const index of round % 2 ? [0, 1] : [1, 0]) {
        const row = await pages[index].evaluate(async ({ article, combined }) => {
          const get = async (path, view) => {
            const response = await fetch(path, { headers: view ? { 'X-Feed-View': view } : {} });
            if (!response.ok) throw new Error(path + ' ' + response.status);
            return response.json();
          };
          const ms = start => +(performance.now() - start).toFixed(2);
          let start = performance.now();
          const session = await get('/api/session');
          const control = ms(start);
          if (!session.entitled || !session.account) throw new Error('Incomplete control session');
          start = performance.now();
          const root = await get(combined ? '/api/session?view=home' : '/api/session');
          const [list, catalog] = combined ? [root.home, root.home]
            : await Promise.all([get('/api/articles'), get('/api/sources')]);
          const home = ms(start);
          start = performance.now();
          const path = '/api' + article;
          const [detail, history] = combined ? [await get(path, 'detail')]
            : await Promise.all([get(path), get(path + '/revisions')]);
          const opened = ms(start);
          if (list.articles.length !== 20 || !catalog.sources.length || !detail.article.bodyText
            || !(history ?? detail).revisions.length) throw new Error('Incomplete reading response');
          return { control, home, detail: opened };
        }, { article, combined: Boolean(index) });
        if (round) samples[index ? 'after' : 'before'].push(row);
      }
    }
    await previous.close();
    return samples;
  } finally {
    await baseline.close();
  }
}

async function apiSamples(context) {
  // No network or CPU emulation for these loopback measurements.
  const page = context.pages()[0];
  return page.evaluate(async article => {
    const samples = {}, timings = {};
    for (let i = 0; i <= 11; i++) {
      for (const [path, view] of [
        ['/api/session'], ['/api/session', 'shell'], ['/api/session?view=home'],
        ['/api/articles'], ['/api/sources'], ['/api/sources', 'catalog'],
        ['/api' + article], ['/api' + article, 'detail'], ['/api' + article + '/revisions'], ['/api/articles?q=网页通知'],
      ]) {
        const start = performance.now();
        const response = await fetch(path, { headers: view ? { 'X-Feed-View': view } : {} });
        const duration = performance.now() - start;
        await response.arrayBuffer();
        if (!response.ok) throw new Error(path + ' ' + response.status);
        if (!i) continue;
        (samples[view || path] ??= []).push(+duration.toFixed(2));
        const timing = response.headers.get('server-timing');
        if (timing) (timings[view || path] ??= []).push(timing);
      }
    }
    return { api: samples, timings };
  }, article);
}

async function sample(storageState) {
  const context = await browser.newContext({ ...options, storageState });
  try {
    const page = await context.newPage();
    const requests = [];
    page.on('request', request => {
      const url = new URL(request.url());
      if (url.pathname.startsWith('/api/')) requests.push(url.pathname + url.search);
    });
    const cdp = await context.newCDPSession(page);
    await cdp.send('Network.enable');
    await cdp.send('Performance.enable');
    await cdp.send('Network.emulateNetworkConditions', network);
    await cdp.send('Emulation.setCPUThrottlingRate', { rate });
    await page.addInitScript(() => {
      window.perf = { tasks: [], cls: 0, lcp: 0 };
      const observe = (type, fn) => new PerformanceObserver(list => list.getEntries().forEach(fn)).observe({ type, buffered: true });
      observe('longtask', e => window.perf.tasks.push({ at: Math.round(e.startTime), ms: e.duration }));
      observe('layout-shift', e => { if (!e.hadRecentInput) window.perf.cls += e.value; });
      observe('largest-contentful-paint', e => { window.perf.lcp = e.startTime; });
      document.addEventListener('click', () => { window.clickStart = performance.now(); }, true);
    });
    const mark = async (kind, selector, clicked = true) => {
      await page.waitForFunction(sel => document.querySelector(sel), selector);
      const result = await page.evaluate(async ({ kind, clicked }) => {
        await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        const start = clicked ? window.clickStart : 0;
        if (!Number.isFinite(start)) throw new Error('Missing interaction start');
        const elapsed = Math.round(performance.now() - start);
        const entries = performance.getEntriesByType('resource').filter(e => e.startTime >= start);
        const js = entries.filter(e => /\.m?js$/.test(new URL(e.name).pathname));
        const waterfall = entries.filter(e => new URL(e.name).origin === location.origin).map(e => ({
          path: new URL(e.name).pathname, start: Math.round(e.startTime - start), duration: Math.round(e.duration),
          transfer: e.transferSize, decoded: e.decodedBodySize, status: e.responseStatus,
        }));
        return { kind, elapsed, requests: entries.length,
          jsBytes: js.reduce((n, e) => n + e.decodedBodySize, 0), jsNetwork: js.filter(e => e.transferSize > 0).length,
          ...(!clicked ? { fcp: performance.getEntriesByName('first-contentful-paint')[0]?.startTime } : {}), waterfall };
      }, { kind, clicked });
      if (kind === 'cold') {
        const { metrics } = await cdp.send('Performance.getMetrics');
        const names = ['TaskDuration', 'ScriptDuration', 'LayoutDuration', 'RecalcStyleDuration'];
        result.cpuMs = Object.fromEntries(metrics.filter(m => names.includes(m.name))
          .map(m => [m.name, Math.round(m.value * 1000)]));
      }
      if (!clicked) {
        // Let buffered paint observations arrive *after* fixing the end time.
        await page.waitForTimeout(150);
        Object.assign(result, await page.evaluate(() => window.perf));
      }
      return { ...result, api: requests.length, apiRequests: requests.splice(0) };
    };
    const results = [];
    await page.goto(feedOrigin + '/');
    results.push(await mark('cold', '.notice-row:nth-child(20)', false));
    await page.locator('a[href="' + article + '"]').click();
    results.push(await mark('detail', '.feed-reading-body'));
    await page.getByRole('link', { name: '返回通知列表' }).click();
    results.push(await mark('return', '.notice-row:nth-child(20)'));
    await page.locator('#notice-query').fill('网页通知');
    await page.getByRole('button', { name: '搜索', exact: true }).click();
    results.push(await mark('search', '.notice-list[aria-busy=false] .notice-hit'));
    assert.equal(await page.locator('.notice-row').count(), 1);
    await page.goto(feedOrigin + '/');
    results.push(await mark('warm', '.notice-row:nth-child(20)', false));
    await page.goto(feedOrigin + pdf);
    results.push(await mark('pdf', '.pdfViewer .page[data-loaded] canvas', false));
    await page.getByText('REAL PDF PAGE ONE', { exact: true }).waitFor();
    return results;
  } finally {
    await context.close();
  }
}

try {
  browser = await chromium.launch({ args: ['--no-proxy-server', '--password-store=basic', '--use-mock-keychain'] });
  const session = await login(runtime);
  const data = { chromium: browser.version() };
  if (process.argv[4]) {
    data.paired = await compareReads(session, process.argv[4]);
  } else {
    Object.assign(data, { network, rate, samples: [] }, await apiSamples(session));
    const storage = await session.storageState();
    await session.close();
    for (let i = 0; i < rounds; i++) {
      const row = await sample(storage);
      data.samples.push(row);
      console.error(i + 1, row.map(e => e.kind + '=' + e.elapsed).join(' '));
    }
  }
  const report = join(run, 'results.json');
  await writeFile(report, JSON.stringify(data, null, 2));
  console.error(report);
} finally {
  await browser?.close();
  await runtime.close();
}
