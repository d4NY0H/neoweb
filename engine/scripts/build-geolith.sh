#!/usr/bin/env bash
set -euo pipefail

# Build Geolith (Neo Geo AES/MVS emulator) to WebAssembly with Emscripten.
#
# Unlike FBNeo/BlastEm, Geolith needs no upstream-makefile surgery: the core
# is pure C11 with vendored deps (miniz, speex resampler) and a pre-generated
# m68kops.c, so we compile the enumerated source list directly with emcc and
# link our shim (scripts/shim/geo_shim.c) in place of the Jolly Good frontend
# (jg.c).
#
# Outputs: dist/geolith/geolith.js (MODULARIZE factory `createGeolithModule`)
#          dist/geolith/geolith.wasm

PROJECT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
BUILD_DIR="${PROJECT_DIR}/.tmp/geolith-build"
SRC_DIR="${BUILD_DIR}/geolith"
OUT_DIR="${PROJECT_DIR}/dist/geolith"

GEOLITH_REPO="${GEOLITH_REPO:-https://gitlab.com/jgemu/geolith.git}"
# Geolith 0.5.1 (2026-11-28): CD asset ingestion + geo_vfs layer
GEOLITH_VERSION="0.5.1"
GEOLITH_REF="${GEOLITH_REF:-5854fb2d8acc1f0220472ff4ddf6174c329a0b5e}"

# libchdr (rtissera fork): BSD-3-Clause, provides chd_open_core_file() which
# geo_chd.c uses to read CHDs through geo_vfs (no stdio in the wasm build).
# Its own deps (miniz 3.1.2, LZMA 26.02, zstd 1.6.0, dr_flac) are vendored in
# that repo and are cloned with it. Pinned for reproducible builds.
LIBCHDR_REPO="${LIBCHDR_REPO:-https://github.com/rtissera/libchdr.git}"
LIBCHDR_REF="${LIBCHDR_REF:-72db197125ab29f1ef3bec4066884ec0e10851c8}"
CHDR_DIR="${BUILD_DIR}/libchdr"

OPT="${GEOLITH_OPT:--O2}"

mkdir -p "${BUILD_DIR}" "${OUT_DIR}"

# --- Fetch pinned source ----------------------------------------------------
if [ ! -d "${SRC_DIR}/.git" ]; then
    echo "Cloning geolith..."
    git clone "${GEOLITH_REPO}" "${SRC_DIR}"
fi
git -C "${SRC_DIR}" fetch --quiet origin "${GEOLITH_REF}" || true
git -C "${SRC_DIR}" checkout --quiet "${GEOLITH_REF}"

if [ ! -d "${CHDR_DIR}/.git" ]; then
    echo "Cloning libchdr..."
    git clone "${LIBCHDR_REPO}" "${CHDR_DIR}"
fi
git -C "${CHDR_DIR}" fetch --quiet origin "${LIBCHDR_REF}" || true
git -C "${CHDR_DIR}" checkout --quiet "${LIBCHDR_REF}"

cd "${SRC_DIR}"

# --- Source list (mirrors CSRCS in upstream Makefile, CHD enabled) ----------
CORE_SRCS=(
    src/m68k/m68kcpu.c
    src/m68k/m68kops.c
    src/ymfm/ymfm_adpcm.c
    src/ymfm/ymfm_opn.c
    src/ymfm/ymfm_ssg.c
    src/z80/z80.c
    src/geo.c
    src/geo_cd.c
    src/geo_chd.c
    src/geo_disc.c
    src/geo_lc8951.c
    src/geo_lspc.c
    src/geo_m68k.c
    src/geo_memcard.c
    src/geo_mixer.c
    src/geo_neo.c
    src/geo_rtc.c
    src/geo_serial.c
    src/geo_vfs.c
    src/geo_ymfm.c
    src/geo_z80.c
    deps/miniz/miniz.c
    deps/speex/resample.c
)

