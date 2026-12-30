#!/usr/bin/env python3
"""Package release assets and verify their contents.

Assets (kept separate; nothing extra rides inside the static zip):
  wasm-agent.zip                              static web files only
  wasm-agent-companion-<version>.xpi          Firefox extension package
  wasm-agent-companion-chrome-<version>.zip   Chrome extension package
                                              (manifest.json at zip root;
                                              upload to Chrome Web Store or
                                              unzip + Load unpacked)
  wasm-agent-<version>.user.js                userscript bundle

The static zip is built from the trunk dist directory by allowlist:
only web asset types at the top level plus the pwa/ and runtime/
subtrees. Anything else (extension/, userscript/, examples/, tools/,
sources, archives, type declarations, dotfiles) fails the build instead
of silently shipping.

The Firefox and Chrome packages are produced by
tools/build-companion-manifest.py --package-dir: Firefox via web-ext
build (the same mechanism web-ext sign / AMO submission uses), Chrome
as a deterministic zip. This script verifies their browser-specific
manifest shapes, that the Firefox package is deflated with manifest.json
in AMO's serialization form, and that all shipped files other than
manifest.json / companion-identity.js are identical.

Usage:
  python3 tools/package-release.py --dist app/dist-release \
      --companion-dir "$RUNNER_TEMP" \
      --out "$RUNNER_TEMP/release-assets"
"""
import argparse
import hashlib
import io
import json
import pathlib
import re
import shutil
import subprocess
import sys
import zipfile

ROOT = pathlib.Path(__file__).resolve().parents[1]

# Web asset types the static site may ship. Deliberately no archives,
# no sources, no type declarations.
STATIC_SUFFIXES = {".html", ".css", ".js", ".wasm", ".json", ".png",
                   ".svg", ".ico", ".webmanifest", ".txt"}
STATIC_DIRS = {"pwa", "runtime"}
FORBIDDEN_PARTS = {"extension", "userscript", "examples", "tools",
                   "src", "src-web", "node_modules", ".git"}
FORBIDDEN_SUFFIXES = (".tar.gz", ".tgz", ".xpi", ".crx", ".zip",
                      ".user.js", ".rs", ".py", ".sh", ".md")
# Build artifacts trunk/copy-dir leave in dist; not web files, excluded
# explicitly (and reported) instead of failing the package step.
EXCLUDED_NAMES = {".trunk-lock", ".gitkeep"}
EXCLUDED_SUFFIXES = (".d.ts",)


def fail(message):
    sys.exit(f"package-release: {message}")


