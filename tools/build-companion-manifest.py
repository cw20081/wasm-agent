#!/usr/bin/env python3
"""Generate the companion integrity manifest and identity constants.

Outputs (all generated; do not edit by hand):
  app/js/companion-manifest.js   allowlist built into the app (trust root)
  extension/companion-identity.js  identity + per-file hashes for self-check
  userscript/provider-source.js    companionBuildHash constant (patched in
                                   place, then the bundle is rebuilt)

buildHash is the SHA-256 of the canonical file list, one
"path:size:sha256" line per file, sorted by path. For the extension it
covers only the shipped source files committed in the repo, NOT the
generated runtime/ artifacts: agent_runtime.js/.wasm bytes differ
between builds, so including them made the deployed app pin a buildHash
that no source-tree extension (Load unpacked) could ever report. Runtime
files stay in the app manifest's per-file list and in the pinned package,
so the pre-install verifier still checks every shipped byte of a release
package; they are only excluded from buildHash and from the extension's
runtime self-integrity list. Generated identity/manifest files are
excluded to avoid a hash cycle: for the extension that is
companion-identity.js itself; for the userscript the embedded
companionBuildHash value is masked to zeros before hashing.

Firefox packaging uses the same mechanism as AMO submission:
`web-ext sign` internally runs `web-ext build` on a source directory and
uploads that package; AMO then re-packs it deflated, adds META-INF/
signature files, and re-serializes manifest.json as JSON.stringify(..., 2)
with no trailing newline (observed on the signed 0.7.4/0.7.7 xpi; every
other shipped file is byte-identical). So this generator stages the exact
shipped source tree, writes manifest.json in that AMO form (and keeps the
repo copy in the same form), runs `web-ext build`, and derives the
Firefox file list and package pin from the resulting artifact. Future
shipped files are picked up by the same discovery + ignore rules web-ext
applies; no per-file integrity special cases. Only the zip container
metadata (entry order/timestamps, which web-ext stamps with build time)
is normalized afterwards so the unsigned package pin is reproducible;
file bytes and deflate compression come from web-ext.

Honest scope: runtime self-reported version/buildHash only lets the app
tell native / outdated / unknown apart. A forger can copy the strings.
Real verification happens before install: SHA-256 + size pinning (the
app's file verifier), the store signature, and the release announcement.
MD5 is deliberately not used; its collisions are practical and SHA-256
costs the same here.

Usage:
  python3 tools/build-companion-manifest.py [--check] [--package-dir DIR]
--check verifies every generated output is up to date without writing.
--package-dir also writes the extension packages whose size/SHA-256 the
manifest pins: the canonical shared .zip and Firefox .xpi (same web-ext
build bytes), and the Chrome .zip (Chrome-shaped manifest: service
worker only, no Firefox-specific keys). Publish the .xpi and Chrome .zip
per release; the canonical .zip remains the shared-package pin. Building
the Firefox package requires Node.js + npx (web-ext@10.10.0, the same exact release
the CI sign job uses); a clean tree without runtime/ keeps the published
pins and needs neither.
"""
import copy
import hashlib
import io
import json
import os
import pathlib
import re
import shutil
import subprocess
import sys
import tempfile
import zipfile

ROOT = pathlib.Path(__file__).resolve().parents[1]
PROTOCOL = 1
ZERO_HASH = "0" * 64
# Keep in sync with normalizeUserscript() in app/src-web/companions.jsx:
# transition-period userscripts may carry hand-edited origin lines; the
# verifier masks them and reports the custom origins instead of failing.
MASK_RE = re.compile(
    r"^([ \t]*const (?:defaultAllowedOrigins|defaultTargetOrigins|allowedOrigins|targetOrigins) = ).*;$", re.M)

EXTENSION_RUNTIME = [
    "agent_runtime.js", "agent_runtime_bg.wasm", "job-queue.js", "icon-192.png",
    "plugin-binary-worker.js", "plugin-frame.js", "locales/en.json", "locales/zh-Hant.json",
]