# libchdr + its bundled deps (CD codecs: cdlz=LZMA, cdzl=zlib, cdzs=zstd,
# cdfl=FLAC via vendored dr_flac). AVHuff/huff are needed by the codec table.
CHDR_SRCS=(
    "${CHDR_DIR}/src/libchdr_bitstream.c"
    "${CHDR_DIR}/src/libchdr_cdrom.c"
    "${CHDR_DIR}/src/libchdr_chd.c"
    "${CHDR_DIR}/src/libchdr_codec_avhuff.c"
    "${CHDR_DIR}/src/libchdr_codec_cdfl.c"
    "${CHDR_DIR}/src/libchdr_codec_cdlz.c"
    "${CHDR_DIR}/src/libchdr_codec_cdzl.c"
    "${CHDR_DIR}/src/libchdr_codec_cdzs.c"
    "${CHDR_DIR}/src/libchdr_codec_flac.c"
    "${CHDR_DIR}/src/libchdr_codec_huff.c"
    "${CHDR_DIR}/src/libchdr_codec_lzma.c"
    "${CHDR_DIR}/src/libchdr_codec_zlib.c"
    "${CHDR_DIR}/src/libchdr_codec_zstd.c"
    "${CHDR_DIR}/src/libchdr_huffman.c"
    "${CHDR_DIR}/src/libchdr_flac.c"
    "${CHDR_DIR}/deps/lzma-26.02/src/LzmaDec.c"
    "${CHDR_DIR}/deps/zstd-1.6.0/zstddeclib.c"
)

CFLAGS=(
    "${OPT}"
    -std=c11
    -Isrc
    -Ideps           # <speex/speex_resampler.h>
    -Ideps/miniz     # <miniz.h>
    -Ideps/dr        # dr_flac.h (CD audio, unused but compiled)
    -DHAVE_CHDR
    # libchdr: system zlib (Emscripten port) instead of its bundled miniz, so
    # the miniz.c compiled for geolith stays the only mz_* definition. The
    # bundled LZMA/zstd/dr_flac deps are compiled from the libchdr tree.
    -DCHDR_SYSTEM_ZLIB
    -DWANT_RAW_DATA_SECTOR=1
    -DWANT_SUBCODE=1
    -DVERIFY_BLOCK_CRC=1
    -DMINIZ_NO_ZLIB_COMPATIBLE_NAMES
    -I"${CHDR_DIR}/include"
    -I"${CHDR_DIR}/deps/lzma-26.02/include"
    -I"${CHDR_DIR}/deps/zstd-1.6.0"
)

EXPORTED_FUNCS='_malloc,_free'

LDFLAGS=(
    "${OPT}"
    --no-entry
    -sMODULARIZE=1
    -sEXPORT_NAME=createGeolithModule
    -sENVIRONMENT=web,node  # node: enables the headless smoke test harness
    -sALLOW_MEMORY_GROWTH=1
    -sINITIAL_MEMORY=134217728   # 128MB: biggest .neo carts are ~96MB
    -sMAXIMUM_MEMORY=1073741824  # 1GB: Neo Geo CD images are staged in MEMFS
    -sSTACK_SIZE=1048576
    # MEMFS stays enabled: the CD path streams cue/bin images into /disc/
    # from JS (geolith.disc.ts) instead of allocating them a second time in C.
    -sFORCE_FILESYSTEM=1
    -sEXPORTED_FUNCTIONS="${EXPORTED_FUNCS}"
    -sEXPORTED_RUNTIME_METHODS=HEAPU8,HEAP16,HEAPU32,ccall,FS
    -sUSE_ZLIB=1                 # Emscripten zlib port, used by libchdr
)

# geo_cue.c defines dr_flac's implementation, and libchdr bundles a *different*
# dr_flac version for its FLAC/CD-flac codecs. Both would export the same
# drflac_* symbols, so compile geo_cue.c on its own with every dr_flac symbol
# renamed (consistent within that translation unit; no ABI is shared).
OBJ_DIR="${BUILD_DIR}/obj"
mkdir -p "${OBJ_DIR}"
DRFLAC_RENAMES=()
while IFS= read -r symbol; do
    DRFLAC_RENAMES+=("-D${symbol}=geolith_${symbol}")
done < <(grep -oE 'drflac_[A-Za-z0-9_]+' "${SRC_DIR}/deps/dr/dr_flac.h" | sort -u)
echo "Compiling geo_cue.c with ${#DRFLAC_RENAMES[@]} renamed dr_flac symbols..."
emcc "${CFLAGS[@]}" "${DRFLAC_RENAMES[@]}" -c src/geo_cue.c -o "${OBJ_DIR}/geo_cue.o"

echo "Compiling Geolith core + shim with emcc..."
emcc \
    "${CFLAGS[@]}" \
    "${CORE_SRCS[@]}" \
    "${CHDR_SRCS[@]}" \
    "${OBJ_DIR}/geo_cue.o" \
    "${PROJECT_DIR}/scripts/shim/geo_shim.c" \
    "${LDFLAGS[@]}" \
    -o "${OUT_DIR}/geolith.js"

echo "Built artifacts:"
ls -lh "${OUT_DIR}/geolith.js" "${OUT_DIR}/geolith.wasm"
