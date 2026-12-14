#!/bin/sh
set -eu
cd "$(dirname "$0")/.."
output=${1:-extension/runtime}
if [ "${REUSE_AGENT_RUNTIME:-0}" != 1 ]; then
  TRUNK_PROFILE=release sh tools/build-agent-runtime.sh
fi
if [ "${REUSE_FRONTEND:-0}" != 1 ]; then
  npm --prefix app run build
fi
mkdir -p "$output/locales"
cp app/runtime/agent_runtime.js app/runtime/agent_runtime_bg.wasm "$output/"
cp app/pwa/job-queue.js app/pwa/icon-192.png "$output/"
# Headless binary-plugin worker for background tickets (same bundle the
# foreground runs; built by `npm --prefix app run build`).
cp app/generated/plugin-binary-worker.js "$output/"
# Workspace view-plugin shell bootstrap for the extension hidden-page
# host (loaded as a blob script; built by npm run build).
cp app/generated/plugin-frame.js "$output/"
cp crates/ui-i18n/locales/*.json "$output/locales/"
if [ "$output" = extension/runtime ]; then
  python3 tools/build-companion-manifest.py
fi
