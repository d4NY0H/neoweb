# Changelog

All notable changes to neoweb are documented here, newest first. Version
numbers are the app release, not the Geolith core version.

## Unreleased

Nothing yet.

## [0.4.19] - 2026-12-18

### Changed

- New colours: the interface is blue and gold instead of red and blue.
  Warnings are now orange; errors stay red. The app icon has a gold joystick
  ball, and the title runs from white over blue to gold. On a phone held upright the top glow is blue
  only.

## [0.4.18] - 2026-12-17

### Added

- Choosing Fullscreen with a gamepad, where the browser only allows the
  window-filling fallback, now shows how to get real full screen: one press of
  F or one tap on the fullscreen button.

### Fixed

- A quick save that was damaged in browser storage is no longer loaded into the
  game: Load says so and keeps the save. Saves made before this version load as
  before.

## [0.4.17] - 2026-12-17

### Added

- The screen stays on while a game is running, also when you only use a
  gamepad. Pausing, opening the menu or leaving the game lets it turn off
  again. Browsers without a screen wake lock behave as before.

### Changed

- Holding Left and Right, or Up and Down, at the same time now sends neither
  direction to the game, for each player and across keyboard, touch controls
  and gamepad.

## [0.4.16] - 2026-12-17

### Changed

- Any Universe BIOS version works now, not only 4.0: neoweb uses the newest
  `uni-bios_*.rom` in your `neogeo.zip`, so an older set with only a 3.x
  version boots too. Your zip is not changed. On the Universe BIOS system the
  landing page now reports a zip without any Universe BIOS before the game
  starts, and the cartridge systems report a zip that lacks the system's main
  BIOS ROM.

### Added

- Region selection in *Core options*: USA (default), Japan, Europe or Asia,
  saved with the other options and used by both engine paths. MVS and AES load
  the BIOS ROM of the chosen region; the "BIOS expected" line names it and the
  BIOS row reports a zip without it. On the Universe BIOS the selector is off
  and the system runs as USA (the BIOS keeps its own region setting in its
  menu). On the CD systems the region sets the console's country code.
- Quick saves are kept per game and region, because the core cannot load a
  state from another region. Existing saves (all USA) keep working. On the
  Universe BIOS a save belongs to the game, not to the `neogeo.zip`: picking a
  zip with another Universe BIOS version finds the same save. The save
  remembers the BIOS version; loading it under another version works but shows
  a notice. Universe BIOS saves from earlier releases are still found and move
  to the new place the next time you save. At most five saves are kept, as
  before.

## [0.4.15] - 2026-12-17

### Fixed

- Audio recovery: when "Resume audio" replaces the sound output, the old
  output now stops for good before the new one plays. Before, an old output
  that came back to life could run next to the new one and make the game run
  too fast.
- The diagnostic stats now report the length of the last CD fast-forward
  (`cdSkip.lastFrames`); it used to be zeroed before it could be read.
- The page no longer stays blank when the isolation service worker never
  becomes active (GitHub Pages, first visit). After 8 seconds neoweb starts in
  limited mode (no CD games) and the library says so; it does not reload by
  itself. If the setup finishes later, the notice says that a reload enables CD
  games. The library also says when CD games cannot work at all (no HTTPS,
  service workers or browser storage).
- A page load that fails inside the service worker now shows a short "could not
  be loaded" page with a retry link.
- The error overlays and the "Sound stopped" overlay can be operated with a
  gamepad (D-pad or stick, A) and with the arrow keys; a failed start now
  focuses "Back to library". Nothing reaches the game meanwhile, and a button
  or key already held when the overlay appears does not press anything.

## [0.4.14] - 2026-12-17

### Changed

- The emulator core is built with link-time optimisation: about 6-8 % less
  CPU per frame (measured in Node on an Apple M4), for 8 KB more download
  (gzip). Save states made with 0.4.13 still load.
- Fast CD loading is faster: the fast-forward no longer waits about 4 ms
  between its slices. From the first data sector (the loading screen) to the
  end of the fast-forward, measured on an Apple M4: one test disc 1.9 -> 1.2 s,
  another 3.7 -> 2.0 s. The CD BIOS animation before it is unchanged.
