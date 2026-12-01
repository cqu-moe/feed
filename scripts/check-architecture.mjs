#!/usr/bin/env node
// Production dependency graph and architecture gate for worker/, src/, shared/
// and crawler/. Imports are resolved by the project's TypeScript compiler with
// Bundler resolution (Vite, Wrangler and esbuild semantics), so type imports,
// re-exports, string dynamic import(), side-effect imports, CSS/JSON assets and
// declaration files resolve the way the build does.
//
// Roots may only depend downwards:
//   worker -> worker, shared, and the three crawler entries below
//   src    -> src, shared
//   shared -> shared
//   crawler -> crawler      (crawler/Dockerfile COPYs only crawler files)
//
// The Worker may load crawler/worker.mjs (the FeedBrowser Durable Object that
// drives the Container) and the pure helpers crawler/article-content.mjs and
// crawler/list-state.mjs. Those entries must not reach the Container runtime
// (crawler/server.mjs, scrape.mjs, browser.mjs, direct-pdf.mjs) even indirectly. The Container
// runtime may use the pure helpers (crawler/Dockerfile copies them into the
// image) but never imports the Durable Object.
//
// worker/api.mjs and worker/archive-api.mjs are the HTTP routing layer. Any
// module they import (reading, search, storage, ...) must not import the
// routing layer back, directly or through another module: the route handlers
// own the request/response shape and nothing below them should need it.
//
// Usage:
//   node scripts/check-architecture.mjs          gate; exit 1 on violation
//   node scripts/check-architecture.mjs --dot    Graphviz DOT on stdout

import { once } from 'node:events';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, extname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';
import { buildSync } from 'esbuild';
import ts from 'typescript';

const ROOTS = ['worker', 'src', 'shared', 'crawler'];
const ALLOWED_ROOTS = {
  worker: ['worker', 'shared', 'crawler'],
  src: ['src', 'shared'],
  shared: ['shared'],
  crawler: ['crawler'],
};
const WORKER_CRAWLER_ENTRIES = ['crawler/worker.mjs', 'crawler/article-content.mjs', 'crawler/list-state.mjs'];
const CONTAINER_RUNTIME = ['crawler/server.mjs', 'crawler/scrape.mjs', 'crawler/browser.mjs', 'crawler/direct-pdf.mjs'];
const WORKER_PLATFORM_ENTRY = 'crawler/worker.mjs';
const ROUTING_LAYER = ['worker/api.mjs', 'worker/archive-api.mjs'];
const SOURCE_EXTENSIONS = new Set(['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs']);
const ASSET_EXTENSIONS = new Set(['.css', '.json', '.svg', '.png', '.jpg', '.jpeg', '.gif', '.webp', '.avif', '.ico', '.woff', '.woff2', '.ttf', '.otf', '.eot']);
const DECLARATION_FILE = /\.d\.[cm]?ts$/;
const TEST_FILE = /\.(test|spec)\.[cm]?[jt]sx?$/;
const SKIPPED_DIRECTORIES = new Set(['node_modules', 'dist', 'work', 'tests', 'test', '__tests__', '__mocks__', '__fixtures__', 'fixtures']);
const IMPLEMENTATIONS_FOR_DECLARATION = {
  '.d.mts': ['.mjs', '.mts'],
  '.d.cts': ['.cjs', '.cts'],
  '.d.ts': ['.ts', '.tsx', '.js', '.jsx'],
};

function importMetaProperty(node, name) {
  return node && ts.isPropertyAccessExpression(node) && node.name.text === name
    && ts.isMetaProperty(node.expression) && node.expression.keywordToken === ts.SyntaxKind.ImportKeyword;
}

