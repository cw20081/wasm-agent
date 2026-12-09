#!/bin/bash
# Build guest-tls WASM + wasm-bindgen glue for both targets.
#   pkg-nodejs/ : --target nodejs  (Node test harness)
#   pkg-web/    : --target web     (browser / esbuild bundle)
# Logs go to stdout; the caller redirects to logs/.
set -euo pipefail
cd "$(dirname "$0")"
export PATH="$HOME/.cargo/bin:$PATH"

cargo build --release --target wasm32-unknown-unknown
WASM=target/wasm32-unknown-unknown/release/guest_tls.wasm
echo "raw wasm: $(stat -c%s "$WASM") bytes"

rm -rf pkg-nodejs pkg-web
wasm-bindgen --target nodejs --out-dir pkg-nodejs "$WASM"
wasm-bindgen --target web --out-dir pkg-web "$WASM"
echo "nodejs glue: $(stat -c%s pkg-nodejs/guest_tls_bg.wasm) bytes wasm"
echo "web glue:    $(stat -c%s pkg-web/guest_tls_bg.wasm) bytes wasm"
ls -la pkg-nodejs pkg-web