- Loading a quick save on the worker path no longer copies the state on the
  main thread first (about 7.8 MB for a CD game): the bytes read from the
  browser storage are handed to the engine worker directly.
- The public repository now includes this changelog.

### Fixed

- A truncated `.neo` file (one that holds less ROM data than its header
  lists, for example an incomplete download) is now refused before the core
  reads it, with "the .neo file is truncated" as the reason. The core used to
  read past the end of the file. A file without the NEO header now says so
  too. Worker and `?engine=main`.
- A lone controller that the browser lists as second, third or fourth is now
  player 1 and can open the menu. Each controller takes the lowest free player
  number when first seen and keeps it until it disconnects; player 2 does not
  move up when player 1 disconnects.
- Every controller can now open the menu with Start+Select and navigate and
  close it, not only player 1's. Both buttons must be held on the same
  controller.
- The engine modules no longer point at source maps that are not shipped, on
  the published site and on the dev server, so DevTools no longer reports 404s
  for them.

### Removed

- Unused code: the `screenshot()` method of the engine SDK (and the app's stub
  for it, which only rejected), the `progress` events of the ZIP disc staging
  path with the player's progress bar (the app streams discs and never used
  that path), and the `ms`-prefixed fullscreen calls.

## [0.4.13] - 2026-12-16

### Changed

- Loading a quick save keeps the current battery-backed saves (NVRAM, memory
  card, cartridge SRAM, CD backup RAM) instead of restoring the copies inside
  the quick save, so an older quick save no longer rolls back memory card and
  CD saves made since. An MVS game's own copy of its backup data in work RAM
  is still restored with the quick save and may win, for example over newer
  high scores. Existing quick saves still load.
- The engine worker script is no longer downloaded again on every game start
  in the published build: its file name already changes with each release,
  so the per-start cache buster now applies to the dev server only.

### Fixed

- A failure inside the emulator core (a WebAssembly trap) no longer leaves
  the frame loop throwing on every tick with no message. The game stops after
  the first failed call, the player shows "The emulator stopped" with the
  reason and keeps the menu closed, and no save data is written from the
  broken core any more (the last good write stays). Worker and
  `?engine=main`.
- An `irrmaze.zip` that cannot be loaded for The Irritating Maze now fails
  the boot with a clear message. The core also unloads the main BIOS when the
  auxiliary one fails, and the result was ignored, so the game started
  without a BIOS.
- A game whose boot finishes while its tab is in the background now starts
  paused with the menu open on both engine paths. The worker path used to
  pause only after the engine's start event came back, and the main-thread
  path paused but kept reporting RUNNING.
- Engine files are now loaded with the release in their URL, so the
  10-minute browser cache can no longer combine engine files from two
  releases right after a deploy. A tab opened before a deploy that can no
  longer find its worker file now says that neoweb was updated and asks for
  a reload, instead of reporting a crashed worker.
- Save states keep working after the browser drops the IndexedDB connection
  without telling the page (seen on iOS after the app was in the background):
  the dead connection is no longer kept, and the action retries once on a new
  one instead of failing every save and load until a reload.
- A cartridge on a CD system is now blocked on the start page with a note,
  instead of failing when the player boots.
- A manually chosen system is no longer forgotten after closing a game.
- A file dropped beside the ROM and BIOS rows is no longer opened by the
  browser, which lost the selection.
- Esc in webkit fullscreen (older iPad) no longer opens the menu as if the
  player were windowed.

## [0.4.12] - 2026-12-16

### Fixed

- Leaving a game no longer can lose its last NVRAM, cartridge SRAM, memory
  card or CD backup RAM write: the worker was terminated 1.5 s after Close
  whether the write had finished or not. It now ends only after the write
  settled (at most 10 s), and the next game waits for it before reading the
  save files. The `?engine=main` path waits the same way.
- A save file that cannot be restored (unreadable, or a wrong size) is no
  longer overwritten with the core's empty data on the next pause or timer
  tick; it is left untouched for the session and the player shows a notice.
- Savedata is written only when it changed, and only the regions the system
  uses (NVRAM on MVS/Universe BIOS, cartridge SRAM and memory card on
  cartridge systems, backup RAM on CD systems), as the core itself decides.
  An AES or CD session no longer rewrites an arcade `nvram.bin`, and an
  unchanged region no longer overwrites a newer file from another tab.
