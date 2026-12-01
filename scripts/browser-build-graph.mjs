import { existsSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
import { parentPort, workerData } from 'node:worker_threads';
import { Parser } from 'htmlparser2';
import { build } from 'vite';

const edges = [];
const htmlAssets = [];
const projectFile = file => isAbsolute(file) && !file.split(/[\\/]/).includes('node_modules') && existsSync(file);

// A data URL loses its source filename. Ask Vite to emit those bytes in the
// in-memory audit build as well, leaving the original query available to plugins.
function exposeInlineAssets(html) {
  const edits = [];
  const expose = value => value.replace(/([?&])inline\b/g, '$1no-inline&inline');
  let inStyle = false;
  const parser = new Parser({
    onopentagname(name) { inStyle = name === 'style'; },
    onclosetag() { inStyle = false; },
    onattribute(name, value) {
      const exposed = expose(value);
      if (exposed === value) return;
      const escaped = exposed.replaceAll('&', '&amp;').replaceAll('"', '&quot;');
      edits.push({ start: parser.startIndex, end: parser.endIndex, text: `${name}="${escaped}"` });
    },
    ontext(value) {
      if (!inStyle) return;
      const text = expose(value);
      if (text !== value) edits.push({ start: parser.startIndex, end: parser.endIndex + 1, text });
    },
  });
  parser.end(html);
  for (const { start, end, text } of edits.reverse()) html = html.slice(0, start) + text + html.slice(end);
  return html;
}

const result = await build({
  root: workerData, logLevel: 'silent',
  build: { write: false, reportCompressedSize: false, assetsInlineLimit: 0 },
  plugins: [{
    name: 'feed-architecture',
    enforce: 'post',
    transformIndexHtml: { order: 'pre', handler: exposeInlineAssets },
    config(config) {
      const render = config.experimental?.renderBuiltUrl;
      return { experimental: { renderBuiltUrl(filename, context) {
        if (context.hostType === 'html' && context.type === 'asset') {
          htmlAssets.push({ filename, from: resolve(workerData, context.hostId) });
        }
        return render?.(filename, context);
      } } };
    },
    generateBundle() {
      const files = new Map();
      const imports = new Map();
      for (const id of this.getModuleIds()) {
        const module = this.getModuleInfo(id);
        imports.set(id, [...module.importedIds, ...module.dynamicallyImportedIds]);
        const file = id.split(/[?#]/, 1)[0];
        if (projectFile(file)) files.set(id, file);
      }
      for (const [id, from] of files) {
        // A plugin or package may forward an import. Keep the dependency between
        // the local files on either side without making vendor code a project node.
        const pending = new Set(imports.get(id));
        for (const dependency of pending) {
          const file = files.get(dependency);
          if (!file) {
            for (const next of imports.get(dependency) ?? []) pending.add(next);
          } else if (file !== from || dependency === id) {
            edges.push({ from, file, bundlesStyle: !/[?&](?:raw|url)(?:[&#]|$)/.test(dependency) });
          }
        }
      }
    },
  }],
});
// Vite determines which HTML attributes (including srcset and configured
// sources) reference assets, and the bundler supplies the original paths.
for (const { output } of [result].flat()) {
  const assets = new Map(output.filter(item => item.type === 'asset').map(item => [item.fileName, item.originalFileNames]));
  for (const { filename, from } of htmlAssets) {
    for (const original of assets.get(filename) ?? []) {
      const file = resolve(workerData, original);
      if (file !== from && projectFile(file)) edges.push({ from, file, bundlesStyle: false });
    }
  }
}
parentPort.postMessage(edges);
