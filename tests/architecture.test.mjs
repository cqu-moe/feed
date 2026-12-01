import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { build } from 'vite';
import { analyze, toDot } from '../scripts/check-architecture.mjs';

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');

const temporaryRoots = [];
test.after(() => { for (const root of temporaryRoots) rmSync(root, { recursive: true, force: true }); });

function createFixture(files) {
  const root = mkdtempSync(join(tmpdir(), 'feed-architecture-'));
  temporaryRoots.push(root);
  for (const [path, source] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), source);
  }
  return root;
}

const analyzeFixture = files => analyze(createFixture(files));

const edge = (graph, from, to) => graph.edges.find(candidate => candidate.from === from && candidate.to === to);
const violationFor = (graph, to) => graph.layerViolations.find(violation => violation.to === to);
const cleanCrawler = {
  'crawler/worker.mjs': 'export class FeedBrowser {}\n',
  'crawler/article-content.mjs': 'export const articleContent = () => 1;\n',
  'crawler/list-state.mjs': 'export const isEmpty = () => true;\n',
  'crawler/server.mjs': "import { scrape } from './scrape.mjs';\nconsole.log(scrape);\n",
  'crawler/scrape.mjs': "import { openBrowser } from './browser.mjs';\nimport { articleContent } from './article-content.mjs';\nconsole.log(openBrowser, articleContent);\n",
  'crawler/browser.mjs': 'export const openBrowser = () => 1;\n',
};

test('clean layered graph resolves every import form to the expected file', async () => {
  const graph = await analyzeFixture({
    'worker/index.mjs': "export { FeedBrowser } from '../crawler/worker.mjs';\nimport { articleContent } from '../crawler/article-content.mjs';\nimport { isEmpty } from '../crawler/list-state.mjs';\nimport { run } from './runner.mjs';\nimport { noise } from '../shared/reading-noise.mjs';\nconsole.log(articleContent, isEmpty, run, noise);\n",
    'worker/runner.mjs': "export const run = () => import('./lazy.mjs');\n",
    'worker/lazy.mjs': 'export const lazy = 1;\n',
    'worker/legacy.mjs': "import { helper } from './helper.js';\nconsole.log(helper);\n",
    'worker/helper.d.ts': 'export declare function helper(): void;\n',
    'worker/helper.js': 'export const helper = () => {};\n',
    'worker/data.mjs': "import options from './data.json';\nconsole.log(options);\n",
    'worker/data.json': '{"ok":true}\n',
    'worker/isolated.mjs': 'export const isolated = 1;\n',
    ...cleanCrawler,
    'src/main.tsx': "import { removeReadingNoise } from '../shared/reading-noise.mjs';\nimport './main.css';\nimport type { Shape } from './shape';\nconsole.log(removeReadingNoise, null);\n",
    'src/main.css': 'body { margin: 0; }\n',
    'src/shape.ts': 'export type Shape = { id: string };\n',
    'src/api.ts': "export type Client = typeof import('./client');\n",
    'src/client.ts': 'export const client = 1;\n',
    'shared/reading-noise.d.mts': 'export function removeReadingNoise(text: string): string;\n',
    'shared/reading-noise.mjs': 'export const removeReadingNoise = text => text;\n',
    'shared/ignored.test.mjs': "import '../worker/index.mjs';\n",
    'shared/__tests__/ignored.mjs': "import '../src/main';\n",
  });
  assert.equal(graph.ok, true, JSON.stringify(graph, null, 2));
  assert.equal(graph.problems.length, 0);
  // worker -> crawler: exactly the three real entries.
  assert.deepEqual(edge(graph, 'worker/index.mjs', 'crawler/worker.mjs').kinds, ['export']);
  assert.equal(edge(graph, 'worker/index.mjs', 'crawler/article-content.mjs').kinds.join(), 'import');
  assert.equal(edge(graph, 'worker/index.mjs', 'crawler/list-state.mjs').kinds.join(), 'import');
  // Declarations map to the runtime implementation; assets stay assets.
  assert.equal(edge(graph, 'worker/index.mjs', 'shared/reading-noise.mjs').kinds.join(), 'import');
  assert.equal(edge(graph, 'worker/legacy.mjs', 'worker/helper.js').kinds.join(), 'import');
  assert.equal(edge(graph, 'worker/data.mjs', 'worker/data.json').kinds.join(), 'import');
  assert.equal(edge(graph, 'src/main.tsx', 'src/main.css').kinds.join(), 'import');
  // Type, dynamic and typeof-import edges are kept.
  assert.equal(edge(graph, 'worker/runner.mjs', 'worker/lazy.mjs').kinds.join(), 'dynamic');
  assert.equal(edge(graph, 'src/main.tsx', 'src/shape.ts').kinds.join(), 'type');
  assert.equal(edge(graph, 'src/api.ts', 'src/client.ts').kinds.join(), 'type');
  // Container runtime may depend on the pure helpers, never the other way round.
  assert.equal(edge(graph, 'crawler/scrape.mjs', 'crawler/article-content.mjs').kinds.join(), 'import');
  // Isolated files are nodes; declarations never are; no asset became a module.
  assert.ok(graph.files.includes('worker/isolated.mjs'));
  assert.ok(!graph.files.includes('shared/ignored.test.mjs'));
  assert.ok(!graph.files.includes('shared/__tests__/ignored.mjs'));
  assert.ok(!graph.edges.some(candidate => /\.d\.[cm]?ts$/.test(candidate.to)));
  assert.ok(!graph.edges.some(candidate => candidate.from === candidate.to));
});

