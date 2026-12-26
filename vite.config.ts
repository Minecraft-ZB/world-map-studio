import fs from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const LOCAL_FIXTURES_PREFIX = '/__local_fixtures__/';
const LOCAL_FIXTURES_ROOT = path.resolve(__dirname, '.local-fixtures');
const LOCAL_FIXTURE_MIME: Record<string, string> = {
  '.json': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/plain; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
};

/**
 * Dev/preview-only, read-only access to the git-ignored `.local-fixtures/` folder.
 * Never copied into `dist/`, never placed in `public/`. Traversal-safe; 404 when absent.
 */
function localFixturesPlugin(): Plugin {
  const handler = (
    req: IncomingMessage,
    res: ServerResponse,
    next: (err?: unknown) => void,
  ): void => {
    const rawUrl = req.url ?? '';
    const pathname = rawUrl.split('?')[0].split('#')[0];
    if (!pathname.startsWith(LOCAL_FIXTURES_PREFIX)) {
      next();
      return;
    }
    const deny = (code: number): void => {
      res.statusCode = code;
      res.setHeader('Content-Type', 'text/plain; charset=utf-8');
      res.end(code === 403 ? 'Forbidden' : 'Not Found');
    };
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      deny(403);
      return;
    }
    let rel: string;
    try {
      rel = decodeURIComponent(pathname.slice(LOCAL_FIXTURES_PREFIX.length));
    } catch {
      deny(403);
      return;
    }
    if (
      rel.length === 0 ||
      rel.includes('\0') ||
      rel.includes('\\') ||
      rel.startsWith('/') ||
      /^[a-zA-Z]:/.test(rel) ||
      rel.split('/').some((seg) => seg === '..')
    ) {
      deny(403);
      return;
    }
    try {
      if (!fs.existsSync(LOCAL_FIXTURES_ROOT)) {
        deny(404);
        return;
      }
      const rootReal = fs.realpathSync(LOCAL_FIXTURES_ROOT);
      const target = path.resolve(rootReal, rel);
      if (target !== rootReal && !target.startsWith(rootReal + path.sep)) {
        deny(403);
        return;
      }
      if (!fs.existsSync(target)) {
        deny(404);
        return;
      }
      const real = fs.realpathSync(target);
      if (!real.startsWith(rootReal + path.sep) || !fs.statSync(real).isFile()) {
        deny(404);
        return;
      }
      const mime =
        LOCAL_FIXTURE_MIME[path.extname(real).toLowerCase()] ?? 'application/octet-stream';
      res.statusCode = 200;
      res.setHeader('Content-Type', mime);
      res.setHeader('Cache-Control', 'no-store');
      if (req.method === 'HEAD') {
        res.end();
        return;
      }
      res.end(fs.readFileSync(real));
    } catch {
      deny(404);
    }
  };
  return {
    name: 'wms-local-fixtures-readonly',
    configureServer(server) {
      server.middlewares.use(handler);
    },
  };
}

export default defineConfig({
  base: process.env.VITE_PUBLIC_BASE || './',
  plugins: [react(), tailwindcss(), localFixturesPlugin()],
  resolve: {
    alias: {
      '@': path.resolve(__dirname, 'src'),
    },
  },
  build: {
    target: 'es2022',
    sourcemap: true,
    rollupOptions: {
      input: {
        main: path.resolve(__dirname, 'index.html'),
        'embed-host-demo': path.resolve(__dirname, 'examples/embed-host-demo.html'),
        'worldloom-bridge-demo': path.resolve(__dirname, 'examples/worldloom-bridge-demo.html'),
      },
      output: {
        manualChunks(id) {
          const norm = id.replace(/\\/g, '/');
          if (norm.includes('node_modules')) {
            if (norm.includes('/react/') || norm.includes('/react-dom/') || norm.includes('/scheduler/')) {
              return 'vendor-react';
            }
            if (norm.includes('/zod/') || norm.includes('/delaunator/') || norm.includes('/lucide-react/')) {
              return 'vendor-libs';
            }
            return 'vendor';
          }
          // Strict DAG chunk hierarchy: wms-foundation <- wms-core <- wms-renderer <- wms-platform
          if (
            norm.includes('/src/schema/') ||
            norm.includes('/src/themes/') ||
            /\/src\/engine\/(?:geometry|prng|noise|utils|heap|streetLayoutRef|extensionKeys|geoFoundation)\.ts$/.test(norm)
          ) {
            return 'wms-foundation';
          }
          if (/\/src\/engine\/(?:atlasTree|index)\.ts$/.test(norm)) {
            return 'wms-platform';
          }
          if (norm.includes('/src/engine/') || norm.includes('/src/generators/')) {
            return 'wms-core';
          }
          if (norm.includes('/src/renderer/')) {
            return 'wms-renderer';
          }
          if (
            norm.includes('/src/bridge/') ||
            norm.includes('/src/runtime/') ||
            norm.includes('/src/integration/') ||
            norm.includes('/src/adapters/')
          ) {
            return 'wms-platform';
          }
          return undefined;
        },
      },
    },
  },
});