# Same web-ext major the CI AMO sign job runs (pages.yml firefox-sign).
WEB_EXT_PACKAGE = "web-ext@10.10.0"
# Dev-only files in extension/ that must not ship. Passed to web-ext build
# as --ignore-files and mirrored by shipped_extension_paths() discovery;
# web-ext's own defaults additionally ignore **/*.xpi, **/*.zip, hidden
# files/directories, and node_modules (web-ext command reference,
# --ignore-files). Everything else under extension/ ships, so a future
# shipped file needs no packaging change.
FIREFOX_IGNORE_FILES = ["README.md", "package.json", "tests/**"]


def sha256(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def amo_manifest_bytes(data: bytes) -> bytes:
    """manifest.json in the exact form AMO signing emits.

    AMO re-serializes manifest.json when signing (observed on the signed
    0.7.4/0.7.7 xpi: JSON.stringify(manifest, null, 2), key order
    preserved, no trailing newline; all other shipped files unchanged).
    Staging and the repo copy are kept in this form, so the signed
    package's manifest.json is byte-identical to the pinned one and raw
    byte pinning works for every file, with no per-file special case.
    """
    return json.dumps(json.loads(data), indent=2,
                      ensure_ascii=False).encode()


def build_hash(entries) -> str:
    canonical = "".join(f"{e['path']}:{e['size']}:{e['sha256']}\n" for e in entries)
    return sha256(canonical.encode())


def normalize_userscript(text: str) -> str:
    return MASK_RE.sub(r"\1/* masked by verifier */;", text)


def shipped_file_bytes(rel, data=None):
    """Bytes of a shipped extension file as packaged for Firefox.

    Only manifest.json is transformed, into the AMO serialization form;
    every other file ships exactly as committed/built.
    """
    if data is None:
        data = (ROOT / "extension" / rel).read_bytes()
    if rel == "manifest.json":
        data = amo_manifest_bytes(data)
    return data


def _entries(paths):
    entries = []
    for rel in sorted(paths):
        data = shipped_file_bytes(rel)
        entries.append({"path": rel, "size": len(data), "sha256": sha256(data)})
    return entries


def _web_ext_ignored(rel):
    """Mirror web-ext build's file selection for extension/ discovery.

    Defaults (web-ext command reference): **/*.xpi, **/*.zip, hidden
    files/directories, node_modules. Plus FIREFOX_IGNORE_FILES, which is
    also passed to web-ext build; the artifact check in
    firefox_web_ext_package() fails loudly if the two ever disagree.
    """
    parts = rel.split("/")
    if any(part.startswith(".") or part == "node_modules" for part in parts):
        return True
    if rel.endswith((".xpi", ".zip")):
        return True
    if rel in ("README.md", "package.json") or parts[0] == "tests":
        return True
    return False


def shipped_extension_paths():
    """Files web-ext build would ship from extension/ (identity excluded).

    companion-identity.js is generated from this list, so it is staged
    separately and excluded here to avoid a hash cycle.
    """
    base = ROOT / "extension"
    paths = []
    for path in sorted(base.rglob("*")):
        if not path.is_file():
            continue
        rel = path.relative_to(base).as_posix()
        if rel == "companion-identity.js" or _web_ext_ignored(rel):
            continue
        paths.append(rel)
    return paths


def extension_source_entries():
    """Shipped source files committed in the repo (buildHash input)."""
    return _entries([rel for rel in shipped_extension_paths()
                     if not rel.startswith("runtime/")])


def extension_runtime_entries():
    """Generated runtime/ artifacts (not in git; bytes vary per build).

    Returns None when runtime/ has not been built yet, so --check and
    identity generation still work in a clean source tree.
    """
    paths = [rel for rel in shipped_extension_paths()
             if rel.startswith("runtime/")]
    if not paths:
        return None
    missing = ["runtime/" + asset for asset in EXTENSION_RUNTIME
               if "runtime/" + asset not in paths]
    if missing:
        sys.exit("extension/runtime is incomplete, missing: " + ", ".join(missing)
                 + " (run sh tools/build-extension.sh)")
    return _entries(paths)


def pinned_manifest_extension():
    manifest_js = ROOT / "app" / "js" / "companion-manifest.js"
    if not manifest_js.exists():
        return {}
    try:
        return json.loads(manifest_js.read_text().split("=", 1)[1].rstrip(";\n"))["extension"]
    except Exception:
        return {}


def pinned_runtime_entries():
    """Runtime entries pinned by the committed app manifest, if any.

    Used to render the manifest in a clean tree without runtime/: the
    pinned release-package bytes stay as published until a real build
    regenerates them.
    """
    return [e for e in pinned_manifest_extension().get("files", [])
            if e["path"].startswith("runtime/")]


def pinned_variant_package(variant, fallback_file):
    """Package pin for a variant from the committed manifest, if any."""
    pinned = pinned_manifest_extension().get("variants", {}).get(variant, {})
    return pinned.get("package") or {
        "file": fallback_file, "size": 0, "sha256": ZERO_HASH}


def identity_js(version, entries):
    return (
        "// Generated by tools/build-companion-manifest.py; do not edit by hand.\n"
        "// Excluded from its own buildHash/file list to avoid a hash cycle.\n"
        "// companionFiles lists shipped source files only; generated\n"
        "// runtime/ artifacts are excluded (their bytes vary per build and\n"
        "// are pinned per release package in the app manifest instead).\n"
        f"export const companionIdentity = {{kind: 'extension', version: '{version}', "
        f"buildHash: '{build_hash(entries)}', protocol: {PROTOCOL}}};\n"
        "export const companionFiles = "
        + json.dumps(entries, indent=2) + ";\n")


def chrome_manifest_bytes():
    """Chrome-shaped manifest derived from the shared cross-browser source.

    Chrome MV3 uses background.service_worker; background.scripts is a
    Firefox event-page declaration (ignored by Chrome 121+, refused by
    older Chrome), and browser_specific_settings is Firefox-only. The
    Chrome release package therefore drops both instead of relying on
    Chrome ignoring foreign keys.
    """
    manifest = json.loads((ROOT / "extension" / "manifest.json").read_text())
    manifest = copy.deepcopy(manifest)
    background = manifest.get("background", {})
    background.pop("scripts", None)
    background.pop("page", None)
    manifest.pop("browser_specific_settings", None)
    if "service_worker" not in background:
        raise ValueError("extension manifest missing background.service_worker")
    # Same serialization form as the Firefox manifest (indent 2, no
    # trailing newline), so both variants ship manifest.json in one shape.
    return json.dumps(manifest, indent=2, ensure_ascii=False).encode()


def entries_with_override(entries, path, data):
    return [
        {"path": entry["path"], "size": len(data), "sha256": sha256(data)}
        if entry["path"] == path else dict(entry)
        for entry in entries
    ]


def extension_package(entries, filename, identity, overrides=None):
    """Deterministic unsigned zip of the shipped files (stored, fixed date).

    Chrome variant only; Firefox goes through web-ext build below.
    """
    overrides = overrides or {}
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w", zipfile.ZIP_STORED) as archive:
        for name in sorted([entry["path"] for entry in entries] + ["companion-identity.js"]):
            info = zipfile.ZipInfo(name, date_time=(1980, 1, 1, 0, 0, 0))
            info.external_attr = 0o644 << 16
            if name == "companion-identity.js":
                data = identity.encode()
            elif name in overrides:
                data = overrides[name]
            else:
                data = shipped_file_bytes(name)
            archive.writestr(info, data)
    data = buffer.getvalue()
    return {"file": filename, "size": len(data), "sha256": sha256(data)}, data


def firefox_web_ext_package(entries, filename, identity):
    """Build the Firefox .xpi with web-ext, the AMO submission mechanism.

    `web-ext sign` internally runs this same build on the source
    directory and uploads the result; AMO re-packs deflated, adds
    META-INF/, and re-serializes manifest.json into the form staged here.
    Staging the exact shipped tree and deriving the pin from the web-ext
    artifact keeps file selection, compression, and manifest form aligned
    with signing by construction, including for future shipped files.

    web-ext stamps zip entries with build time and filesystem order, so
    only the container metadata is normalized afterwards (sorted entries,
    fixed date, no directory entries -- the shape AMO's re-pack also
    produces) to keep the unsigned package pin reproducible. File bytes
    are verified against the staged tree before normalization; if a
    future web-ext/AMO change alters shipped bytes, this fails loudly
    instead of shipping a package the app would judge unknown.

    Returns (package pin, package bytes, artifact file entries).
    """
    npx = shutil.which("npx")
    if not npx:
        sys.exit("Firefox packaging requires Node.js + npx (web-ext build); "
                 "install Node or run in CI, which already sets it up")
    staged = {entry["path"]: shipped_file_bytes(entry["path"])
              for entry in entries}
    staged["companion-identity.js"] = identity.encode()
    with tempfile.TemporaryDirectory(prefix="wasm-agent-web-ext-") as tmp:
        stage = pathlib.Path(tmp) / "source"
        artifacts = pathlib.Path(tmp) / "artifacts"
        for rel, data in staged.items():
            path = stage / rel
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(data)
        command = [npx, "--yes", WEB_EXT_PACKAGE, "build",
                   "--source-dir", str(stage),
                   "--artifacts-dir", str(artifacts),
                   "--filename", filename,
                   "--overwrite-dest", "--no-config-discovery"]
        for pattern in FIREFOX_IGNORE_FILES:
            command.append(f"--ignore-files={pattern}")
        env = {**os.environ, "NO_UPDATE_NOTIFIER": "1"}
        subprocess.run(command, check=True, env=env)
        artifact = (artifacts / filename).read_bytes()
    with zipfile.ZipFile(io.BytesIO(artifact)) as archive:
        infos = [info for info in archive.infolist()
                 if not info.filename.endswith("/")]
        contents = {info.filename: archive.read(info.filename)
                    for info in infos}
        compression = {info.filename: info.compress_type for info in infos}
    if set(contents) != set(staged):
        sys.exit("web-ext build shipped a different file list than staged: "
                 f"extra={sorted(set(contents) - set(staged))} "
                 f"missing={sorted(set(staged) - set(contents))}")
    changed = [rel for rel in staged if contents[rel] != staged[rel]]
    if changed:
        sys.exit("web-ext build altered shipped file bytes: "
                 + ", ".join(sorted(changed)))
    not_deflated = [rel for rel, kind in compression.items()
                    if kind != zipfile.ZIP_DEFLATED]
    if not_deflated:
        sys.exit("web-ext build did not deflate: "
                 + ", ".join(sorted(not_deflated)))
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w", zipfile.ZIP_DEFLATED) as archive:
        for name in sorted(contents):
            info = zipfile.ZipInfo(name, date_time=(1980, 1, 1, 0, 0, 0))
            info.external_attr = 0o644 << 16
            info.compress_type = zipfile.ZIP_DEFLATED
            archive.writestr(info, contents[name])
    data = buffer.getvalue()
    artifact_entries = [
        {"path": rel, "size": len(contents[rel]),
         "sha256": sha256(contents[rel])}
        for rel in sorted(contents) if rel != "companion-identity.js"]
    return ({"file": filename, "size": len(data), "sha256": sha256(data)},
            data, artifact_entries)


def userscript_state():
    source_path = ROOT / "userscript" / "provider-source.js"
    source = source_path.read_text()
    version = re.search(r"^// @version\s+(\S+)", source, re.M).group(1)
    bundle = (ROOT / "userscript" / "wasm-agent.user.js").read_bytes()
    masked = re.sub(rb"(const companionBuildHash = ')[0-9a-f]{64}(')",
                    rb"\g<1>" + ZERO_HASH.encode() + rb"\g<2>", bundle)
    assert masked != bundle or ZERO_HASH.encode() in bundle, \
        "companionBuildHash constant not found in bundle"
    canonical = [{"path": "wasm-agent.user.js", "size": len(masked),
                  "sha256": sha256(masked)}]
    normalized = normalize_userscript(bundle.decode()).encode()
    return {
        "version": version,
        "buildHash": build_hash(canonical),
        "package": {"file": "wasm-agent.user.js", "size": len(bundle),
                    "sha256": sha256(bundle)},
        "files": [{"path": "wasm-agent.user.js", "size": len(bundle),
                   "sha256": sha256(bundle)}],
        "normalized": {"size": len(normalized), "sha256": sha256(normalized)},
    }


def render():
    ext_version = json.loads((ROOT / "extension" / "manifest.json").read_text())["version"]
    source_entries = extension_source_entries()
    # buildHash covers shipped source files only (see module docstring):
    # a source-tree extension loaded unpacked reports the same hash the
    # deployed app pins, regardless of how its runtime/ was built. The
    # Chrome variant differs only by its Chrome-shaped manifest.json, so
    # its buildHash is over the same source list with that one override.
    ext_hash = build_hash(source_entries)
    shared_identity_js = identity_js(ext_version, source_entries)
    chrome_manifest = chrome_manifest_bytes()
    chrome_source_entries = entries_with_override(
        source_entries, "manifest.json", chrome_manifest)
    chrome_hash = build_hash(chrome_source_entries)
    runtime_entries = extension_runtime_entries()
    if runtime_entries is None:
        # Clean source tree: keep the published package pins; there are no
        # runtime bytes to package until build-extension.sh runs.
        pinned_runtime = pinned_runtime_entries()
        entries = sorted(source_entries + pinned_runtime,
                         key=lambda e: e["path"])
        chrome_entries = sorted(chrome_source_entries + pinned_runtime,
                                key=lambda e: e["path"])
        package = pinned_manifest_extension().get("package") or {
            "file": f"wasm-agent-companion-{ext_version}.zip", "size": 0,
            "sha256": ZERO_HASH}
        firefox_package = pinned_variant_package(
            "firefox", f"wasm-agent-companion-{ext_version}.xpi")
        chrome_package = pinned_variant_package(
            "chrome", f"wasm-agent-companion-chrome-{ext_version}.zip")
        packages = {}
    else:
        staged_entries = sorted(source_entries + runtime_entries,
                                key=lambda e: e["path"])
        chrome_entries = sorted(chrome_source_entries + runtime_entries,
                                key=lambda e: e["path"])
        # Firefox: web-ext build of the staged shipped tree, with the
        # file list and package pin derived from that artifact. The
        # canonical shared .zip is the same bytes under the shared name.
        firefox_package, package_bytes, entries = firefox_web_ext_package(
            staged_entries, f"wasm-agent-companion-{ext_version}.xpi",
            shared_identity_js)
        package = {
            "file": f"wasm-agent-companion-{ext_version}.zip",
            "size": firefox_package["size"],
            "sha256": firefox_package["sha256"],
        }
        chrome_package, chrome_package_bytes = extension_package(
            chrome_entries,
            f"wasm-agent-companion-chrome-{ext_version}.zip",
            identity_js(ext_version, chrome_source_entries),
            {"manifest.json": chrome_manifest})
        packages = {
            package["file"]: package_bytes,
            firefox_package["file"]: package_bytes,
            chrome_package["file"]: chrome_package_bytes,
        }
    # The identity module cannot include its own hash, but the independent
    # installer verifier must pin these executable bytes too. Firefox and
    # Chrome embed different source manifests and therefore different JS.
    def verifier_files(files, identity):
        data = identity.encode()
        return sorted([*files, {"path": "companion-identity.js", "size": len(data),
                                "sha256": sha256(data)}], key=lambda entry: entry["path"])

    entries = verifier_files(entries, shared_identity_js)
    chrome_entries = verifier_files(chrome_entries, identity_js(ext_version, chrome_source_entries))
    user = userscript_state()
    manifest = {
        "protocol": PROTOCOL,
        "extension": {
            "kind": "extension", "version": ext_version, "protocol": PROTOCOL,
            "buildHash": ext_hash, "package": package, "files": entries,
            "variants": {
                "firefox": {
                    "buildHash": ext_hash, "package": firefox_package,
                    "files": entries,
                },
                "chrome": {
                    "buildHash": chrome_hash, "package": chrome_package,
                    "files": chrome_entries,
                },
            },
        },
        "userscript": {
            "kind": "userscript", "version": user["version"], "protocol": PROTOCOL,
            "buildHash": user["buildHash"], "package": user["package"],
            "files": user["files"], "normalized": user["normalized"],
        },
    }
    app_js = (
        "// Generated by tools/build-companion-manifest.py; do not edit by hand.\n"
        "// Integrity allowlist built into the app: the trust root for telling\n"
        "// native / outdated / unknown companions apart and for the pre-install\n"
        "// file verifier. Runtime self-reports can be forged by copying these\n"
        "// strings; verify the actual file (SHA-256 + size) before installing.\n"
        "globalThis.wasmAgentCompanionManifest = "
        + json.dumps(manifest, indent=2) + ";\n")
    # The repo manifest.json is itself a generated-form output: keeping it
    # byte-identical to the AMO serialization means Load unpacked, the
    # web-ext package, and the AMO-signed package all pin the same bytes.
    manifest_text = amo_manifest_bytes(
        (ROOT / "extension" / "manifest.json").read_bytes()).decode()
    return app_js, shared_identity_js, user, packages, manifest_text


def main():
    check = "--check" in sys.argv
    package_dir = None
    if "--package-dir" in sys.argv:
        package_dir = pathlib.Path(sys.argv[sys.argv.index("--package-dir") + 1])
    if not check:
        # Bundle first so the userscript hash covers the current sources.
        subprocess.run([sys.executable, str(ROOT / "tools" / "build-userscript.py")],
                       check=True)
    app_js, identity_js, user, packages, manifest_text = render()
    outputs = [(ROOT / "app" / "js" / "companion-manifest.js", app_js),
               (ROOT / "extension" / "companion-identity.js", identity_js),
               (ROOT / "extension" / "manifest.json", manifest_text)]
    source_path = ROOT / "userscript" / "provider-source.js"
    source = source_path.read_text()
    patched = re.sub(r"(const companionBuildHash = ')[0-9a-f]{64}(')",
                     r"\g<1>" + user["buildHash"] + r"\g<2>", source)
    if check:
        stale = [str(p.relative_to(ROOT)) for p, text in outputs
                 if not p.exists() or p.read_text() != text]
        if patched != source:
            stale.append("userscript/provider-source.js (companionBuildHash)")
        subprocess.run([sys.executable, str(ROOT / "tools" / "build-userscript.py"),
                        "--check"], check=True)
        if stale:
            sys.exit("Companion manifest out of date: " + ", ".join(stale))
        print("companion manifest up to date")
        return
    if patched != source:
        # Patch the identity constant, rebuild the bundle, then re-render so
        # the package hash covers the final bytes (buildHash is masked, so
        # it does not change).
        source_path.write_text(patched)
        subprocess.run([sys.executable, str(ROOT / "tools" / "build-userscript.py")],
                       check=True)
        app_js, identity_js, user, packages, manifest_text = render()
        outputs = [(ROOT / "app" / "js" / "companion-manifest.js", app_js),
                   (ROOT / "extension" / "companion-identity.js", identity_js),
                   (ROOT / "extension" / "manifest.json", manifest_text)]
    for path, text in outputs:
        path.write_text(text)
    if package_dir:
        if not packages:
            sys.exit("extension/runtime is not built; run sh tools/build-extension.sh "
                     "before --package-dir")
        package_dir.mkdir(parents=True, exist_ok=True)
        for filename, data in packages.items():
            (package_dir / filename).write_bytes(data)
    extension = json.loads(app_js.split("=", 1)[1].rstrip(";\n"))["extension"]
    print(f"extension {extension['version']} buildHash={extension['buildHash']}")
    print(f"extension chrome buildHash={extension['variants']['chrome']['buildHash']}")
    print(f"userscript {user['version']} buildHash={user['buildHash']}")
    for filename, data in packages.items():
        print(f"package {filename} size={len(data)} sha256={sha256(data)}")


if __name__ == "__main__":
    main()
