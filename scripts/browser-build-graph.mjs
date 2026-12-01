import { existsSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { parentPort, workerData } from 'node:worker_threads';
import { build } from 'vite';

const edges = [];
await build({
  root: workerData, logLevel: 'silent',
  build: { write: false, reportCompressedSize: false },
  plugins: [{
    name: 'feed-architecture',
    generateBundle() {
      const files = new Map();
      const imports = new Map();
      for (const id of this.getModuleIds()) {
        const module = this.getModuleInfo(id);
        imports.set(id, [...module.importedIds, ...module.dynamicallyImportedIds]);
        const file = id.split(/[?#]/, 1)[0];
        if (isAbsolute(file) && !file.split(/[\\/]/).includes('node_modules') && existsSync(file)) files.set(id, file);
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
parentPort.postMessage(edges);