- Write errors are no longer swallowed: the player shows a "Game save data
  problem" notice (once per failure streak) and logs a warning.
- Browsers without `createWritable()` (Safari before 26) now write savedata
  through `createSyncAccessHandle()` in the worker. Not verified on a real
  Safari before 26 (no iOS 18 runtime here); the main-thread fallback
  engine has no such path and shows the notice instead.
- Closing, reloading or leaving the tab (`pagehide`) and hiding it now start
  a savedata write at once instead of waiting for the 15 s timer. A browser
  may still end the page before the write finishes; the timer and the pause
  write remain the safety net.

## [0.4.11] - 2026-12-16

### Fixed

- CD games no longer overflow the core's CD audio mix buffer when the audio
  device runs above ~60.6 kHz (88.2/96/192 kHz outputs). The shim now runs its
  own copy of the resample-and-mix step with buffers sized for 768 kHz; on its
  own this change leaves output at 44.1/48/60 kHz bit-identical (the CD music
  speed fix below then changes CD audio at rates other than 44.1 kHz). Checked with an AddressSanitizer
  build at 96, 192 and 768 kHz (the old build fails at 96 kHz).
- CD music (CDDA) no longer plays too fast when the audio device does not run
  at 44.1 kHz: it played at output rate / 44100 speed (8.8 % fast at 48 kHz,
  2.18x at 96 kHz). The shim now pulls CD audio at its native 44.1 kHz and
  resamples it to the device rate. Output at 44.1 kHz and cartridge audio at
  every rate are bit-identical to before.
- Fast CD loading no longer runs on for up to 30 frames after a load: it now
  ends on the first frame with sound and plays it, so the start of title and
  level music (up to 0.3 s on a test disc) and inputs in that window are no
  longer lost. Silent load gaps still do not end it, and a silent game start
  still ends it after 30 frames. The CD BIOS animation is unchanged.
- The WASM build now force-resets the libchdr clone to its pin, like the core.
- Save and Load state no longer wait for the browser's persistent-storage
  answer, which could hang them in Firefox.
- The page now starts when the browser blocks all site storage (all cookies
  blocked) instead of staying blank.
- Closing a game now steps back in the history instead of adding an entry, so
  Back from the library no longer shows "No ROM selected". Opening `#/play`
  without a selected game (Forward, reload, bookmark) shows the library.
- The window title keeps the game name while playing.
- On-screen controls: every group and face button gets its own compositing
  layer, aimed at neighbouring buttons flickering on a press in Chrome on
  Android (not verified on the affected device). The d-pad no longer blurs the
  picture behind it.

### Removed

- The unused `geowasm_disc_unzip` shim export (disc ZIPs are staged by
  `geolith.disc.ts`).

## [0.4.10] - 2026-12-16

### Changed

- Core options card now sits inside the landing grid so the gap above it
  matches the gap between the Library and System cards at desktop and mobile
  widths; the "CD" and "Hacks" group headings now use the same typography as
  the System "Hardware" heading.
- Fast CD loading and Overclock are always shown and adjustable on every
  system, including cartridge systems. The switches show and persist the
  stored preference across system switches; the engine mapping still ignores
  CD fast-forward on cartridges.
- README and BIOS hints no longer claim older `neocd.zip` sets or a second
  `neocdz.zip` for the CD front/top loaders. MAME `neocd.zip` includes
  `000-lo.lo` and is the only BIOS zip needed there; the only second BIOS is
  `irrmaze.zip` for The Irritating Maze. Removed the false "only if
  `000-lo.lo` is missing" README table cells and the outdated paragraph.

## [0.4.9] - 2026-12-16

### Changed

- Fast CD loading now fast-forwards any decoded CD data sector — BIOS boot,
  CD player and game loads — immediately, with the loading progress still
  rendered and visibly advancing at high speed. The game-start/vector-table
  gate and its core patch were removed, so the emulator core is back to clean
  upstream, and the option note now describes fast-forwarding CD loading
  screens with progress visible and the experimental caveat that CD data reads
  during play may also be fast-forwarded (no snackbar or badge). Measured on
  desktop Chromium (worker path, off → on): first CHD image 28.98 s → 17.37 s
  (40.1 % less wall time), second CHD image 38.17 s → 19.07 s (50.0 %),
  loose cue/bin image 38.17 s → 19.37 s (49.2 %);
  progress screenshots stayed distinct and the console stayed clean.
