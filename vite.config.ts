import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import { themeInitScript } from '@cqu-moe/theme';
import { LoadingFeed } from './src/loading-feed.ts';

const themeInitFile = 'assets/theme-init-' + createHash('sha256').update(themeInitScript).digest('hex').slice(0, 8) + '.js';

export default defineConfig({
  define: { "import.meta.env.VITE_RELEASE": JSON.stringify(process.env.CF_BUILD_COMMIT_SHA || process.env.VITE_RELEASE || execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim()) },
  plugins: [
    react(),
    tailwindcss(),
    {
      name: 'theme-init',
      configureServer(server) {
        server.middlewares.use(`/${themeInitFile}`, (_request, response) => {
          response.setHeader('Content-Type', 'text/javascript; charset=utf-8');
          response.setHeader('Cache-Control', 'no-cache');
          response.end(themeInitScript);
        });
      },
      generateBundle() {
        this.emitFile({ type: 'asset', fileName: themeInitFile, source: themeInitScript });
      },
      transformIndexHtml(html) {
        return {
          // The first React commit replaces this non-interactive placeholder.
          html: html.replace('<!--loading-feed-->', renderToStaticMarkup(createElement(LoadingFeed))),
          // Worker bundling changes themeInitScript's bytes, so an inline
          // CSP hash cannot be shared reliably.
          tags: [{ tag: 'script', attrs: { src: `/${themeInitFile}` }, injectTo: 'head-prepend' }],
        };
      },
    },
  ],
  server: { host: '127.0.0.1', port: 5174, strictPort: true },
});
