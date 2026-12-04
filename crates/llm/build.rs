fn main() {
    let root = std::path::PathBuf::from(std::env::var("CARGO_MANIFEST_DIR").unwrap())
        .join("../../vendor/goose-providers/src/declarative/definitions");
    println!("cargo:rerun-if-changed={}", root.display());
    let mut paths: Vec<_> = std::fs::read_dir(root)
        .unwrap()
        .map(|e| e.unwrap().path())
        .filter(|p| p.extension().is_some_and(|e| e == "json"))
        .collect();
    paths.sort();
    let source = format!(
        "&[{}]",
        paths
            .iter()
            .map(|p| format!("include_str!({:?})", p))
            .collect::<Vec<_>>()
            .join(",")
    );
    std::fs::write(
        std::path::PathBuf::from(std::env::var("OUT_DIR").unwrap()).join("catalog.rs"),
        source,
    )
    .unwrap();
}
