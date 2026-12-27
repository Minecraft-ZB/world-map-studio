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
 * Dev-only, read-only access to the git-ignored `.local-fixtures/` folder.
 * Never mounted in `vite preview`, never copied into `dist/`, never placed in `public/`.
 * Traversal-safe and fully non-blocking (async `fs.promises` + stream); 404 when absent.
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
      if (res.writableEnded) return;
      if (!res.headersSent) {
        res.statusCode = code;
        res.setHeader('Content-Type', 'text/plain; charset=utf-8');
      }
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

    void (async () => {
      try {
        const rootReal = await fs.promises.realpath(LOCAL_FIXTURES_ROOT);
        const target = path.resolve(rootReal, rel);
        if (target !== rootReal && !target.startsWith(rootReal + path.sep)) {
          deny(403);
          return;
        }
        const real = await fs.promises.realpath(target);
        if (!real.startsWith(rootReal + path.sep)) {
          deny(403);
          return;
        }
        const stat = await fs.promises.stat(real);
        if (!stat.isFile()) {
          deny(404);
          return;
        }
        const mime =
          LOCAL_FIXTURE_MIME[path.extname(real).toLowerCase()] ?? 'application/octet-stream';
        res.statusCode = 200;
        res.setHeader('Content-Type', mime);
        res.setHeader('Content-Length', String(stat.size));
        res.setHeader('Cache-Control', 'no-store');
        if (req.method === 'HEAD') {
          res.end();
          return;
        }
        const stream = fs.createReadStream(real);
        stream.on('error', () => deny(404));
        stream.pipe(res);
      } catch {
        deny(404);
      }
    })();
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
        'city-atlas': path.resolve(__dirname,'examples/city-atlas.html'),
        'embed-host-demo': path.resolve(__dirname, 'examples/embed-host-demo.html'),
        'worldloom-bridge-demo': path.resolve(__dirname, 'examples/worldloom-bridge-demo.html'),
      },
      output: {
        manualChunks(id) {
          if (id.includes('node_modules')) {
            if (id.includes('react') || id.includes('scheduler')) {
              return 'vendor-react';
            }
            if (id.includes('zod') || id.includes('delaunator') || id.includes('lucide-react')) {
              return 'vendor-libs';
            }
            return 'vendor';
          }
          if (
            id.includes('/src/schema/') ||
            id.includes('/src/engine/') ||
            id.includes('/src/bridge/') ||
            id.includes('/src/runtime/') ||
            id.includes('/src/renderer/') ||
            id.includes('/src/themes/') ||
            id.includes('/src/integration/') ||
            id.includes('/src/adapters/')
          ) {
            return 'wms-core';
          }
          return undefined;
        },
      },
    },
  },
});
