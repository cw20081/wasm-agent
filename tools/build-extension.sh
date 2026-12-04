#!/bin/sh
set -eu
cd "$(dirname "$0")/.."
output=${1:-extension/runtime}
if [ "${REUSE_AGENT_RUNTIME:-0}" != 1 ]; then
  TRUNK_PROFILE=release sh tools/build-agent-runtime.sh
fi
mkdir -p "$output/locales"
cp app/runtime/agent_runtime.js app/runtime/agent_runtime_bg.wasm "$output/"
cp app/pwa/job-queue.js app/pwa/icon-192.png "$output/"
cp crates/ui-i18n/locales/*.json "$output/locales/"