test('worker loading the Container runtime is rejected directly, for a non-entry helper, and indirectly', async () => {
  for (const target of ['crawler/server.mjs', 'crawler/scrape.mjs', 'crawler/browser.mjs', 'crawler/direct-pdf.mjs']) {
    const graph = await analyzeFixture({
      'worker/index.mjs': `export const load = () => import('${target.replace('crawler/', '../crawler/')}');\n`,
      ...cleanCrawler,
      'crawler/direct-pdf.mjs': 'export const directPdfReport = () => 1;\n',
    });
    assert.equal(graph.layerViolations.length, 1, target);
    assert.equal(violationFor(graph, target).kind, 'dynamic');
    assert.match(violationFor(graph, target).reason, /worker may only load crawler\/worker\.mjs, crawler\/article-content\.mjs, crawler\/list-state\.mjs from crawler/);
  }
  // An allowed entry that itself reaches the Container runtime is rejected.
  const indirect = await analyzeFixture({
    ...cleanCrawler,
    'worker/index.mjs': "import { isEmpty } from '../crawler/list-state.mjs';\nconsole.log(isEmpty);\n",
    'crawler/list-state.mjs': "import { scrape } from './scrape.mjs';\nexport const isEmpty = () => scrape;\n",
  });
  assert.equal(indirect.layerViolations.length, 1, JSON.stringify(indirect.layerViolations));
  assert.equal(indirect.layerViolations[0].reason, 'worker-loadable crawler/list-state.mjs reaches the Container runtime: crawler/list-state.mjs -> crawler/scrape.mjs');
  const pdf = await analyzeFixture({
    ...cleanCrawler,
    'crawler/article-content.mjs': "export { capturePdfResponse } from './direct-pdf.mjs';\n",
    'crawler/direct-pdf.mjs': 'export const capturePdfResponse = () => 1;\n',
  });
  assert.match(pdf.layerViolations[0].reason, /article-content\.mjs -> crawler\/direct-pdf\.mjs/);
});

