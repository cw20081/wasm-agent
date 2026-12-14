#!/usr/bin/env python3
"""Package the three release assets and verify their contents.

Assets (kept separate; nothing extra rides inside the static zip):
  wasm-agent.zip                        static web files only (allowlist)
  wasm-agent-companion-<version>.zip    extension package, SHA-256 pinned
                                        by the companion manifest
  wasm-agent-companion-<version>.xpi    byte-identical copy for Firefox
                                        (an .xpi is a zip with manifest.json
                                        at the root; Chrome unzips the .zip
                                        and uses Load unpacked instead)
  wasm-agent-<version>.user.js          userscript bundle

The static zip is built from the trunk dist directory by allowlist:
only web asset types at the top level plus the pwa/ and runtime/
subtrees. Anything else (extension/, userscript/, examples/, tools/,
sources, archives, type declarations, dotfiles) fails the build instead
of silently shipping.

Usage:
  python3 tools/package-release.py --dist app/dist-release \
      --companion-zip "$RUNNER_TEMP"/wasm-agent-companion-*.zip \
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


def package_extension(companion_zip: pathlib.Path, out_dir):
    data = companion_zip.read_bytes()
    with zipfile.ZipFile(io.BytesIO(data)) as archive:
        names = archive.namelist()
        if "manifest.json" not in names:
            fail(f"{companion_zip.name}: manifest.json not at package root")
        manifest = json.loads(archive.read("manifest.json"))
    version = manifest.get("version")
    if manifest.get("manifest_version") != 3 or not version:
        fail(f"{companion_zip.name}: not an MV3 extension package")
    background = manifest.get("background", {})
    if "service_worker" not in background or "scripts" not in background:
        fail("extension manifest must declare both background.service_worker "
             "(Chrome) and background.scripts (Firefox)")
    if not manifest.get("browser_specific_settings", {}).get("gecko", {}).get("id"):
        fail("extension manifest missing browser_specific_settings.gecko.id")
    zip_out = out_dir / f"wasm-agent-companion-{version}.zip"
    xpi_out = out_dir / f"wasm-agent-companion-{version}.xpi"
    zip_out.write_bytes(data)
    xpi_out.write_bytes(data)
    if sha256(zip_out.read_bytes()) != sha256(xpi_out.read_bytes()):
        fail("xpi bytes differ from companion zip bytes")
    return zip_out, xpi_out, version, names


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
    parser.add_argument("--companion-zip", required=True, type=pathlib.Path)
    parser.add_argument("--userscript", type=pathlib.Path,
                        default=ROOT / "userscript" / "wasm-agent.user.js")
    parser.add_argument("--out", required=True, type=pathlib.Path)
    args = parser.parse_args()

    args.out.mkdir(parents=True, exist_ok=True)
    static_zip, static_names = package_static(args.dist, args.out)
    ext_zip, ext_xpi, ext_version, ext_names = package_extension(
        args.companion_zip, args.out)
    userscript, user_version = package_userscript(args.userscript, args.out)

    print(f"static zip: {static_zip.name} "
          f"({len(static_names)} files, web assets only)")
    for name in static_names:
        print(f"  {name}")
    print(f"extension: {ext_zip.name} + {ext_xpi.name} "
          f"(version {ext_version}, {len(ext_names)} files, "
          f"manifest.json at root, identical bytes)")
    print(f"userscript: {userscript.name} (version {user_version})")
    for asset in (static_zip, ext_zip, ext_xpi, userscript):
        data = asset.read_bytes()
        print(f"asset {asset.name} size={len(data)} sha256={sha256(data)}")


if __name__ == "__main__":
    main()