def sha256(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def static_files(dist: pathlib.Path):
    if not (dist / "index.html").is_file():
        fail(f"{dist}/index.html missing; not a trunk dist directory")
    accepted, rejected, excluded = [], [], []
    for path in sorted(dist.rglob("*")):
        if not path.is_file():
            continue
        rel = path.relative_to(dist).as_posix()
        parts = rel.split("/")
        if path.name in EXCLUDED_NAMES or rel.endswith(EXCLUDED_SUFFIXES):
            excluded.append(rel)
        elif (any(part in FORBIDDEN_PARTS or part.startswith(".")
                for part in parts)
                or rel.endswith(FORBIDDEN_SUFFIXES)
                or path.suffix not in STATIC_SUFFIXES
                or (len(parts) > 1 and parts[0] not in STATIC_DIRS)):
            rejected.append(rel)
        else:
            accepted.append(rel)
    if excluded:
        print("excluded build artifacts (not web files): "
              + ", ".join(excluded))
    if rejected:
        fail("static dist contains non-web files, refusing to package:\n  "
             + "\n  ".join(rejected))
    if not accepted:
        fail("static dist is empty")
    return accepted


def write_zip(out_path: pathlib.Path, entries):
    """entries: list of (arcname, bytes). Deterministic apart from content."""
    with zipfile.ZipFile(out_path, "w", zipfile.ZIP_DEFLATED) as archive:
        for name, data in sorted(entries):
            info = zipfile.ZipInfo(name, date_time=(1980, 1, 1, 0, 0, 0))
            info.external_attr = 0o644 << 16
            info.compress_type = zipfile.ZIP_DEFLATED
            archive.writestr(info, data)


def verify_static_zip(path: pathlib.Path):
    with zipfile.ZipFile(path) as archive:
        names = archive.namelist()
    if "index.html" not in names:
        fail(f"{path.name}: index.html missing from static zip")
    bad = [n for n in names
           if any(part in FORBIDDEN_PARTS for part in n.split("/"))
           or n.endswith(FORBIDDEN_SUFFIXES)]
    if bad:
        fail(f"{path.name}: forbidden entries in static zip: {bad}")
    return names


def package_static(dist, out_dir):
    files = static_files(dist)
    out_path = out_dir / "wasm-agent.zip"
    write_zip(out_path, [(rel, (dist / rel).read_bytes()) for rel in files])
    names = verify_static_zip(out_path)
    return out_path, names


def read_extension_package(path: pathlib.Path):
    data = path.read_bytes()
    with zipfile.ZipFile(io.BytesIO(data)) as archive:
        names = archive.namelist()
        if "manifest.json" not in names:
            fail(f"{path.name}: manifest.json not at package root")
        manifest = json.loads(archive.read("manifest.json"))
        contents = {name: archive.read(name) for name in names
                    if not name.endswith("/")}
        compression = {info.filename: info.compress_type
                       for info in archive.infolist()
                       if not info.filename.endswith("/")}
    version = manifest.get("version")
    if manifest.get("manifest_version") != 3 or not version:
        fail(f"{path.name}: not an MV3 extension package")
    return data, manifest, contents, compression


def package_extensions(companion_dir: pathlib.Path, out_dir):
    firefox_matches = sorted(
        path for path in companion_dir.glob("wasm-agent-companion-*.xpi"))
    chrome_matches = sorted(
        companion_dir.glob("wasm-agent-companion-chrome-*.zip"))
    if len(firefox_matches) != 1:
        fail(f"expected one Firefox .xpi in {companion_dir}, "
             f"found {len(firefox_matches)}")
    if len(chrome_matches) != 1:
        fail(f"expected one Chrome .zip in {companion_dir}, "
             f"found {len(chrome_matches)}")

    (firefox_data, firefox_manifest, firefox_files,
     firefox_compression) = read_extension_package(firefox_matches[0])
    chrome_data, chrome_manifest, chrome_files, _ = read_extension_package(
        chrome_matches[0])
    version = firefox_manifest["version"]
    if chrome_manifest["version"] != version:
        fail("Firefox and Chrome extension versions differ")
    if firefox_matches[0].name != f"wasm-agent-companion-{version}.xpi":
        fail(f"unexpected Firefox package name: {firefox_matches[0].name}")
    if chrome_matches[0].name != f"wasm-agent-companion-chrome-{version}.zip":
        fail(f"unexpected Chrome package name: {chrome_matches[0].name}")

    firefox_background = firefox_manifest.get("background", {})
    if ("service_worker" not in firefox_background
            or "scripts" not in firefox_background
            or not firefox_manifest.get("browser_specific_settings", {})
            .get("gecko", {}).get("id")):
        fail("Firefox manifest must declare background.service_worker, "
             "background.scripts and browser_specific_settings.gecko.id")
    # Mechanism guard: the Firefox package must be the web-ext build
    # (deflated entries, manifest.json in AMO's serialization form:
    # JSON.stringify(..., 2), no trailing newline), so the AMO-signed
    # package's shipped files stay byte-identical to the pins.
    if any(kind != zipfile.ZIP_DEFLATED
           for kind in firefox_compression.values()):
        fail("Firefox package entries must be deflated (web-ext build)")
    amo_manifest = json.dumps(firefox_manifest, indent=2,
                              ensure_ascii=False).encode()
    if firefox_files["manifest.json"] != amo_manifest:
        fail("Firefox manifest.json is not in AMO serialization form")
    chrome_background = chrome_manifest.get("background", {})
    if "service_worker" not in chrome_background:
        fail("Chrome manifest missing background.service_worker")
    if "scripts" in chrome_background or "page" in chrome_background:
        fail("Chrome manifest must not declare background.scripts/page")
    if "browser_specific_settings" in chrome_manifest:
        fail("Chrome manifest must not declare browser_specific_settings")

    if set(firefox_files) != set(chrome_files):
        fail("Firefox and Chrome packages ship different file lists")
    differing = [name for name in firefox_files
                 if name not in ("manifest.json", "companion-identity.js")
                 and firefox_files[name] != chrome_files[name]]
    if differing:
        fail("Firefox and Chrome packages differ outside manifest/identity: "
             + ", ".join(sorted(differing)))

    firefox_out = out_dir / firefox_matches[0].name
    chrome_out = out_dir / chrome_matches[0].name
    firefox_out.write_bytes(firefox_data)
    chrome_out.write_bytes(chrome_data)
    return firefox_out, chrome_out, version, sorted(firefox_files)


def package_userscript(source: pathlib.Path, out_dir):
    text = source.read_text()
    match = re.search(r"^// @version\s+(\S+)", text, re.M)
    if not match or "==UserScript==" not in text:
        fail(f"{source}: userscript metadata block / @version missing")
    version = match.group(1)
    out_path = out_dir / f"wasm-agent-{version}.user.js"
    shutil.copyfile(source, out_path)
    node = shutil.which("node")
    if node:
        subprocess.run([node, "--check", str(out_path)], check=True)
    return out_path, version


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--dist", required=True, type=pathlib.Path)
    parser.add_argument("--companion-dir", required=True, type=pathlib.Path)
    parser.add_argument("--userscript", type=pathlib.Path,
                        default=ROOT / "userscript" / "wasm-agent.user.js")
    parser.add_argument("--out", required=True, type=pathlib.Path)
    args = parser.parse_args()

    args.out.mkdir(parents=True, exist_ok=True)
    static_zip, static_names = package_static(args.dist, args.out)
    ext_xpi, ext_chrome, ext_version, ext_names = package_extensions(
        args.companion_dir, args.out)
    userscript, user_version = package_userscript(args.userscript, args.out)

    print(f"static zip: {static_zip.name} "
          f"({len(static_names)} files, web assets only)")
    for name in static_names:
        print(f"  {name}")
    print(f"extension: {ext_xpi.name} (Firefox) + {ext_chrome.name} (Chrome) "
          f"(version {ext_version}, {len(ext_names)} files each, "
          f"manifest.json at root)")
    print(f"userscript: {userscript.name} (version {user_version})")
    for asset in (static_zip, ext_xpi, ext_chrome, userscript):
        data = asset.read_bytes()
        print(f"asset {asset.name} size={len(data)} sha256={sha256(data)}")


if __name__ == "__main__":
    main()