test('crawler code may not import the Worker platform entry, and crawler may not import shared', async () => {
  const runtimeIntoEntry = await analyzeFixture({
    ...cleanCrawler,
    'crawler/scrape.mjs': "import { FeedBrowser } from './worker.mjs';\nimport { openBrowser } from './browser.mjs';\nconsole.log(FeedBrowser, openBrowser);\n",
  });
  assert.equal(runtimeIntoEntry.layerViolations.length, 1);
  assert.match(violationFor(runtimeIntoEntry, 'crawler/worker.mjs').reason, /only worker may import the Worker platform entry crawler\/worker\.mjs/);

  const crawlerIntoShared = await analyzeFixture({
    'crawler/server.mjs': "import { noise } from '../shared/reading-noise.mjs';\nconsole.log(noise);\n",
    'shared/reading-noise.mjs': 'export const noise = text => text;\n',
  });
  assert.match(violationFor(crawlerIntoShared, 'shared/reading-noise.mjs').reason, /crawler may only depend on crawler/);
});

test('reverse and sibling root dependencies are violations for every import form', async () => {
  const forms = [
    ["import { run } from '../worker/index.mjs';\nconsole.log(run);\n", 'import'],
    ["import type { Run } from '../worker/index.mjs';\nexport type { Run };\n", 'type'],
    ["export type Run = typeof import('../worker/index.mjs');\n", 'type'],
    ["export { FeedBrowser } from '../worker/index.mjs';\n", 'export'],
    ["export * from '../worker/index.mjs';\n", 'export'],
    ["import '../worker/index.mjs';\n", 'import'],
    ["export const load = () => import('../worker/index.mjs');\n", 'dynamic'],
  ];
  for (const [source, kind] of forms) {
    const graph = await analyzeFixture({ 'src/main.tsx': source, 'worker/index.mjs': 'export class FeedBrowser {}\n' });
    assert.equal(graph.layerViolations.length, 1, kind);
    assert.equal(violationFor(graph, 'worker/index.mjs').kind, kind);
    assert.match(violationFor(graph, 'worker/index.mjs').reason, /src may only depend on src, shared/);
    assert.equal(graph.problems.length, 0, kind);
  }
  const sharedIntoWorker = await analyzeFixture({
    'shared/noise.mjs': "import { helper } from '../worker/helper.mjs';\nexport const noise = text => helper(text);\n",
    'worker/helper.mjs': 'export const helper = text => text;\n',
  });
  assert.match(violationFor(sharedIntoWorker, 'worker/helper.mjs').reason, /shared may only depend on shared/);
  const workerIntoSrc = await analyzeFixture({
    'worker/index.mjs': "import { api } from '../src/api';\nconsole.log(api);\n",
    'src/api.ts': 'export const api = 1;\n',
  });
  assert.match(violationFor(workerIntoSrc, 'src/api.ts').reason, /worker may only depend on worker, shared, crawler/);
});

test('Vite root imports resolve from the project root and respect browser and shared boundaries', async () => {
  const files = {
    'src/main.ts': "import '/shared/format';\nimport '/src/site.css?inline';\nimport '/brand/logo.svg';",
    'src/site.css': '',
    'shared/format.ts': 'export const format = String;',
    'public/brand/logo.svg': '<svg/>',
    'worker/sample.mjs': 'export const sample = 1;',
  };
  const clean = await analyzeFixture(files);
  assert.equal(clean.ok, true);
  assert.deepEqual(clean.edges.map(({ to }) => to), ['shared/format.ts', 'src/site.css']);

  const invalid = await analyzeFixture({
    ...files,
    'src/main.ts': "import '/worker/sample.mjs';\nimport '/shared/missing';",
    'shared/format.ts': "export { sample } from '/worker/sample.mjs';",
  });
  assert.deepEqual(invalid.layerViolations.map(({ from, to }) => [from, to]).sort(), [
    ['shared/format.ts', 'worker/sample.mjs'],
    ['src/main.ts', 'worker/sample.mjs'],
  ]);
  assert.match(invalid.problems[0].message, /cannot resolve '\/shared\/missing'/);
});

