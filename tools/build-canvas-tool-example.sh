#!/bin/sh
set -eu
root=$(CDPATH='' cd -- "$(dirname -- "$0")/.." && pwd)
out=${1:?usage: tools/build-canvas-tool-example.sh OUTPUT_DIRECTORY}
mkdir -p "$out"
for file in manifest.json index.html view.js; do
    cp "$root/examples/wasm-canvas-tool/$file" "$out/"
done
cp "$root/app/js/wasm-tool-view.js" "$root/app/js/canvas-plugin.js" "$out/"
sh "$root/tools/build-ui-component.sh" canvas-math "$out"
sh "$root/tools/build-ui-component.sh" browser-ui "$out"