function viteReference(node) {
  if (ts.isCallExpression(node) && importMetaProperty(node.expression, 'glob')) {
    return { kind: 'glob', expression: node.getText() };
  }
  if (!ts.isNewExpression(node) || !ts.isIdentifier(node.expression) || node.expression.text !== 'URL'
    || !importMetaProperty(node.arguments?.[1], 'url')) return null;

  const [url] = node.arguments;
  let expression = node.getText();
  if (ts.isStringLiteralLike(url)) {
    // Vite watches the physical file. A query or fragment changes the output URL,
    // but must not hide that file (including when ?inline embeds its bytes).
    const path = url.text.split(/[?#]/, 1)[0];
    if (!path || /^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(path)) return null;
    if (path !== url.text) {
      const start = url.getStart() - node.getStart();
      expression = expression.slice(0, start) + JSON.stringify(path) + expression.slice(start + url.getWidth());
    }
  }
  return { kind: 'url', expression };
}

export async function analyze(projectRoot) {
  projectRoot = ts.sys.realpath(resolve(projectRoot));
  const relativeToRoot = absolutePath => relative(projectRoot, absolutePath).split('\\').join('/');
  const rootOf = absolutePath => {
    const path = relative(projectRoot, absolutePath);
    const [first] = path.split(/[\\/]/);
    return path !== '' && !path.startsWith('..') && ROOTS.includes(first) ? first : null;
  };
  const inSkippedDirectory = absolutePath => relative(projectRoot, absolutePath).split(/[\\/]/).some(segment => SKIPPED_DIRECTORIES.has(segment));

  const configPath = join(projectRoot, 'tsconfig.json');
  const config = existsSync(configPath) ? ts.readConfigFile(configPath, ts.sys.readFile).config : {};
  const options = {
    ...ts.parseJsonConfigFileContent(config, ts.sys, projectRoot).options,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
  };

  function assetTarget(file, browserModule, bundlesStyle) {
    if (rootOf(file)) return { kind: 'file', file };
    if (browserModule && relativeToRoot(file).startsWith('public/')) {
      return bundlesStyle && extname(file).toLowerCase() === '.css' ? { kind: 'file', file } : { kind: 'external' };
    }
    return { kind: 'escape', file };
  }

  // { kind: 'file' | 'external' | 'unresolved' | 'escape', file? }
  function resolveSpecifier(specifier, containingFile, kind) {
    const css = extname(containingFile).toLowerCase() === '.css';
    if (css && /^(?:[a-z][a-z0-9+.-]*:|\/\/|[?#])/i.test(specifier)) return { kind: 'external' };
    const browserModule = css || ['src', 'shared'].includes(rootOf(containingFile));
    const fromProjectRoot = browserModule && specifier.startsWith('/') && !specifier.startsWith('//');
    const isLocal = fromProjectRoot || specifier.startsWith('./') || specifier.startsWith('../');
    const request = browserModule && (isLocal || css) ? specifier.split(/[?#]/, 1)[0] : specifier;
    const lookup = fromProjectRoot ? join(projectRoot, request) : request;
    if (css || ASSET_EXTENSIONS.has(extname(request).toLowerCase())) {
      let path = resolve(dirname(containingFile), lookup);
      const sourceAsset = existsSync(path);
      // Bare CSS filenames can refer to siblings. Package imports stay external.
      if (!isLocal && !(css && sourceAsset)) return { kind: 'external' };
      if (fromProjectRoot && !sourceAsset) path = join(projectRoot, 'public', request);
      if (!existsSync(path)) return { kind: 'unresolved' };
      const bundlesStyle = css ? kind === 'import' : sourceAsset && !/[?&](?:raw|url)(?:[&#]|$)/.test(specifier);
      return assetTarget(path, browserModule, bundlesStyle);
    }
    const resolved = ts.resolveModuleName(lookup, containingFile, options, ts.sys).resolvedModule;
    if (!resolved) return isLocal ? { kind: 'unresolved' } : { kind: 'external' };
    const resolvedPath = resolved.resolvedFileName;
    if (!rootOf(resolvedPath)) {
      if (isLocal) return { kind: 'escape', file: resolvedPath };
      return resolved.isExternalLibraryImport || !resolvedPath.startsWith(projectRoot + '/') ? { kind: 'external' } : { kind: 'escape', file: resolvedPath };
    }
    if (DECLARATION_FILE.test(resolvedPath)) {
      const declarationExtension = DECLARATION_FILE.exec(resolvedPath)[0];
      const base = resolvedPath.slice(0, -declarationExtension.length);
      const implementation = IMPLEMENTATIONS_FOR_DECLARATION[declarationExtension]
        .map(extension => base + extension)
        .find(candidate => existsSync(candidate));
      if (implementation) return { kind: 'file', file: implementation };
    }
    return { kind: 'file', file: resolvedPath };
  }

  const viteReferences = [];
  function importsOf(sourceFile) {
    const imports = [];
    const problems = [];
    const browser = ['src', 'shared'].includes(rootOf(sourceFile.fileName));
    const lineOf = node => sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1;
    const add = (node, specifier, kind) => imports.push({ specifier, kind, line: lineOf(node) });
    function visit(node) {
      const reference = browser && viteReference(node);
      if (reference) viteReferences.push({ ...reference, file: sourceFile.fileName, line: lineOf(node) });
      if (ts.isImportDeclaration(node) && ts.isStringLiteralLike(node.moduleSpecifier)) {
        add(node, node.moduleSpecifier.text, node.importClause?.isTypeOnly ? 'type' : 'import');
      } else if (ts.isExportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteralLike(node.moduleSpecifier)) {
        add(node, node.moduleSpecifier.text, node.isTypeOnly ? 'type' : 'export');
      } else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument) && ts.isStringLiteralLike(node.argument.literal)) {
        add(node, node.argument.literal.text, 'type');
      } else if (ts.isCallExpression(node)) {
        const [argument] = node.arguments;
        if (node.expression.kind === ts.SyntaxKind.ImportKeyword) {
          if (argument && ts.isStringLiteralLike(argument)) add(node, argument.text, 'dynamic');
          else problems.push({ line: lineOf(node), message: 'dynamic import() must use a string literal' });
        } else if (ts.isIdentifier(node.expression) && node.expression.text === 'require' && argument && ts.isStringLiteralLike(argument)) {
          add(node, argument.text, 'require');
        }
      }
      ts.forEachChild(node, visit);
    }
    visit(sourceFile);
    return { imports, problems };
  }

  function cssImportsOf(file) {
    const contents = readFileSync(file, 'utf8');
    try {
      const { metafile } = buildSync({
        stdin: { contents, loader: 'css' }, bundle: false, write: false, metafile: true, logLevel: 'silent',
      });
      const lines = contents.split(/\r?\n/);
      return metafile.outputs['stdin.css'].imports.map(({ path, kind }) => ({
        specifier: path, kind: kind === 'import-rule' ? 'import' : 'url',
        line: lines.findIndex(line => line.includes(path)) + 1,
      }));
    } catch (error) {
      const diagnostic = error.errors?.[0];
      problems.push({ file, line: diagnostic?.location?.line ?? 0, message: `could not parse CSS: ${diagnostic?.text ?? error.message}` });
      return [];
    }
  }

  const nodes = new Set();
  const sources = new Map();
  const problems = [];
  const edges = new Map(); // from -> to -> [{ kind, line, specifier }]
  const visitDirectory = directory => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) {
        if (!SKIPPED_DIRECTORIES.has(entry.name)) visitDirectory(path);
      } else if (entry.isFile() && !TEST_FILE.test(path)) {
        const extension = extname(path).toLowerCase();
        if (!SOURCE_EXTENSIONS.has(extension) && !ASSET_EXTENSIONS.has(extension)) continue;
        nodes.add(path);
        if (!SOURCE_EXTENSIONS.has(extension)) continue;
        const sourceFile = ts.createSourceFile(path, readFileSync(path, 'utf8'), ts.ScriptTarget.Latest, true);
        sources.set(path, sourceFile);
        for (const diagnostic of sourceFile.parseDiagnostics) {
          problems.push({ file: path, line: sourceFile.getLineAndCharacterOfPosition(diagnostic.start ?? 0).line + 1, message: `could not parse: ${ts.flattenDiagnosticMessageText(diagnostic.messageText, ' ')}` });
        }
      }
    }
  };
  for (const root of ROOTS) {
    if (existsSync(join(projectRoot, root))) visitDirectory(join(projectRoot, root));
  }

  const visitedPublicCss = new Set();
  function addImports(file, root, imports) {
    for (const { specifier, kind, line, target } of imports) {
      const result = target ?? resolveSpecifier(specifier, file, kind);
      if (result.kind === 'external') continue;
      if (result.kind === 'unresolved') problems.push({ file, line, message: `cannot resolve '${specifier}'` });
      else if (result.kind === 'escape') problems.push({ file, line, message: `'${specifier}' resolves outside ${ROOTS.join('/')}: ${relativeToRoot(result.file)}` });
      else if (TEST_FILE.test(result.file)) problems.push({ file, line, message: `'${specifier}' imports a test file` });
      else if (inSkippedDirectory(result.file)) problems.push({ file, line, message: `'${specifier}' imports a file inside a non-production directory` });
      else {
        if (!edges.has(file)) edges.set(file, new Map());
        if (!edges.get(file).has(result.file)) edges.get(file).set(result.file, []);
        edges.get(file).get(result.file).push({ kind, line, specifier, root });
        nodes.add(result.file);
        // Public stylesheets inherit the allowed dependencies of each importing root.
        if (!rootOf(result.file)) {
          const visitKey = `${root}\0${result.file}`;
          if (!visitedPublicCss.has(visitKey)) {
            visitedPublicCss.add(visitKey);
            addImports(result.file, root, cssImportsOf(result.file));
          }
        }
      }
    }
  }
  for (const file of nodes) {
    const root = rootOf(file);
    const source = sources.get(file);
    if (source) {
      const parsed = importsOf(source);
      problems.push(...parsed.problems.map(problem => ({ file, ...problem })));
      addImports(file, root, parsed.imports);
    } else if (['src', 'shared'].includes(root) && extname(file).toLowerCase() === '.css') {
      addImports(file, root, cssImportsOf(file));
    }
  }

  if (viteReferences.length) {
    const { createServer } = await import('vite');
    const server = await createServer({
      root: projectRoot, logLevel: 'silent',
      server: { middlewareMode: true, ws: false, watch: null, preTransformRequests: false },
      optimizeDeps: { noDiscovery: true, include: [] },
    });
    try {
      const { moduleGraph, pluginContainer } = server.environments.client;
      for (const { file, line, kind, expression } of viteReferences) {
        try {
          // Transform each expression at its real importer so Vite owns glob
          // expansion and asset resolution, and each edge retains its source line.
          const entry = await moduleGraph.ensureEntryFromUrl('/' + relativeToRoot(file));
          await pluginContainer.transform('export default ' + expression, entry.id);
          for (const dependency of entry.importedModules) {
            if (!dependency.file || !isAbsolute(dependency.file) || dependency.file.split(/[\\/]/).includes('node_modules')) continue;
            const bundlesStyle = kind === 'glob' && !/[?&](?:raw|url)(?:[&#]|$)/.test(dependency.id);
            const target = assetTarget(dependency.file, true, bundlesStyle);
            addImports(file, rootOf(file), [{ kind, line, specifier: expression, target }]);
          }
        } catch (error) {
          problems.push({ file, line, message: `Vite could not resolve ${kind}: ${error.message}` });
        }
      }
    } finally {
      await server.close();
    }
  }

  const htmlEntry = join(projectRoot, 'index.html');
  if (existsSync(htmlEntry)) {
    nodes.add(htmlEntry);
    try {
      // Vite's dev server sets NODE_ENV in its host. A private environment lets
      // the production plugins and conditional aliases see the actual build mode.
      const worker = new Worker(new URL('./browser-build-graph.mjs', import.meta.url), {
        workerData: projectRoot, execArgv: [], env: { ...process.env, NODE_ENV: 'production' },
      });
      const [buildEdges] = await once(worker, 'message');
      for (const { from, file, bundlesStyle } of buildEdges) {
        const root = from === htmlEntry ? 'src' : rootOf(from);
        if (!root || edges.get(from)?.has(file)) continue;
        const target = assetTarget(file, true, bundlesStyle);
        addImports(from, root, [{ kind: 'build', line: 0, specifier: relativeToRoot(file), target }]);
      }
    } catch (error) {
      problems.push({ file: htmlEntry, line: 0, message: `Vite browser build failed: ${error.message}` });
    }
  }

  const layerViolations = [];
  // Breadth-first search from start; returns the first path to a file that
  // satisfies isTarget (including start itself), so violations can name the
  // chain that created them.
  const reach = (start, isTarget) => {
    if (isTarget(start)) return [relativeToRoot(start)];
    const parent = new Map([[start, null]]);
    const queue = [start];
    for (let index = 0; index < queue.length; index++) {
      for (const next of edges.get(queue[index])?.keys() ?? []) {
        if (!parent.has(next)) {
          parent.set(next, queue[index]);
          queue.push(next);
        }
      }
    }
    const target = queue.find(isTarget);
    if (!target) return null;
    const chain = [target];
    for (let path = target; parent.get(path) !== null; path = parent.get(path)) chain.unshift(parent.get(path));
    return chain.map(relativeToRoot);
  };
  for (const [from, targets] of edges) {
    for (const [to, records] of targets) {
      const toPath = relativeToRoot(to);
      const [first] = records;
      const violation = { from, to, line: first.line, specifier: first.specifier, kind: first.kind };
      for (const fromRoot of new Set(records.map(record => record.root))) {
        const toRoot = rootOf(to) ?? fromRoot;
        if (!ALLOWED_ROOTS[fromRoot].includes(toRoot)) {
          layerViolations.push({ ...violation, reason: `${fromRoot} may only depend on ${ALLOWED_ROOTS[fromRoot].join(', ')}` });
        } else if (fromRoot === 'worker' && toRoot === 'crawler' && !WORKER_CRAWLER_ENTRIES.includes(toPath)) {
          layerViolations.push({ ...violation, reason: `worker may only load ${WORKER_CRAWLER_ENTRIES.join(', ')} from crawler` });
        } else if (fromRoot === 'crawler' && toRoot === 'crawler' && toPath === WORKER_PLATFORM_ENTRY) {
          layerViolations.push({ ...violation, reason: `only worker may import the Worker platform entry ${WORKER_PLATFORM_ENTRY}; crawler code that needs the pure helpers must not pull in the Durable Object` });
        }
      }
    }
  }
  // A Worker-loadable crawler entry must not reach the Container runtime, even
  // through another crawler module.
  for (const entry of WORKER_CRAWLER_ENTRIES) {
    const entryPath = join(projectRoot, entry);
    if (!nodes.has(entryPath)) continue;
    const chain = reach(entryPath, path => CONTAINER_RUNTIME.includes(relativeToRoot(path)));
    if (chain) layerViolations.push({ from: entryPath, to: entryPath, line: 0, specifier: '', kind: 'transitive', reason: `worker-loadable ${entry} reaches the Container runtime: ${chain.join(' -> ')}` });
  }
  // Nothing the routing layer imports may flow back into it. Direct edges
  // between routing files (api.mjs -> archive-api.mjs) are fine; a non-routing
  // module that reaches any routing file is the backflow being rejected.
  for (const route of ROUTING_LAYER) {
    const routePath = join(projectRoot, route);
    if (!nodes.has(routePath)) continue;
    const isRoutingFile = path => ROUTING_LAYER.includes(relativeToRoot(path));
    // Start from the non-routing modules the route imports and look for a way back.
    for (const [firstHop, records] of edges.get(routePath) ?? []) {
      if (isRoutingFile(firstHop)) continue;
      const chain = reach(firstHop, isRoutingFile);
      // The import that creates the backflow lives in the route file, so report its line.
      if (chain) layerViolations.push({ from: routePath, to: join(projectRoot, chain[chain.length - 1]), line: records[0].line, specifier: records[0].specifier, kind: records[0].kind, reason: `${route} imports ${relativeToRoot(firstHop)}, which flows back into the routing layer: ${chain.join(' -> ')}` });
    }
  }

  // Tarjan strongly connected components; a cycle is an SCC with more than one
  // member or a self-edge.
  const index = new Map();
  const lowLink = new Map();
  const onStack = new Set();
  const stack = [];
  const components = [];
  let counter = 0;
  function connect(node) {
    index.set(node, counter);
    lowLink.set(node, counter++);
    stack.push(node);
    onStack.add(node);
    for (const next of [...(edges.get(node)?.keys() ?? [])].sort()) {
      if (!index.has(next)) {
        connect(next);
        lowLink.set(node, Math.min(lowLink.get(node), lowLink.get(next)));
      } else if (onStack.has(next)) {
        lowLink.set(node, Math.min(lowLink.get(node), index.get(next)));
      }
    }
    if (lowLink.get(node) === index.get(node)) {
      const component = [];
      let member;
      do {
        member = stack.pop();
        onStack.delete(member);
        component.push(member);
      } while (member !== node);
      components.push(component.sort());
    }
  }
  for (const node of [...nodes].sort()) if (!index.has(node)) connect(node);
  problems.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line);
  const cycles = components
    .filter(component => component.length > 1 || edges.get(component[0])?.has(component[0]))
    .map(component => {
      const members = new Set(component);
      return {
        members: component.map(relativeToRoot),
        edges: component.flatMap(from => [...edges.get(from) ?? []]
          .filter(([to]) => members.has(to))
          .map(([to, records]) => ({ from: relativeToRoot(from), to: relativeToRoot(to), kinds: [...new Set(records.map(record => record.kind))].sort() }))),
      };
    });

  const edgeList = [...edges].flatMap(([from, targets]) => [...targets].map(([to, records]) => ({
    from: relativeToRoot(from),
    to: relativeToRoot(to),
    kinds: [...new Set(records.map(record => record.kind))].sort(),
  }))).sort((a, b) => a.from.localeCompare(b.from) || a.to.localeCompare(b.to));

  return {
    files: [...nodes].map(relativeToRoot).sort(),
    edges: edgeList,
    cycles,
    layerViolations: layerViolations.map(({ from, to, line, specifier, kind, reason }) => ({
      from: relativeToRoot(from),
      line,
      to: relativeToRoot(to),
      specifier,
      kind,
      reason,
    })),
    problems: problems.map(({ file, line, message }) => ({ file: relativeToRoot(file), line, message })),
    ok: cycles.length === 0 && layerViolations.length === 0 && problems.length === 0,
  };
}

export function toDot(graph) {
  const lines = ['digraph production {', '  rankdir=LR;', ...graph.files.map(file => `  "${file}";`)];
  for (const edge of graph.edges) lines.push(`  "${edge.from}" -> "${edge.to}" [label="${edge.kinds.join(', ')}"];`);
  lines.push('}');
  return lines.join('\n');
}

export function report(graph) {
  const location = (file, line) => line ? `${file}:${line}` : file;
  const describe = ({ from, line, to, specifier, kind, reason }) => (
    kind === 'transitive' ? `  ${reason}` : `  ${location(from, line)} -> ${to} ('${specifier}', ${kind}); ${reason}`
  );
  return [
    `architecture: ${graph.files.length} files, ${graph.edges.length} edges, ${graph.cycles.length} cycle(s)`,
    ...graph.cycles.flatMap(cycle => [
      `  cycle: ${cycle.members.join(', ')}`,
      ...cycle.edges.map(edge => `    ${edge.from} -> ${edge.to} (${edge.kinds.join(', ')})`),
    ]),
    `layer violations: ${graph.layerViolations.length}`,
    ...graph.layerViolations.map(describe),
    `resolution problems: ${graph.problems.length}`,
    ...graph.problems.map(problem => `  ${location(problem.file, problem.line)}: ${problem.message}`),
    graph.ok ? 'PASS' : 'FAIL',
  ].join('\n');
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const graph = await analyze(join(dirname(fileURLToPath(import.meta.url)), '..'));
  console.log(process.argv.includes('--dot') ? toDot(graph) : report(graph));
  process.exit(graph.ok ? 0 : 1);
}