test('Vite glob and asset URL edges match the files in a production browser build', async () => {
  for (const directory of ['shared', 'worker']) {
    const excluded = directory === 'shared' ? 'worker' : 'shared';
    const files = {
      'index.html': '<script type="module" src="/src/main.ts"></script>',
      'src/main.ts': [
        `const eager = import.meta.glob(['../{shared,worker}/eager.json', '!../${excluded}/**'], { eager: true, import: 'default' });`,
        `const lazy = import.meta.glob('/${directory}/lazy.json');`,
        `const asset = new URL('../${directory}/asset.json', import.meta.url);`,
        `const inline = new URL('../${directory}/inline.json?inline', import.meta.url);`,
        'document.body.textContent = JSON.stringify([eager, lazy, asset.href, inline.href]);',
      ].join('\n'),
    };
    for (const dir of ['shared', 'worker']) {
      for (const name of ['eager', 'lazy', 'asset', 'inline']) files[`${dir}/${name}.json`] = JSON.stringify(`${dir}-${name}-marker`);
    }
    const root = createFixture(files);
    const { output } = await build({ root, configFile: false, logLevel: 'silent', build: { write: false, assetsInlineLimit: 0 } });
    const bundle = output.map(item => item.type === 'chunk' ? item.code : Buffer.from(item.source).toString()).join('\n');
    for (const name of ['eager', 'lazy', 'asset']) assert.ok(bundle.includes(`${directory}-${name}-marker`), name);
    assert.ok(bundle.includes(Buffer.from(JSON.stringify(`${directory}-inline-marker`)).toString('base64')));
    assert.ok(!bundle.includes(`${excluded}-eager-marker`));

    const graph = await analyze(root);
    assert.deepEqual(graph.problems, []);
    for (const [name, kind] of [['eager', 'glob'], ['lazy', 'glob'], ['asset', 'url'], ['inline', 'url']]) {
      assert.deepEqual(edge(graph, 'src/main.ts', `${directory}/${name}.json`)?.kinds, [kind], name);
    }
    assert.equal(graph.ok, directory === 'shared');
    assert.deepEqual(graph.layerViolations.map(v => v.line).sort(), directory === 'shared' ? [] : [1, 2, 3, 4]);
  }
});

test('Vite dependencies use the shared boundary and report an unresolvable glob at its call site', async () => {
  const graph = await analyzeFixture({
    'src/view.json': '{}',
    'shared/assets.ts': [
      "export const view = new URL('/src/view.json#icon', import.meta.url);",
      "export const empty = import.meta.glob('./missing/*.json');",
      'export const invalid = import.meta.glob(pattern);',
    ].join('\n'),
  });
  assert.deepEqual(graph.layerViolations.map(({ from, to, line }) => [from, to, line]), [['shared/assets.ts', 'src/view.json', 1]]);
  assert.deepEqual(graph.problems.map(({ file, line }) => [file, line]), [['shared/assets.ts', 3]]);
  assert.match(graph.problems[0].message, /Vite could not resolve glob/);
});

test('the production HTML entry and configured Vite aliases obey browser ownership', async () => {
  for (const directory of ['shared', 'worker']) {
    const root = createFixture({
      'index.html': '<script type="module" src="/src/main.ts"></script>\n' +
        `<script type="module" src="/${directory}/entry.mjs"></script>`,
      'vite.config.mjs': `import { fileURLToPath } from 'node:url';
        export default { resolve: { alias: { '@format': fileURLToPath(new URL('./${directory}/format.mjs', import.meta.url)) } } };`,
      'src/main.ts': "import '@format';",
      [`${directory}/entry.mjs`]: "console.log('html-entry-marker');",
      [`${directory}/format.mjs`]: "console.log('vite-alias-marker');",
    });
    const { output } = await build({ root, logLevel: 'silent', build: { write: false } });
    const code = output.filter(item => item.type === 'chunk').map(item => item.code).join('\n');
    assert.match(code, /html-entry-marker/);
    assert.match(code, /vite-alias-marker/);

    const graph = await analyze(root);
    assert.deepEqual(graph.problems, []);
    assert.ok(edge(graph, 'index.html', 'src/main.ts'));
    assert.ok(edge(graph, 'index.html', `${directory}/entry.mjs`));
    assert.ok(edge(graph, 'src/main.ts', `${directory}/format.mjs`));
    assert.equal(graph.ok, directory === 'shared');
    assert.deepEqual(graph.layerViolations.map(({ from, to }) => [from, to]).sort(),
      directory === 'shared' ? [] : [['index.html', 'worker/entry.mjs'], ['src/main.ts', 'worker/format.mjs']]);
  }
});

