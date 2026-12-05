#!/bin/sh
set -eu
cd "$(dirname "$0")/.."

case "${1:-}" in
  ''|--gpui) ;;
  *) printf '%s\n' 'Usage: sh tools/setup-vendor.sh [--gpui]' >&2; exit 2 ;;
esac

mkdir -p vendor
scratch=$(mktemp -d "$PWD/vendor/.setup.XXXXXX")
trap 'rm -rf "$scratch"' EXIT
trap 'exit 1' HUP INT TERM

install_dependency() {
  name=$1
  archive=$2
  url=$3
  checksum=$4
  if [ -f "vendor/$name/Cargo.toml" ]; then
    return
  fi
  if [ -e "vendor/$name" ]; then
    printf 'Incomplete dependency directory: vendor/%s\n' "$name" >&2
    exit 1
  fi

  if [ -n "${VENDOR_ARCHIVE_DIR:-}" ]; then
    cp "$VENDOR_ARCHIVE_DIR/$archive" "$scratch/$archive"
  else
    curl --fail --silent --show-error --location --retry 2 "$url" -o "$scratch/$archive"
  fi
  (cd "$scratch" && printf '%s  %s\n' "$checksum" "$archive" | sha256sum --check --quiet)
  mkdir "$scratch/$name"
  tar -xzf "$scratch/$archive" -C "$scratch/$name" --strip-components=1
  patch --batch --forward -s -d "$scratch/$name" -p1 < "patches/$name.patch"
  case "$name" in
    goose-*) cp LICENSE "$scratch/$name/LICENSE" ;;
  esac
  mv -T -n "$scratch/$name" "vendor/$name"
}

version=0.1.0-alpha.13
install_dependency goose-context-management goose-context-management.crate \
  "https://static.crates.io/crates/goose-context-management/goose-context-management-$version.crate" \
  eb0ada049ceb8410201a42a9500f8ae1ffd7d710e28f17dd090382a1d6365dae
install_dependency goose-providers goose-providers.crate \
  "https://static.crates.io/crates/goose-providers/goose-providers-$version.crate" \
  43880403705c230118719bc7db075d5e91bda341cdbdf4e12d9bff59b421f301

if [ "${1:-}" = --gpui ]; then
  install_dependency wasm_thread wasm_thread.tar.gz \
    https://codeload.github.com/zed-industries/wasm_thread/tar.gz/0cf96c7708dfb97ccf3da50347e25edcf75d6937 \
    4dc9b3324038ed7f761f8b32811c27eb8e5234a940fa741a6d5214eb88a7abb6
fi
