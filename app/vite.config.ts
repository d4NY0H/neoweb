import { defineConfig, type Plugin } from 'vite';
import { versionEngineImports } from './src/engine-urls.ts';
import { APP_VERSION } from './src/version.ts';

/**
 * The Geolith engine artifacts live in `public/engine/` (copied from
 * `@wasm-gaming/geolith-wasm` v0.1.3, later from `engine/dist/geolith/`).
 * Everything under `public/` is copied verbatim to `dist/`, so the engine is
 * fetched at runtime with plain URLs and Vite never tries to bundle it.
 *
 * Vite's static/preview servers already serve `.wasm` as `application/wasm`,
 * which the streaming WebAssembly instantiation path inside `geolith.js`
 * requires — no extra MIME configuration is necessary here.
 */
/**
 * Cross-origin isolation is required for SharedArrayBuffer, which the worker
 * engine uses for its audio ring.
 * Without these headers the app falls back to the main-thread engine.
 */
const isolationHeaders = {
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Embedder-Policy': 'require-corp',
  'Cross-Origin-Resource-Policy': 'same-origin',
};

/**
 * `server.headers` is not applied to 304 responses, and WebKit enforces COEP
 * on cached worker/module revalidations. A middleware that sets the headers
 * before the static/transform handlers fixes 304s in dev and preview.
 */
const isolationHeadersPlugin = (): Plugin => {
  const install = (server: {
    middlewares: {
      use(
        handler: (
          req: unknown,
          res: { setHeader(name: string, value: string): void },
          next: () => void,
        ) => void,
      ): void;
    };
  }): void => {
    server.middlewares.use((_req, res, next) => {
      for (const [name, value] of Object.entries(isolationHeaders)) {
        res.setHeader(name, value);
      }
      next();
    });
  };
  return {
    name: 'neoweb-isolation-headers',
    configureServer(server) {
      install(server as unknown as Parameters<typeof install>[0]);
    },
    configurePreviewServer(server) {
      install(server as unknown as Parameters<typeof install>[0]);
    },
  };
};

/**
 * The player loads `engine/*` with `?v=<release>` (src/engine-urls.ts), but
 * the shipped SDK imports its helpers by plain relative names, which the
 * browser would still take from the 10-minute cache. Version those imports
 * in the built copy; `public/engine/` itself stays untouched.
 */
const versionedEngineImportsPlugin = (): Plugin => {
  let engineDir = '';
  return {
    name: 'neoweb-versioned-engine-imports',
    apply: 'build',
    async configResolved(config) {
      const path = await nodeModule<{ resolve(...parts: string[]): string }>('node:path');
      engineDir = path.resolve(config.root, config.build.outDir, 'engine');
    },
    async closeBundle() {
      const fs = await nodeModule<{
        readdir(dir: string): Promise<string[]>;
        readFile(file: string, encoding: 'utf8'): Promise<string>;
        writeFile(file: string, data: string): Promise<void>;
      }>('node:fs/promises');
      for (const name of await fs.readdir(engineDir)) {
        if (!/^geolith\.[a-z]+\.js$/.test(name)) continue;
        const file = `${engineDir}/${name}`;
        const source = await fs.readFile(file, 'utf8');
        const versioned = versionEngineImports(source, APP_VERSION);
        if (versioned !== source) await fs.writeFile(file, versioned);
      }
    },
  };
};

/**
 * Node built-ins for the config, typed by hand: the app has no `@types/node`,
 * and a non-literal specifier keeps tsc from resolving them.
 */
async function nodeModule<T>(specifier: string): Promise<T> {
  return (await import(/* @vite-ignore */ specifier)) as T;
}

export default defineConfig({
  plugins: [isolationHeadersPlugin(), versionedEngineImportsPlugin()],
  // Relative base so the built shell also works when deployed in a subdirectory
  // (e.g. GitHub Pages project pages).
  base: './',
  build: {
    target: 'es2022',
    sourcemap: false,
  },
  server: {
    port: 5173,
    headers: isolationHeaders,
  },
  preview: {
    port: 4173,
    headers: isolationHeaders,
  },
});
