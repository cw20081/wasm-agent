#!/bin/sh
set -eu
cd "$(dirname "$0")/../app"
if [ ! -x node_modules/.bin/esbuild ]; then
  echo 'React build dependencies are missing. Run: cd app && npm ci' >&2
  exit 1
fi
npm run build
sh ../tools/build-ui-component.sh browser-ui runtime/ui-plugin
(
  cd ..
  env -u RUSTFLAGS -u CARGO_ENCODED_RUSTFLAGS cargo +stable build --locked --release \
    --manifest-path components/plugin-runtime/Cargo.toml --target wasm32-unknown-unknown \
    --target-dir target/plugin-runtime
)
wasm-bindgen ../target/plugin-runtime/wasm32-unknown-unknown/release/wasm_agent_plugin_runtime.wasm \
  --target web --out-dir runtime/plugin-component --out-name adapter
