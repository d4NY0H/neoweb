#!/usr/bin/env bash
set -euo pipefail

# Local wrapper: run the Geolith WASM build inside Docker (emscripten/emsdk).

PROJECT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
BUILD_SCRIPT="/workspace/scripts/build-geolith.sh"

# The image tag follows GEOLITH_EMCC_VERSION in scripts/build-geolith.sh, the
# same value the script itself checks against `emcc --version`. Reading it here
# keeps the Docker image and the hard pin from ever disagreeing.
EMCC_VERSION="$(sed -n 's/^GEOLITH_EMCC_VERSION="\([0-9][0-9]*\.[0-9][0-9]*\.[0-9][0-9]*\)"$/\1/p' "${PROJECT_DIR}/scripts/build-geolith.sh")"
if [ -z "${EMCC_VERSION}" ]; then
    echo "build-geolith-docker: cannot read GEOLITH_EMCC_VERSION from scripts/build-geolith.sh" >&2
    exit 1
fi

echo "Building Geolith WASM via Docker (Emscripten ${EMCC_VERSION})..."
docker run --rm \
    -v "$PROJECT_DIR:/workspace" \
    -w /workspace \
    -e GEOLITH_ALLOW_EMCC_MISMATCH \
    "emscripten/emsdk:${EMCC_VERSION}" \
    bash -c "
      set -euo pipefail
      test -x $BUILD_SCRIPT || chmod +x $BUILD_SCRIPT
      $BUILD_SCRIPT
    "
