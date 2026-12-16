/**
 * Versioned URLs for the engine files under `public/engine/`.
 *
 * Those files keep fixed names, and GitHub Pages lets browsers cache them for
 * 10 minutes. Without a version in the URL, a page loaded right after a deploy
 * could pair a fresh `geolith.esm.js` with a cached `geolith.wasm` (or the
 * SDK with older helper modules) from the previous release. Every engine URL
 * therefore carries `?v=<release>`; the release build also rewrites the
 * shipped SDK's relative imports the same way (`versionEngineImports`, called
 * from `vite.config.ts`).
 *
 * The dev server uses a fresh value per page load instead, so a rebuilt
 * engine is never served from the cache while developing.
 *
 * Keep this module import-free: Node runs it directly in tests, and
 * `vite.config.ts` imports it.
 */

/** Dev only: engine files are fetched fresh once per page load. */
export const DEV_ENGINE_NONCE = Date.now().toString(36);

/** `?v=` value: the release in a production build, `devNonce` in dev. */
export function engineAssetVersion(
  dev: boolean,
  appVersion: string,
  devNonce: string,
): string {
  return dev ? devNonce : appVersion;
}

/** `path` resolved against `base`, with `?v=<version>`. */
export function engineAssetUrl(path: string, base: string, version: string): string {
  const url = new URL(path, base);
  url.searchParams.set('v', version);
  return url.href;
}

/**
 * Add `?v=<version>` to the relative `./geolith.*.js` imports of a shipped
 * engine module, so a versioned SDK never links against cached helpers from
 * another release. Already versioned specifiers are left alone.
 */
export function versionEngineImports(source: string, version: string): string {
  const query = `?v=${encodeURIComponent(version)}`;
  return source.replace(
    /(\bfrom\s*['"])(\.\/geolith\.[a-z]+\.js)(['"])/g,
    (_match, head: string, specifier: string, tail: string) =>
      `${head}${specifier}${query}${tail}`,
  );
}
