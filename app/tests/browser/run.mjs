/**
 * Browser test runner: start Vite programmatically, run the Playwright suite
 * with node:test, then always shut both down.
 *
 * The suite is deliberately not part of `npm test`: it needs a Chromium build
 * (`npx playwright install chromium`) and starts a real dev server.
 */

import { spawn } from 'node:child_process';
import { readdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';

const browserDir = path.dirname(fileURLToPath(import.meta.url));
const appDir = path.resolve(browserDir, '../..');

async function testFiles() {
  const entries = await readdir(browserDir);
  return entries
    .filter((name) => name.endsWith('.test.mjs'))
    .sort()
    .map((name) => path.join('tests/browser', name));
}

/** Run the node:test child and resolve with its exit code. */
function runTests(baseUrl, files) {
  return new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      ['--test', '--test-reporter=spec', '--test-timeout=120000', ...files],
      {
        cwd: appDir,
        env: { ...process.env, NEOWEB_BASE_URL: baseUrl },
        stdio: 'inherit',
      },
    );
    child.once('error', reject);
    child.once('close', (code, signal) => {
      if (signal) reject(new Error(`browser test runner stopped by ${signal}`));
      else resolve(code ?? 1);
    });
  });
}

const files = await testFiles();
if (files.length === 0) {
  console.error('tests/browser: no *.test.mjs files found');
  process.exit(1);
}

let server;
try {
  server = await createServer({
    root: appDir,
    configFile: path.join(appDir, 'vite.config.ts'),
    logLevel: 'warn',
    server: { host: '127.0.0.1', port: 0, strictPort: true },
  });
  await server.listen(0);
} catch (error) {
  console.error(
    `tests/browser: could not start the Vite dev server — ${
      error instanceof Error ? error.message : String(error)
    }`,
  );
  await server?.close().catch(() => {});
  process.exit(1);
}

const urls = server.resolvedUrls?.local ?? [];
const baseUrl = urls.find((url) => url.startsWith('http://127.0.0.1')) ?? urls[0];
if (!baseUrl) {
  console.error('tests/browser: the Vite dev server reported no local URL');
  await server.close();
  process.exit(1);
}

let exitCode = 1;
try {
  console.info(`tests/browser: Vite at ${baseUrl}`);
  exitCode = await runTests(baseUrl, files);
} catch (error) {
  console.error(
    `tests/browser: could not run the suite — ${
      error instanceof Error ? error.message : String(error)
    }`,
  );
} finally {
  // Keep-alive sockets can outlive close(); drop them so npm returns.
  server.httpServer?.closeAllConnections?.();
  await server.close().catch((error) => {
    console.error('tests/browser: Vite close failed', error);
  });
}

process.exit(exitCode);