test('a production-only plugin dependency is attributed to the browser module that loads it', async () => {
  const graph = await analyzeFixture({
    'index.html': '<script type="module" src="/src/main.ts"></script>',
    'src/main.ts': "import 'virtual:format';",
    'worker/format.mjs': "console.log('production formatter');",
    'shared/format.mjs': "console.log('development formatter');",
    'vite.config.mjs': `export default { plugins: [{
      name: 'format',
      resolveId(id) { if (id === 'virtual:format') return '\\0format'; },
      load(id) {
        if (id === '\\0format') return process.env.NODE_ENV === 'production'
          ? "import '/worker/format.mjs'" : "import '/shared/format.mjs'";
      },
    }] };`,
  });
  assert.deepEqual(graph.problems, []);
  assert.deepEqual(graph.layerViolations.map(({ from, to }) => [from, to]), [['src/main.ts', 'worker/format.mjs']]);
  assert.equal(edge(graph, 'src/main.ts', 'shared/format.mjs'), undefined);
});

test('HTML asset dependencies follow Vite for emitted, inlined and configured resources', async () => {
  for (const directory of ['shared', 'worker']) {
    const svg = label => `<svg xmlns="http://www.w3.org/2000/svg"><title>${label}</title></svg>`;
    const root = createFixture({
      'vite.config.mjs': "export default { html: { additionalAssetSources: { article: { srcAttributes: ['data-cover'] } } } };",
      'index.html': [
        '<!doctype html><html><head>',
        `<link rel="icon" href="/${directory}/favicon.svg">`,
        `<link rel="apple-touch-icon" href="./${directory}/touch.svg?inline">`,
        `<meta property="og:image" content="/${directory}/preview.svg">`,
        `<style>.cover { background-image: url('/${directory}/style.svg?inline') }</style>`,
        '</head><body><a href="/worker/manual.svg?inline">Help</a><img vite-ignore src="/worker/manual.svg">',
        `<article data-cover="./${directory}/cover.svg?size=s&amp;inline">Text</article>`,
        '<img src="/worker/public.svg">',
        `<img srcset="data:image/png;base64,AAAA 1x, /${directory}/large.svg 2x"></body></html>`,
      ].join('\n'),
      [`${directory}/favicon.svg`]: svg('emitted-icon'),
      [`${directory}/touch.svg`]: svg('inline-icon'),
      [`${directory}/preview.svg`]: svg('social-image'),
      [`${directory}/large.svg`]: svg('responsive-image'),
      [`${directory}/cover.svg`]: svg('custom-cover'),
      [`${directory}/style.svg`]: svg('style-image'),
      'worker/manual.svg': svg('navigation-only'),
      'worker/public.svg': svg('shadowed-by-public'),
      'public/worker/public.svg': svg('public-file'),
    });
    const { output } = await build({ root, logLevel: 'silent', build: { write: false } });
    const html = output.find(asset => asset.fileName === 'index.html').source;
    for (const label of ['inline-icon', 'responsive-image', 'social-image', 'custom-cover', 'style-image']) assert.ok(html.includes(label), label);
    assert.match(html, /href="data:image\/svg\+xml/);
    assert.ok(output.some(asset => asset.originalFileNames?.includes(`${directory}/favicon.svg`)));
    const graph = await analyze(root);
    assert.equal(graph.ok, directory === 'shared');
    assert.deepEqual(graph.edges.filter(e => e.from === 'index.html').map(e => e.to),
      ['cover', 'favicon', 'large', 'preview', 'style', 'touch'].map(name => `${directory}/${name}.svg`));
  }
});

test('CSS imports follow the real stylesheet location and preserve each importing root', async () => {
  const files = {
    'src/main.ts': "import './site.css?inline';",
    'src/site.css': "@import '/themes/bridge.css'; @import 'tailwindcss';",
    'public/themes/bridge.css': "@import './colors.css';",
    'public/themes/colors.css': "@import '/src/colors.css';",
    'public/unused.css': "@import '/worker/escape.css';",
    'src/colors.css': ".local { background: url(logo.svg); mask: url('/brand/mark.svg'); }",
    'src/logo.svg': '<svg/>',
    'public/brand/mark.svg': '<svg/>',
    'worker/escape.css': 'body { color: red; }',
    'shared/tokens.css': ':root { color: blue; }',
  };
  const clean = await analyzeFixture(files);
  assert.equal(clean.ok, true);
  assert.ok(edge(clean, 'src/main.ts', 'src/site.css'));
  assert.ok(edge(clean, 'public/themes/bridge.css', 'public/themes/colors.css'));
  assert.ok(edge(clean, 'public/themes/colors.css', 'src/colors.css'));
  assert.ok(edge(clean, 'src/colors.css', 'src/logo.svg'));
  assert.ok(!clean.files.includes('public/unused.css'));

  for (const [changes, from, to] of [
    [{ 'src/site.css': "@import '/worker/escape.css';" }, 'src/site.css', 'worker/escape.css'],
    [{ 'src/main.ts': "import '/public/unused.css';" }, 'public/unused.css', 'worker/escape.css'],
    [{ 'public/themes/colors.css': "@import '../../worker/escape.css';" }, 'public/themes/colors.css', 'worker/escape.css'],
    [{ 'shared/tokens.css': "@import '/themes/bridge.css';" }, 'public/themes/colors.css', 'src/colors.css'],
    [{ 'shared/tokens.css': "a { mask: url('/src/logo.svg'); }" }, 'shared/tokens.css', 'src/logo.svg'],
  ]) {
    const graph = await analyzeFixture({ ...files, ...changes });
    assert.deepEqual(graph.problems, []);
    assert.deepEqual(graph.layerViolations.map(v => [v.from, v.to]), [[from, to]]);
  }
});

test('CSS cycles and missing local files are reported while external URLs stay outside the graph', async () => {
  const graph = await analyzeFixture({
    'src/site.css': "@import '/theme.css';\na { mask: url(#shape); background: url(https://cdn.test/asset.png); }",
    'public/theme.css': "@import '/src/site.css';\n@import './missing.css';",
  });
  assert.deepEqual(graph.cycles.map(cycle => cycle.members), [['public/theme.css', 'src/site.css']]);
  assert.deepEqual(graph.problems, [
    { file: 'public/theme.css', line: 2, message: "cannot resolve './missing.css'" },
  ]);
  const escape = await analyzeFixture({
    'src/site.css': "@import '../scripts/internal.css';",
    'scripts/internal.css': 'a { color: red; }',
  });
  assert.match(escape.problems[0].message, /outside.*scripts\/internal\.css/);
});

test('two-node, three-node, self and cross-root cycles list their members and the edges to break', async () => {
  const graph = await analyzeFixture({
    'worker/a.mjs': "import { b } from './b.mjs';\nexport const a = () => b;\n",
    'worker/b.mjs': "export const b = () => import('./c.mjs');\n",
    'worker/c.mjs': "import { a } from './a.mjs';\nexport const c = () => a;\n",
    'worker/self.mjs': "import { self } from './self.mjs';\nexport const self = () => self;\n",
    'src/page.tsx': "import { noise } from '../shared/noise.mjs';\nexport const page = () => noise;\n",
    'shared/noise.mjs': "import { page } from '../src/page';\nexport const noise = () => page;\n",
  });
  assert.equal(graph.ok, false);
  assert.deepEqual(graph.cycles.map(cycle => cycle.members), [
    ['shared/noise.mjs', 'src/page.tsx'],
    ['worker/a.mjs', 'worker/b.mjs', 'worker/c.mjs'],
    ['worker/self.mjs'],
  ]);
  assert.deepEqual(graph.cycles[1].edges, [
    { from: 'worker/a.mjs', to: 'worker/b.mjs', kinds: ['import'] },
    { from: 'worker/b.mjs', to: 'worker/c.mjs', kinds: ['dynamic'] },
    { from: 'worker/c.mjs', to: 'worker/a.mjs', kinds: ['import'] },
  ]);
  assert.equal(violationFor(graph, 'src/page.tsx').reason, 'shared may only depend on shared');
});

test('missing local files, escapes, test/fixture imports and non-literal dynamic imports are problems; externals are ignored', async () => {
  const graph = await analyzeFixture({
    'src/main.tsx': "import './missing.css';\nimport { gone } from './missing';\nimport { helper } from '../scripts/helper.mjs';\nimport { sample } from '../worker/sample.test.mjs';\nimport { fixture } from '../worker/__tests__/helper.mjs';\nimport { Buffer } from 'node:buffer';\nimport { DurableObject } from 'cloudflare:workers';\nimport 'react-pdf/dist/Page/TextLayer.css';\nimport { tiny } from 'tiny-pkg';\nexport const load = name => import(name);\nconsole.log(gone, helper, sample, fixture, Buffer, DurableObject, tiny);\n",
    'scripts/helper.mjs': 'export const helper = () => {};\n',
    'worker/sample.test.mjs': 'export const sample = 1;\n',
    'worker/__tests__/helper.mjs': 'export const fixture = () => 1;\n',
    'node_modules/tiny-pkg/package.json': '{"name":"tiny-pkg","main":"index.js"}',
    'node_modules/tiny-pkg/index.js': 'export const tiny = 1;\n',
  });
  assert.equal(graph.ok, false);
  assert.deepEqual(graph.problems, [
    { file: 'src/main.tsx', line: 1, message: "cannot resolve './missing.css'" },
    { file: 'src/main.tsx', line: 2, message: "cannot resolve './missing'" },
    { file: 'src/main.tsx', line: 3, message: "'../scripts/helper.mjs' resolves outside worker/src/shared/crawler: scripts/helper.mjs" },
    { file: 'src/main.tsx', line: 4, message: "'../worker/sample.test.mjs' imports a test file" },
    { file: 'src/main.tsx', line: 5, message: "'../worker/__tests__/helper.mjs' imports a file inside a non-production directory" },
    { file: 'src/main.tsx', line: 10, message: 'dynamic import() must use a string literal' },
  ]);
  // node:, cloudflare:, package CSS and node_modules packages are external: no edges, no errors.
  assert.equal(graph.edges.length, 0);
  assert.equal(graph.layerViolations.length, 0);
});

test('DOT export keeps isolated nodes and lists edges', async () => {
  const graph = await analyzeFixture({
    'worker/index.mjs': "export { FeedBrowser } from '../crawler/worker.mjs';\n",
    'worker/isolated.mjs': 'export const isolated = 1;\n',
    'crawler/worker.mjs': 'export class FeedBrowser {}\n',
  });
  assert.equal(toDot(graph), [
    'digraph production {',
    '  rankdir=LR;',
    '  "crawler/worker.mjs";',
    '  "worker/index.mjs";',
    '  "worker/isolated.mjs";',
    '  "worker/index.mjs" -> "crawler/worker.mjs" [label="export"];',
    '}',
  ].join('\n'));
});

test('reading and search modules may not flow back into the routing layer, directly or indirectly', async () => {
  // Legitimate shape: routes import the reading/search modules, which only go
  // further down. api -> archive-api is a routing-to-routing edge and is fine.
  const clean = await analyzeFixture({
    'worker/index.mjs': "import './api.mjs';\n",
    'worker/api.mjs': "import './archive-api.mjs';\nimport { search } from './bailian-search.mjs';\nimport { readArticle } from './article-read-queries.mjs';\nconsole.log(search, readArticle);\n",
    'worker/archive-api.mjs': "import { read } from './storage.mjs';\nconsole.log(read);\n",
    'worker/bailian-search.mjs': "import { filters } from './bailian-filters.mjs';\nexport const search = () => filters;\n",
    'worker/bailian-filters.mjs': 'export const filters = () => 1;\n',
    'worker/article-read-queries.mjs': "import { tables } from './reading-tables.mjs';\nexport const readArticle = () => tables;\n",
    'worker/reading-tables.mjs': 'export const tables = () => 1;\n',
    'worker/storage.mjs': 'export const read = () => 1;\n',
  });
  assert.equal(clean.ok, true, JSON.stringify(clean.layerViolations, null, 2));

  // Direct backflow into api.mjs.
  const directToApi = await analyzeFixture({
    'worker/api.mjs': "import { search } from './bailian-search.mjs';\nconsole.log(search);\n",
    'worker/bailian-search.mjs': "import { handle } from './api.mjs';\nexport const search = () => handle;\n",
  });
  assert.equal(directToApi.layerViolations.length, 1, JSON.stringify(directToApi.layerViolations));
  assert.equal(directToApi.layerViolations[0].reason, 'worker/api.mjs imports worker/bailian-search.mjs, which flows back into the routing layer: worker/bailian-search.mjs -> worker/api.mjs');

  // Indirect backflow: article-read-queries -> reading-tables -> archive-api.
  const indirectToArchiveApi = await analyzeFixture({
    'worker/api.mjs': "import { readArticle } from './article-read-queries.mjs';\nconsole.log(readArticle);\n",
    'worker/archive-api.mjs': "import { read } from './storage.mjs';\nconsole.log(read);\n",
    'worker/article-read-queries.mjs': "import { tables } from './reading-tables.mjs';\nexport const readArticle = () => tables;\n",
    'worker/reading-tables.mjs': "import { archive } from './archive-api.mjs';\nexport const tables = () => archive;\n",
    'worker/storage.mjs': 'export const read = () => 1;\n',
  });
  assert.deepEqual(indirectToArchiveApi.cycles, []);
  assert.equal(indirectToArchiveApi.layerViolations.length, 1, JSON.stringify(indirectToArchiveApi.layerViolations));
  assert.equal(indirectToArchiveApi.layerViolations[0].reason, 'worker/api.mjs imports worker/article-read-queries.mjs, which flows back into the routing layer: worker/article-read-queries.mjs -> worker/reading-tables.mjs -> worker/archive-api.mjs');

  // The same rule applies when archive-api.mjs is the route that imported the module.
  const fromArchiveApi = await analyzeFixture({
    'worker/api.mjs': "import './archive-api.mjs';\n",
    'worker/archive-api.mjs': "import { versions } from './archive-versions.mjs';\nconsole.log(versions);\n",
    'worker/archive-versions.mjs': "import { handle } from './api.mjs';\nexport const versions = () => handle;\n",
  });
  assert.equal(fromArchiveApi.layerViolations.length, 1, JSON.stringify(fromArchiveApi.layerViolations));
  assert.match(fromArchiveApi.layerViolations[0].reason, /^worker\/archive-api\.mjs imports worker\/archive-versions\.mjs, which flows back into the routing layer: worker\/archive-versions\.mjs -> worker\/api\.mjs$/);
});

test('real production graph has no cycles or layer violations', async () => {
  const graph = await analyze(projectRoot);
  assert.equal(graph.problems.length, 0, JSON.stringify(graph.problems, null, 2));
  assert.equal(graph.layerViolations.length, 0, JSON.stringify(graph.layerViolations, null, 2));
  assert.equal(graph.cycles.length, 0, JSON.stringify(graph.cycles, null, 2));
  assert.equal(graph.ok, true);
});
