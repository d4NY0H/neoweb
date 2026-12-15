export const DEFAULT_GEOLITH_OPTIONS = {
    system: 'uni',
    region: 'us',
    unihw: 'mvs',
    inputMode: 'auto',
    renderFilter: 'pixelated',
    overscanMask: 8,
    freeplay: false,
    settingMode: false,
    memcard: true,
    memcardWriteProtect: false,
    rawPalette: false,
    adpcmWrap: true,
    overclock: false,
    cdSkipLoading: false,
    cdSpeedHack: false,
    volume: 1.0,
    gamepads: true,
    logLevel: 'info',
};
/** Numeric ids matching enum geo_loglevel in geo.h (`off` is above GEO_LOG_SCR). */
export const GEOLITH_LOG_LEVEL_IDS = {
    debug: 0,
    info: 1,
    warn: 2,
    error: 3,
    off: 5,
};
/** Numeric ids matching the SYSTEM_ and REGION_ defines in geo.h. */
export const GEOLITH_SYSTEM_IDS = {
    aes: 0,
    mvs: 1,
    uni: 2,
    cdf: 3,
    cdt: 4,
    cdz: 5,
    cdu: 6,
};
export const GEOLITH_REGION_IDS = {
    us: 0,
    jp: 1,
    as: 2,
    eu: 3,
};
/** Numeric ids matching INPUT_MODE_* in scripts/shim/geo_shim.c. */
export const GEOLITH_INPUT_MODE_IDS = {
    auto: 0,
    joystick: 1,
    mahjong: 2,
    '4p': 3,
};
export const GEOLITH_OPTIONS_SCHEMA = {
    type: 'object',
    additionalProperties: false,
    properties: {
        system: {
            type: 'string',
            enum: ['aes', 'mvs', 'uni', 'cdf', 'cdt', 'cdz', 'cdu'],
            default: 'uni',
            description: 'Hardware to emulate: aes (console, aes.zip), mvs (arcade, neogeo.zip), uni (Universe BIOS, neogeo.zip), or the experimental CD systems cdf/cdt (neocd.zip + neocdz.zip) and cdz/cdu (neocdz.zip). Unset, the cartridge systems are inferred from the BIOS zip.',
        },
        region: {
            type: 'string',
            enum: ['us', 'jp', 'as', 'eu'],
            default: 'us',
            description: 'Hardware region.',
        },
        unihw: {
            type: 'string',
            enum: ['aes', 'mvs'],
            default: 'mvs',
            description: 'Hardware the Universe BIOS should detect (system: uni only).',
        },
        inputMode: {
            type: 'string',
            enum: ['auto', 'joystick', 'mahjong', '4p'],
            default: 'auto',
            description: 'Input devices: auto (special controllers from the game database), joystick, mahjong, or 4p (NEO-FTC1B, MVS + JP/AS only).',
        },
        renderFilter: {
            type: 'string',
            enum: ['pixelated', 'smooth'],
            default: 'pixelated',
            description: 'Canvas scaling filter: pixelated for crisp pixels, smooth for linear filtering.',
        },
        overscanMask: {
            type: 'integer',
            enum: [0, 4, 8, 12, 16],
            default: 8,
            description: 'Pixels of overscan masked on each edge (8 = standard 304x224 picture).',
        },
        freeplay: {
            type: 'boolean',
            default: false,
            description: 'MVS freeplay DIP switch (play without coins).',
        },
        settingMode: {
            type: 'boolean',
            default: false,
            description: 'MVS setting-mode DIP switch (hardware settings menu at boot).',
        },
        memcard: {
            type: 'boolean',
            default: true,
            description: 'Emulate an inserted memory card.',
        },
        memcardWriteProtect: {
            type: 'boolean',
            default: false,
            description: 'Write-protect the emulated memory card.',
        },
        rawPalette: {
            type: 'boolean',
            default: false,
            description: 'Use the raw palette instead of the resistor network palette.',
        },
        adpcmWrap: {
            type: 'boolean',
            default: true,
            description: 'ADPCM accumulator wrap. Disable to fix sound effects in a few buggy games (Ganryu, Nightmare in the Dark).',
        },
        overclock: {
            type: 'boolean',
            default: false,
            description: 'Overclock hack: disable the 68K clock divider. Can affect timing-dependent behaviour.',
        },
        cdSkipLoading: {
            type: 'boolean',
            default: false,
            description: 'CD systems only, experimental: fast-forward CD loading screens. May also trigger on streamed data during gameplay.',
        },
        cdSpeedHack: {
            type: 'boolean',
            default: false,
            description: 'CD systems only: patch CD BIOS busy-wait loops to speed up loading. Forced off for the Universe BIOS (cdu).',
        },
        volume: {
            type: 'number',
            default: 1.0,
            minimum: 0,
            maximum: 1,
            description: 'Master audio volume.',
        },
        gamepads: {
            type: 'boolean',
            default: true,
            description: 'Poll connected gamepads (standard mapping) each frame.',
        },
        logLevel: {
            type: 'string',
            enum: ['debug', 'info', 'warn', 'error', 'off'],
            default: 'info',
            description: 'Lowest core log level printed to the console. debug adds per-write hardware tracing (thousands of lines per second).',
        },
    },
};
//# sourceMappingURL=geolith.options.js.map