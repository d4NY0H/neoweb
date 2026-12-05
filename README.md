# neoweb

Neo Geo AES/MVS/CD emulator that runs entirely in your browser, powered by the
[Geolith](https://gitlab.com/jgemu/geolith) core compiled to WebAssembly.

No games or BIOS files are included. Files you pick are read locally and never
uploaded; only use dumps you are allowed to use.

**Try it:** https://d4ny0h.github.io/neoweb/

## Supported files

| What | Files |
|---|---|
| Cartridge | `.neo` |
| CD | a `.cue` selected together with all its tracks (`.bin`/`.img`, `.iso`, `.wav`, `.flac`), or one `.chd` |
| BIOS | MAME-format zip (`neogeo.zip`, `aes.zip`, `neocd.zip`, `neocdz.zip`) |

Zipped disc images have to be unpacked first.

## Develop

```sh
npm --prefix app install
npm --prefix engine install   # engine type definitions, needed by the build
npm run dev
npm run build
```

The engine artifacts are committed in `app/public/engine/`; rebuilding them
needs Emscripten (`npm run engine:build`, `npm run engine:sync-artifacts`).

MIT licensed, see [`LICENSE`](LICENSE). The engine wrapper is based on
[wasm-gaming/geolith-wasm](https://github.com/wasm-gaming/geolith-wasm).
Third-party notices: [`app/public/licenses.txt`](app/public/licenses.txt).