- Removed the rolling skipped-frame budget, cooldown and calm-frame safeguards
  from the CD fast-forward; it now runs until 30 consecutive frames without a
  decoded CD data sector. Neo Geo CD has no FMV, so the safeguards were not
  needed. The 6 ms pump slices, discarded fast-forward audio with silence
  pacing, pump error guard and pause/menu/reset/save-state cleanup remain.

## [0.4.8] - 2026-12-15

### Changed

- Renamed the experimental "Skip CD loading" core option to "Fast CD loading
  (experimental)"; the internal `cdSkipLoading` option key and stored
  preference are unchanged. CD loading is now a real speed/fast-forward hack:
  the loading animation and progress keep rendering and advance at high speed
  instead of being frozen or black.
- Removed the top "Skipping CD loading…" snackbar/badge, its player event
  handling and its CSS; the regular hint/toast styling is unchanged.

### Fixed

- Fast CD loading now engages only once the game has started (core vector-table
  gate), never during the BIOS boot animation or the CD player UI, and the
  removed warm-up threshold is no longer needed. A long load shows visibly
  advancing loading progress rather than a frozen frame.

## [0.4.7] - 2026-12-15

### Fixed

- Skip CD loading now engages only after sustained data-sector decoding during
  a load. Brief CD-player and boot reads no longer flash the screen black or
  show the skip snackbar before the CD player UI appears.
- While a skip is active the last frame stays frozen on screen instead of the
  framebuffer being cleared to black.
- The persistent "Skipping CD loading…" snackbar now uses the same hint/toast
  styling and top-center slot as the "Esc or M opens the menu." hint.

## [0.4.6] - 2026-12-15

### Added

- A non-interactive top "Skipping CD loading…" status badge appears while the
  CD loading skip is active, stays visible while the skip continues, hides in
  menus and overlays, and disappears when gameplay resumes or the skip ends.

### Fixed

- CD front/top loaders (`cdf`/`cdt`) now accept a single current MAME
  `neocd.zip` that contains `000-lo.lo`; selecting only `neocd.zip` no longer
  reports a missing second BIOS or blocks Start. Older `neocd.zip` sets without
  `000-lo.lo` still require `neocdz.zip` as the second BIOS for `000-lo.lo`.

## [0.4.5] - 2026-12-15

### Fixed

- Skip CD loading now actually fast-forwards CD loading screens instead of
  only blanking the picture for several seconds without saving time. The skip
  runs in its own yielding 6 ms pump independent of the 60 Hz display tick, so
  it is sped up by CPU throughput while pause/menu still freezes it and Resume
  completes it; a normal load finishes without a cooldown and only the
  safety-frame abort waits before retrying. On a real CD image the
  measured loading sequence completed in 804 frames in about 1.9 s instead of
  about 13.6 s (roughly 85 % less wall time). The flag stays experimental
  because it may also trigger on streamed data during play.

### Removed

- CD speed hack option: removed from the landing page, app options, SDK and
  engine/shim. Measurement on a real disc showed no load-time or frame-count
  improvement and slightly higher CPU cost. Old saved `cdSpeedHack` values are
  ignored safely; all CD systems, including `cdu`, now expose only Skip CD
  loading (plus Overclock under Hacks).

## [0.4.4] - 2026-12-15

### Added

- Core options on the landing page: a collapsed "Core options" panel at the
  bottom adds CD-only switches for "Skip CD loading (experimental)" (may also
  trigger on streamed data during play) and "CD speed hack" (not available
  with CD Universe BIOS `cdu`), plus "Overclock (hack)" under Hacks for every
  system. All options default off, persist as JSON in
  `localStorage['neoweb.coreOptions']` (corrupt values fall back per field,
  storage failures are ignored), and are hidden/disabled for cartridge systems;
  `cdu` disables only the speed hack while keeping its stored preference. The
  effective values are passed to both the worker and `?engine=main` SDK boots,
  and all switches and the summary keep 44 px touch targets with descriptive
  notes (`app/src/core-options.ts`, `app/src/views/landing.ts`,
  `app/src/views/player.ts`).

