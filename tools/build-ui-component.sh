#!/bin/sh
set -eu
root=$(CDPATH='' cd -- "$(dirname -- "$0")/.." && pwd)
target=${1:?usage: tools/build-ui-component.sh browser-ui|canvas-math OUTPUT_DIRECTORY}
out=${2:?output directory required}
case "$target" in
  browser-ui) artifact=browser_ui ;;
  canvas-math) artifact=canvas_math ;;
  *) exit 2 ;;
esac
jco="$root/app/node_modules/.bin/jco"
if [ ! -x "$jco" ]; then
  echo 'Jco build dependency is missing. Run: cd app && npm ci' >&2
  exit 1
fi
(
cd "$root"
env -u RUSTFLAGS -u CARGO_ENCODED_RUSTFLAGS cargo +stable build --locked --release \
    --manifest-path "$root/components/ui-plugin/Cargo.toml" --target wasm32-unknown-unknown \
    --target-dir "$root/target/ui-plugin" --example "$target"
)
mkdir -p "$out"
"$jco" new "$root/target/ui-plugin/wasm32-unknown-unknown/release/examples/$artifact.wasm" \
    -o "$out/$target.component.wasm"
"$jco" transpile "$out/$target.component.wasm" --no-nodejs-compat --instantiation async \
    --name "$target" -o "$out"
