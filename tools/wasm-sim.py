#!/usr/bin/env python3
"""Type-check the wasm32 code paths of the goose crates on a NATIVE toolchain.

The sandbox this was developed in cannot install the wasm32 target, but the first wave of wasm
porting errors (Send / ?Send mismatches, missing trait bounds) does not need wasm32 itself. We copy
the crates, rewrite `target_arch = "wasm32"` into a custom cfg `wasm_sim`, and compile natively with
RUSTFLAGS="--cfg wasm_sim". It does NOT catch wasm-only API gaps (e.g. reqwest builder methods,
std::time::Instant): those only show up in a real `--target wasm32-unknown-unknown` build.
"""
import re, shutil, subprocess, sys, glob, os, pathlib

root = pathlib.Path(__file__).resolve().parent.parent
subprocess.run(["sh", str(root / "tools" / "setup-vendor.sh")], check=True)
sim = pathlib.Path(sys.argv[1]).resolve()
reg = glob.glob(os.path.expanduser("~/.cargo/registry/src/*/"))[0]
VER = "0.1.0-alpha.13"
srcs = {
    "goose-provider-types": pathlib.Path(reg) / f"goose-provider-types-{VER}",
    "goose-agent": pathlib.Path(reg) / f"goose-agent-{VER}",
    "goose-providers": root / "vendor" / "goose-providers",
}
shutil.rmtree(sim, ignore_errors=True)
sim.mkdir(parents=True)
for name, src in srcs.items():
    dst = sim / name
    shutil.copytree(src, dst, ignore=shutil.ignore_patterns("target", "tests", "benches", "examples"))
    for f in dst.rglob("*.rs"):
        t = f.read_text()
        f.write_text(t.replace('target_arch = "wasm32"', "wasm_sim"))
    cargo = dst / "Cargo.toml"
    t = cargo.read_text()
    # drop [[test]] / [[bench]] / [[example]] tables (we removed those dirs)
    t = re.sub(r"\n\[\[(test|bench|example)\]\].*?(?=\n\[|\Z)", "\n", t, flags=re.S)
    # wasm-only rmcp table: merge its feature into the main one
    t = re.sub(r"\n\[target\.'cfg\(target_arch = \"wasm32\"\)'\.dependencies\.rmcp\].*?(?=\n\[|\Z)", "\n", t, flags=re.S)
    t = re.sub(r"(\[dependencies\.rmcp\]\nversion = \"[^\"]+\"\nfeatures = \[)", r'\1\n    "local",', t)
    # wasm-only tables that duplicate a normal dependency are dropped (the native features win)
    for m in re.finditer(r"\n\[target\.'cfg\(target_arch = \"wasm32\"\)'\.dependencies\.([\w-]+)\]", t):
        name = m.group(1)
        if f"\n[dependencies.{name}]" in t:
            t = re.sub(r"\n\[target\.'cfg\(target_arch = \"wasm32\"\)'\.dependencies\." + re.escape(name) + r"\].*?(?=\n\[|\Z)", "\n", t, flags=re.S)
    # other wasm-only dependency tables become unconditional; wasm dev-deps are dropped
    t = re.sub(r"\n\[target\.'cfg\(target_arch = \"wasm32\"\)'\.dev-dependencies\.[^\]]+\].*?(?=\n\[|\Z)", "\n", t, flags=re.S)
    t = t.replace("[target.'cfg(target_arch = \"wasm32\")'.dependencies.", "[dependencies.")
    cargo.write_text(t)

(sim / "Cargo.toml").write_text(f'''[workspace]
members = ["check"]
resolver = "2"
[patch.crates-io]
goose-provider-types = {{ path = "goose-provider-types" }}
goose-agent = {{ path = "goose-agent" }}
goose-providers = {{ path = "goose-providers" }}
''')
(sim / "check/src").mkdir(parents=True)
(sim / "check/Cargo.toml").write_text('''[package]
name = "check"
version = "0.0.0"
edition = "2021"
[dependencies]
goose-provider-types = "=0.1.0-alpha.13"
goose-agent = "=0.1.0-alpha.13"
goose-providers = { version = "=0.1.0-alpha.13", default-features = false, features = ["rustls-tls"] }
''')
(sim / "check/src/lib.rs").write_text("")
env = dict(os.environ, RUSTFLAGS="--cfg wasm_sim --check-cfg=cfg(wasm_sim) -Awarnings", RUSTUP_TOOLCHAIN="stable")
sys.exit(subprocess.call(["cargo", "check", "-p", "check", "--message-format=short"], cwd=sim, env=env))