## [0.4.3] - 2026-12-14

### Changed

- On-screen controls sit better in the thumb arc: phone portrait centres the
  d-pad and face clusters at 75 % of the player height (about 143 px above the
  bottom edge at 390×844) with a clamp that keeps them clear of the
  Start/Select pills on very short screens, and touch landscape places both
  clusters at 58 % of the height instead of dead centre, also clamped above the
  pills. A desktop mouse or trackpad keeps them centred, and Start/Select, the
  utility cluster and safe-area handling are unchanged.

## [0.4.2] - 2026-12-14

### Changed

- New app icon: the monogram is replaced by a flat arcade joystick
  (red ball, white shaft, dark connector and a rounded base slab with a lighter
  rim) drawn as SVG and regenerated for all five install assets. File names,
  sizes and manifest entries are unchanged.

## [0.4.1] - 2026-12-14

### Fixed

- A long game title in the Session menu now truncates with an ellipsis instead
  of widening the menu card and making the page scroll sideways; the title
  keeps its single line on desktop and phone-sized screens.

### Changed

- BIOS hints name the archive and every member the selected system needs
  instead of only the archive name. They state that the Universe BIOS must be
  4.0 (`uni-bios_4_0.rom`; other versions are not supported) and give the
  US-region cartridge members. The landing page's `BIOS expected:` line and the
  README BIOS table list the same names for MVS, Universe BIOS, AES, the CD
  variants and The Irritating Maze, including the second `neocdz.zip` BIOS
  (`000-lo.lo`) for the CD front/top loaders.

## [0.4.0] - 2026-12-14

### Added

- App icon and favicon: a generated monogram (pixel-stepped white "N" with one
  red accent on `#050506`) ships as `app/public/icons/icon.svg` (also the SVG
  favicon), 192 and 512 PNGs, a maskable 512 and a square, opaque 180
  `apple-touch-icon`, all rendered from one vector geometry
  (`app/public/icons/`).
- Web app manifest (`app/public/manifest.webmanifest`): name, short name,
  description, relative `start_url`/`scope`, `display: "standalone"`, the app
  theme colours and the 192/512 plus maskable icons, linked from
  `app/index.html`.
- Install and standalone: `index.html` carries the manifest, SVG favicon,
  touch-icon and iOS `apple-mobile-web-app-*` meta, so an installed neoweb
  opens without browser chrome on iOS, Android and desktop. No offline cache
  and no custom install prompt.

## [0.3.2] - 2026-12-14

### Added

- Gamepad menu navigation: D-pad or left stick moves the highlight in DOM order
  (up/left previous, down/right next, wrapping), A activates the focused
  control, and B or Start closes the menu. Disabled entries (Save/Load while
  busy or without a save) are skipped, a held direction repeats after 350 ms
  and every 120 ms after that, and Start only closes once the Start+Select
  gesture that opened the menu has been released. Opening the menu with the pad
  paints the focus ring on Resume (`app/src/player/menu-nav.ts`,
  `app/src/player/gamepad.ts`, `app/src/views/player.ts`).

### Changed

- The gamepad poller now keeps running while the menu is open instead of being
  stopped with the pause, so a controller-only player can open, navigate,
  activate and close the menu without touching mouse, keyboard or screen. In
  menu mode it sends no game masks, and after the menu closes it latches until
  every mapped button is released, so the A/B/Start used in the menu cannot
  leak into the game (`app/src/player/gamepad.ts`).
- Arrow keys move the menu focus the same way and no longer scroll the page;
  Tab/Shift+Tab, Enter/Space and Esc/M keep working. Gamepad focus gets an
  explicit `is-pad-focus` ring because a programmatic focus from the poller is
  not `:focus-visible`; pointer or keyboard interaction clears it
  (`app/src/views/player.ts`, `app/src/styles.css`).

## [0.3.1] - 2026-12-14

### Changed

