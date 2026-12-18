# neoweb

A Neo Geo AES / MVS / CD emulator that runs entirely in your browser, on phones
and desktops. Powered by the [Geolith](https://gitlab.com/jgemu/geolith) 0.5.1
core compiled to WebAssembly. Current release: **neoweb v0.4.19**.

**Play:** https://d4ny0h.github.io/neoweb/

<img src="media/screenshot.png" alt="neoweb start page" width="720">

No games or BIOS files are included. The files you pick are read locally and
never uploaded. Only use dumps you are allowed to use.

## Why neoweb

- **No install required to play.** Open the page, pick your files, play.
- **Arcade, home console and CD** in one place: MVS, AES, Universe BIOS and the
  Neo Geo CD models.
- **CD games on your phone.** Discs are streamed from your files, so even a full
  CD image never has to fit into memory. CHD is supported.
- **Made for touch.** On-screen pad and buttons that stay clear of the picture,
  in landscape and portrait, with fullscreen. Gamepads and keyboard work too.
- **Your files stay yours.** Everything runs on your device: no upload, no
  account, no ads, no tracking scripts.
- **Saves are kept.** Memory card and backup RAM are stored in your browser.
- **Quick save states.** Save and load one state per game and region from the
  in-game menu; it stays in your browser.
- **Accurate core.** Emulation by [Geolith](https://gitlab.com/jgemu/geolith).

## Low latency by design

- Emulation follows the audio clock and keeps only 2–3 frames (about 34–51 ms)
  of sound queued. Your device's own audio output delay comes on top.
- The emulator runs in its own thread and draws straight to the screen, so the
  page interface does not hold up a frame.
- Touch presses reach the emulator as soon as your finger lands; there is no
  tap delay.

## What you need

| What | Files |
|---|---|
| Cartridge game | one `.neo` file (TerraOnion NeoSD format) |
| CD game | the `.cue` **together with all its tracks** (`.bin`/`.img`, `.iso`, `.wav`, `.flac`), or one `.chd` |
| BIOS | MAME-format zip, see below |

| System | BIOS zip and members | Second BIOS |
|---|---|---|
| Universe BIOS | `neogeo.zip` — `uni-bios_*.rom` (any version), `000-lo.lo`, `sfix.sfix`, `sm1.sm1` | |
| MVS (US) | `neogeo.zip` — `sp-u2.sp1`, `000-lo.lo`, `sfix.sfix`, `sm1.sm1` | |
| AES (US) | `aes.zip` — `neo-epo.bin`, `000-lo.lo` | |
| CD front loader | `neocd.zip` — `front-sp1.bin`, `000-lo.lo` | |
| CD top loader | `neocd.zip` — `top-sp1.bin`, `000-lo.lo` | |
| CDZ | `neocdz.zip` — `neocd.bin`, `000-lo.lo` | |
| CD Universe BIOS | `neocdz.zip` — `uni-bioscd33.rom`, `000-lo.lo` | |
| The Irritating Maze | `neogeo.zip` — `sp-u2.sp1`, `000-lo.lo`, `sfix.sfix`, `sm1.sm1` (same as MVS) | `irrmaze.zip` — `236-bios.sp1` |

The table shows the default region, USA. Pick another one under *Core
options → Region*; MVS and AES then need that region's BIOS ROM in the
zip: MVS Japan `japan-j3.bin`, Europe `sp-s2.sp1`, Asia `sp-45.sp1`; AES Japan
`neo-po.bin` (Europe and Asia use `neo-epo.bin` like the USA). The Universe
BIOS keeps its own region setting (change it in its menu), so neoweb runs it as
USA hardware and the selector is off there. On the CD systems the region sets
the console's country code; Europe and Asia send the same code.

Any Universe BIOS version works: neoweb uses the newest `uni-bios_*.rom` in the
zip, so an older set with only a 3.x version is fine too. Your zip is never
changed.
MAME `neocd.zip` sets contain `000-lo.lo`, so the CD front/top loaders need
only that one zip; a second BIOS is only for The Irritating Maze
(`irrmaze.zip` — `236-bios.sp1`).

Zipped disc images have to be unpacked first. A `.chd` is the most convenient
CD format: one file and much smaller (`chdman createcd -i game.cue -o game.chd`).

CD games are streamed from your files while you play; they are never loaded
into memory as a whole.

## Playing

1. Choose the game in the **ROM** row. For a CD in `.cue` form, select all its
   files at once (on iOS: tap one file, then *Select All*).
2. Choose the BIOS zip in the BIOS row, and the system under *Hardware* if
   needed. The row takes one zip; for the CD front/top loaders a MAME
   `neocd.zip` contains `000-lo.lo`, so one zip is enough.
3. Press **Start in fullscreen** or **Start windowed**.

Touch controls appear on phones and tablets. Gamepads work out of the box.
While a game runs, the screen stays on in browsers that support a wake lock.

| | Player 1 | Player 2 |
|---|---|---|
| Directions | Arrow keys | I / K / J / L |
| A / B / C / D | Z / X / C / V | G / H / B / N |
| Start | 1 | 2 |
| Select | 3 | 4 |
| Coin | 5 | 6 |

Like an arcade stick, holding Left and Right (or Up and Down) at the same time
counts as neither, also when the two come from different inputs.

Service is `9`, test is `F2`. `Esc` or `M` opens the menu, `F` toggles
fullscreen, `` ` `` shows or hides the touch controls. With the touch controls
hidden, a double-tap on the picture opens the menu. Controllers become player 1,
2 and so on in the order the browser first reports them, and keep that number
until they disconnect. On a gamepad, any controller's Start+Select
(both on the same controller) opens the menu. Select here is the in-game
Select, which on a gamepad is the left bumper (L1/LB); the pad's own
Select/Back button inserts a coin. With the menu open, the D-pad or left stick
moves the highlight, A activates it, and
B or Start closes it. Error
messages and the "Sound stopped" notice work the same way (move, then A or
Enter). In the menu the arrow keys move the highlight the same way
and Enter or Space activate the focused entry. Disabled entries (Save/Load while
busy or without a save) are skipped. On MVS and Universe BIOS
hardware the touch **Select** button sends Select and inserts a credit, like the
arcade Select/Coin button; on AES and the CD systems it sends Select only. The
menu also resets the game (NVRAM, cartridge SRAM, memory card and CD saves are
kept). The menu's **Save state** / **Load state** entries keep one quick state
per game and region (five states at most, oldest evicted; the core cannot load
a state from another region); both close the menu on the tap,
like **Reset game** — Save resumes the game at once, Load once the state has
been applied (or the attempt has failed). Loading a state keeps your current
NVRAM, cartridge SRAM, memory card and CD saves. A game's own copy of that data
in work RAM is part of the state and may still win, for example over newer MVS
high scores. On the Universe BIOS a state belongs to the game, not to the
zip: a `neogeo.zip` with another Universe BIOS version finds it. The state
remembers its BIOS version; loading it under another version works but shows a
notice.

## Install

neoweb can be installed like an app. The installed copy runs the same page,
opened in its own window without an address bar or browser toolbar; your files
still stay on your device. Installing is a manual step — the app shows no
install prompt of its own.

- **iPhone and iPad:** open the page in Safari, tap **Share**, then **Add to
  Home Screen**.
- **Android:** in Chrome, open the ⋮ menu and choose **Install app**. **Add to
  Home screen** only creates a Chrome shortcut that still opens in a browser
  tab.
- **Desktop:** use the install icon in the address bar of Chrome or Edge, or
  **Install neoweb** in the browser menu.

On iOS the installed app has its own browser storage: localStorage, IndexedDB
and OPFS are neither copied from Safari nor shared with it, so save states, the
memory card and settings start empty after installing and do not carry over
between Safari and the installed app — pick one of the two for your saves.

iOS gets its icon and name from the `apple-touch-icon` and
`apple-mobile-web-app-*` meta tags, Android and desktop from the web app
manifest. Nothing is cached yet, so an installed neoweb still needs a network
connection when it starts.

## Browsers

Current Safari (iOS, iPadOS, macOS), Chrome (Android, desktop) and other modern
browsers. CD games need a cross-origin isolated page for the worker engine; on
GitHub Pages a small service worker takes care of that and reloads the page once
on the first visit. If that setup fails, the library page says so: reload, or
close the tab and open neoweb again. With service workers or browser storage
(cookies) blocked, CD games cannot start and the page says that instead.

On iPad, native fullscreen keeps a system exit button in the top-left corner;
that is iPadOS chrome and the page cannot remove it. Install the app to the home
screen (see [Install](#install)) for a chrome-free view.

## Build it yourself

Needs Node.js 20.19 or newer.

```sh
npm --prefix app install
npm --prefix engine install   # engine type definitions
npm run dev                   # development server
npm run build                 # static site in app/dist/
```

The compiled engine is committed in `app/public/engine/`. Rebuilding it needs
Emscripten:

```sh
npm run engine:build
npm run engine:sync-artifacts
```

If you host the build yourself, send `Cross-Origin-Opener-Policy: same-origin`,
`Cross-Origin-Embedder-Policy: require-corp` and
`Cross-Origin-Resource-Policy: same-origin` on every response, including
`304 Not Modified`, or rely on the included service worker `coi-sw.js` (HTTPS
required). The engine worker script may come from the browser cache, so a
response without these headers can stay in use.

## Layout

- `app/`: the web app (TypeScript and Vite, no framework)
- `engine/`: the Geolith core build, a small C shim and a TypeScript SDK
- `LICENSES/`: third-party license texts

## Credits and license

- [Geolith](https://gitlab.com/jgemu/geolith) by Rupert Carmichael
  (BSD-3-Clause); Neo Geo CD support contributed by Romain Tisserand.
- The engine wrapper is based on
  [wasm-gaming/geolith-wasm](https://github.com/wasm-gaming/geolith-wasm) (MIT).
- All third-party notices: [`app/public/licenses.txt`](app/public/licenses.txt).

neoweb is [MIT licensed](LICENSE). Neo Geo, AES, MVS, CD and CDZ are trademarks
of SNK; this project is not affiliated with SNK.
