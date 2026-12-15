#!/bin/sh
# ffmpeg.wasm single-thread core (binary, not stored in git).
# Single-thread build is required: workers.dev has no SharedArrayBuffer.
set -e
cd "$(dirname "$0")/../public/vendor"
curl -L -o ffmpeg-core.wasm https://unpkg.com/@ffmpeg/core-st@0.11.0/dist/ffmpeg-core.wasm
echo "ffmpeg-core.wasm downloaded: $(wc -c < ffmpeg-core.wasm) bytes"