- Save state and Load state close the Session menu on the tap, like Reset,
  instead of leaving it open until the IndexedDB request settles. Save resumes
  the game at once and finishes in the background; Load keeps the game paused
  until the state has been applied (or the attempt has failed), then resumes,
  so no frame of the live state runs in between. Both toast the outcome
  ("State saved", "State loaded" or the error), and Load stays disabled without
  a compatible save (`app/src/views/player.ts`).
- The Session action "Reset console" is now "Reset game": the MVS is arcade
  hardware, not a console. Behaviour is unchanged (`app/src/views/player.ts`).

## [0.3.0] - 2026-12-13

### Added

- Dead-audio detection with recovery: a 250 ms watchdog detects an
  `AudioContext` that still reports `running` while the ring consumer has been
  frozen for 3 s, pauses the game and shows a "Sound stopped" overlay. **Resume
  audio** retries the context, then a new worklet node on the same ring, then a
  new `AudioContext` on the same ring (refused if the device changed sample
  rate); **Continue without sound** resumes the game with a persistent
  "Sound off · retry" badge; **Back to library** leaves the game. Mute, volume
  0, the menu and a hidden tab never trip it, and a worklet that never worked
  is not detected (`app/src/player/audio-liveness.ts`,
  `app/src/player/worker-engine.ts`, `app/src/views/player.ts`).

### Changed

- The README and documentation describe save states as they are: states in IndexedDB
  with a core-version gate, OPFS for NVRAM/cartridge SRAM/memory card/CD backup
  RAM, and the five-game cap.

## [0.2.0] - 2026-12-13

### Added

- Quick save states: the Session menu saves and loads one state per game in
  IndexedDB (one record per selected ROM/BIOS set, five games max, oldest
  evicted), with Save/Load disabled while a request is in flight. Loading a save
  is refused, never the save dropped, when the running Geolith core did not
  write it: the message names both core versions. Blocked storage (private mode)
  and quota failures surface as toasts instead of an unhandled rejection.

## [0.1.1] - 2026-12-13

### Changed

- CD BIOS archives are no longer unwrapped: a zip that only contains another
  zip fails the member check with the missing-member message, so a flat MAME
  set is required (`neocdz.zip` holding `neocd.bin` and `000-lo.lo`).
- Reproducible WASM builds: the Geolith build maps the Geolith and libchdr
  source paths out of `__FILE__` with `-ffile-prefix-map`, so builds at
  different local checkout paths are byte-identical and no absolute path is
  embedded in the wasm. CI and Docker run the same script but were not
  exercised here.
- The WASM build now requires Emscripten 7.0.1 exactly and refuses any other
  version.

### Fixed

- The landing drop summary counts only the files that actually landed in a BIOS
  slot: a valid BIOS plus skipped files reports `Added: 1 of 2 files` (or `1 of
  3` with two skips), a second BIOS family discarded from the same pick is not
  counted as added, and a lone stray stays `Ignored`.
- The CRT scanline overlay re-lays out when `devicePixelRatio` changes (window
  moved to another display, browser zoom) without a resize.

## [0.1.0] - 2026-12-10

First tagged release, on the Geolith 0.5.1 core.

### Added

- Landing page with per-field validation for ROMs, BIOS archives and CD
  images: duplicate-file notes, disc-on-cartridge warnings and focus on the
  first invalid field.
- Optional CRT scanline overlay (off by default, remembered per browser).
- CD and CHD streaming from local files, including cue sheets and multi-file
  disc images.
- Audio ring with an audio-clock pacer and a wall-clock fallback when the
  audio clock stalls.
- Touch OSD with control rails, a two-finger menu, pseudo-fullscreen and a
  landscape notice on small screens.
- Start-guard watchdog and worklet load timeout, so a hung file read or audio
  module cannot leave the page stuck on "Checking…" or "Loading engine…".
- BIOS safety checks: cartridge/CD negative markers, inline retryable errors
  and no completeness or CRC enforcement.

### Known limits

- No save-state UI yet; memory card and backup RAM are persisted in the
  browser.
- The core is pinned at Geolith 0.5.1 and only updated on upstream releases.
- AudioWorklet is required for sound; browsers that cannot load it show an
  error instead of starting muted.
- CD audio tracks and multi-file disc selection have only been verified on a
  limited set of devices.
- Tests run locally only; no CI runs on push.
