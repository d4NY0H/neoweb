import { GEOLITH_OPTIONS_SCHEMA } from './geolith.options.js?v=0.4.13';
export const manifest = {
    id: 'geolith',
    version: '0.1.0',
    name: 'Geolith (WebAssembly)',
    description: 'Geolith — a highly accurate SNK Neo Geo AES/MVS emulator — compiled to WebAssembly. Loads TerraOnion .neo cartridge images plus a MAME-format BIOS zip.',
    artifacts: {
        wasm: 'geolith/geolith.wasm',
        js: 'geolith/geolith.js',
    },
    assets: [
        {
            key: 'rom',
            mountPath: '/rom.neo',
            required: true,
            accept: ['.neo', '.zip'],
            description: 'Neo Geo cartridge in TerraOnion NeoSD .neo format (convert MAME sets with NeoBuilder), or — for the experimental CD systems — a zip of the disc image (.cue + .bin).',
        },
        {
            key: 'bios',
            mountPath: '/bios.zip',
            required: true,
            accept: ['.zip'],
            description: 'MAME-format BIOS zip: neogeo.zip for MVS/Universe BIOS mode, aes.zip for AES console mode, neocd.zip for cdf/cdt and neocdz.zip for cdz/cdu.',
        },
        {
            key: 'bios2',
            mountPath: '/bios2.zip',
            required: false,
            accept: ['.zip'],
            description: 'Auxiliary BIOS zip: irrmaze.zip for The Irritating Maze (supplies 236-bios.sp1).',
        },
    ],
    input: 'geolith',
    video: { baseWidth: 304, baseHeight: 224, aspect: '4:3' },
    options: GEOLITH_OPTIONS_SCHEMA,
    capabilities: { saveStates: true, sram: true, coreSelectable: false },
};
export default manifest;
//# sourceMappingURL=geolith.manifest.js.map