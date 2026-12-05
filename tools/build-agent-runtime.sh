#!/bin/sh
set -eu
cd "$(dirname "$0")/.."
sh tools/setup-vendor.sh
# The worker and browser client do not use UI-specific Rust flags.
unset RUSTFLAGS CARGO_ENCODED_RUSTFLAGS
mkdir -p app/runtime/locales
cp crates/ui-i18n/locales/*.json app/runtime/locales/
profile=debug
if [ "${TRUNK_PROFILE:-debug}" = release ]; then
  profile=release
  cargo +stable build --release --locked --target wasm32-unknown-unknown -p agent-worker -p browser-client
else
  cargo +stable build --locked --target wasm32-unknown-unknown -p agent-worker -p browser-client
fi
rm -rf app/runtime/snippets
wasm-bindgen "target/wasm32-unknown-unknown/$profile/agent_worker.wasm" --target web --out-dir app/runtime --out-name agent_runtime
wasm-bindgen "target/wasm32-unknown-unknown/$profile/browser_client.wasm" --target web --out-dir app/runtime --out-name browser_client

# Both worker resources use the same content-derived URL version.
version=$(sha256sum app/runtime/agent_runtime.js app/runtime/agent_runtime_bg.wasm | sha256sum | cut -c1-20)
sed "s/__WORKER_VERSION__/$version/g" app/js/agent-worker-bootstrap.js > app/runtime/worker.js
