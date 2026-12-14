#!/usr/bin/env python3
"""Generate the companion integrity manifest and identity constants.

Outputs (all generated; do not edit by hand):
  app/js/companion-manifest.js   allowlist built into the app (trust root)
  extension/companion-identity.js  identity + per-file hashes for self-check
  userscript/provider-source.js    companionBuildHash constant (patched in
                                   place, then the bundle is rebuilt)

buildHash is the SHA-256 of the canonical file list, one
"path:size:sha256" line per file, sorted by path. For the extension it
covers only the canonical source files committed in the repo (top-level
.js/.html/.json plus _locales), NOT the generated runtime/ artifacts:
agent_runtime.js/.wasm bytes differ between builds, so including them
made the deployed app pin a buildHash that no source-tree extension
(Load unpacked) could ever report. Runtime files stay in the app
manifest's per-file list and in the pinned package zip, so the
pre-install verifier still checks every shipped byte of a release
package; they are only excluded from buildHash and from the extension's
runtime self-integrity list. Generated identity/manifest files are
excluded to avoid a hash cycle: for the extension that is
companion-identity.js itself; for the userscript the embedded
companionBuildHash value is masked to zeros before hashing.

Honest scope: runtime self-reported version/buildHash only lets the app
tell native / outdated / unknown apart. A forger can copy the strings.
Real verification happens before install: SHA-256 + size pinning (the
app's file verifier), the store signature, and the release announcement.
MD5 is deliberately not used; its collisions are practical and SHA-256
costs the same here.

Usage:
  python3 tools/build-companion-manifest.py [--check] [--package-dir DIR]
--check verifies every generated output is up to date without writing.
--package-dir also writes the deterministic extension .zip whose
size/SHA-256 the manifest pins (publish exactly that file per release).
"""
import hashlib
import io
import json
import pathlib
import re
import subprocess
import sys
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


def sha256(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def build_hash(entries) -> str:
    canonical = "".join(f"{e['path']}:{e['size']}:{e['sha256']}\n" for e in entries)
    return sha256(canonical.encode())


def normalize_userscript(text: str) -> str:
    return MASK_RE.sub(r"\1/* masked by verifier */;", text)


def _entries(base, paths):
    entries = []
    for rel in sorted(paths):
        data = (base / rel).read_bytes()
        entries.append({"path": rel, "size": len(data), "sha256": sha256(data)})
    return entries


def extension_source_entries():
    """Canonical source files committed in the repo (buildHash input)."""
    base = ROOT / "extension"
    paths = [
        path.name for path in base.iterdir()
        if path.is_file() and path.suffix in (".js", ".html", ".json")
        and path.name not in ("companion-identity.js", "package.json")
    ]
    paths += [path.relative_to(base).as_posix() for path in base.glob("_locales/*/messages.json")]
    return _entries(base, paths)


def extension_runtime_entries():
    """Generated runtime/ artifacts (not in git; bytes vary per build).

    Returns None when runtime/ has not been built yet, so --check and
    identity generation still work in a clean source tree.
    """
    base = ROOT / "extension"
    paths = ["runtime/" + asset for asset in EXTENSION_RUNTIME]
    present = [(base / rel).exists() for rel in paths]
    if not any(present):
        return None
    if not all(present):
        missing = [rel for rel, ok in zip(paths, present) if not ok]
        sys.exit("extension/runtime is incomplete, missing: " + ", ".join(missing)
                 + " (run sh tools/build-extension.sh)")
    return _entries(base, paths)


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


def extension_package(entries, version, identity_js):
    """Deterministic unsigned zip of the shipped files (stored, fixed date)."""
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w", zipfile.ZIP_STORED) as archive:
        for name in sorted([entry["path"] for entry in entries] + ["companion-identity.js"]):
            info = zipfile.ZipInfo(name, date_time=(1980, 1, 1, 0, 0, 0))
            info.external_attr = 0o644 << 16
            data = identity_js.encode() if name == "companion-identity.js" else (ROOT / "extension" / name).read_bytes()
            archive.writestr(info, data)
    data = buffer.getvalue()
    return {"file": f"wasm-agent-companion-{version}.zip",
            "size": len(data), "sha256": sha256(data)}, data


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
    # buildHash covers canonical source files only (see module docstring):
    # a source-tree extension loaded unpacked reports the same hash the
    # deployed app pins, regardless of how its runtime/ was built.
    ext_hash = build_hash(source_entries)
    identity_js = (
        "// Generated by tools/build-companion-manifest.py; do not edit by hand.\n"
        "// Excluded from its own buildHash/file list to avoid a hash cycle.\n"
        "// companionFiles lists canonical source files only; generated\n"
        "// runtime/ artifacts are excluded (their bytes vary per build and\n"
        "// are pinned per release package in the app manifest instead).\n"
        f"export const companionIdentity = {{kind: 'extension', version: '{ext_version}', "
        f"buildHash: '{ext_hash}', protocol: {PROTOCOL}}};\n"
        "export const companionFiles = "
        + json.dumps(source_entries, indent=2) + ";\n")
    runtime_entries = extension_runtime_entries()
    if runtime_entries is None:
        # Clean source tree: keep the published package pin; there are no
        # runtime bytes to package until build-extension.sh runs.
        entries = sorted(source_entries + pinned_runtime_entries(),
                         key=lambda e: e["path"])
        package = pinned_manifest_extension().get("package") or {
            "file": f"wasm-agent-companion-{ext_version}.zip", "size": 0,
            "sha256": ZERO_HASH}
        package_bytes = None
    else:
        entries = sorted(source_entries + runtime_entries, key=lambda e: e["path"])
        package, package_bytes = extension_package(entries, ext_version, identity_js)
    user = userscript_state()
    manifest = {
        "protocol": PROTOCOL,
        "extension": {
            "kind": "extension", "version": ext_version, "protocol": PROTOCOL,
            "buildHash": ext_hash, "package": package, "files": entries,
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
    return app_js, identity_js, user, package, package_bytes


def main():
    check = "--check" in sys.argv
    package_dir = None
    if "--package-dir" in sys.argv:
        package_dir = pathlib.Path(sys.argv[sys.argv.index("--package-dir") + 1])
    if not check:
        # Bundle first so the userscript hash covers the current sources.
        subprocess.run([sys.executable, str(ROOT / "tools" / "build-userscript.py")],
                       check=True)
    app_js, identity_js, user, package, package_bytes = render()
    outputs = [(ROOT / "app" / "js" / "companion-manifest.js", app_js),
               (ROOT / "extension" / "companion-identity.js", identity_js)]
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
        app_js, identity_js, user, package, package_bytes = render()
        outputs = [(ROOT / "app" / "js" / "companion-manifest.js", app_js),
                   (ROOT / "extension" / "companion-identity.js", identity_js)]
    for path, text in outputs:
        path.write_text(text)
    if package_dir:
        if package_bytes is None:
            sys.exit("extension/runtime is not built; run sh tools/build-extension.sh "
                     "before --package-dir")
        package_dir.mkdir(parents=True, exist_ok=True)
        (package_dir / package["file"]).write_bytes(package_bytes)
    extension = json.loads(app_js.split("=", 1)[1].rstrip(";\n"))["extension"]
    print(f"extension {extension['version']} buildHash={extension['buildHash']}")
    print(f"userscript {user['version']} buildHash={user['buildHash']}")
    print(f"package {package['file']} size={package['size']} sha256={package['sha256']}")


if __name__ == "__main__":
    main()
