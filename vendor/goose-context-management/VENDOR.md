# Source and browser adaptation

Source: official `goose-context-management` 0.1.0-alpha.13 crate from
https://static.crates.io/crates/goose-context-management/goose-context-management-0.1.0-alpha.13.crate
Upstream: https://github.com/aaif-goose/goose — Apache-2.0.

Only `src/model.rs` and `src/provider.rs` are adapted: use Goose's MaybeSend/MaybeSync bounds,
and async_trait(?Send) on wasm32. Native bounds and behavior are unchanged. This matches the
already-pinned goose-agent/provider-types split; browser futures stay on their owning local executor: agent futures now run in the
dedicated headless WASM Worker; browser-host futures stay on the Window thread.
No JS future is migrated between threads. Compaction algorithms, templates and summary parsing are upstream code.
