//! Clock and timeout helpers that also work in the browser.
//!
//! On `wasm32-unknown-unknown` there is no tokio runtime and `std::time::Instant::now()` panics,
//! so use `web_time::Instant` (a drop-in that is `std` natively and `performance.now()` in the
//! browser) and implement `timeout` on the JS timer (`gloo-timers`).

use std::future::Future;
use std::time::Duration;

pub use web_time::Instant;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Elapsed;

impl std::fmt::Display for Elapsed {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "deadline has elapsed")
    }
}
impl std::error::Error for Elapsed {}

#[cfg(not(target_arch = "wasm32"))]
pub async fn timeout<F: Future>(duration: Duration, future: F) -> Result<F::Output, Elapsed> {
    tokio::time::timeout(duration, future).await.map_err(|_| Elapsed)
}

/// Marks a JS-backed future `Send`. Sound only because `wasm32-unknown-unknown` (without
/// atomics/threads) runs everything on one thread, so the value never actually crosses threads.
#[cfg(target_arch = "wasm32")]
struct AssertSend<T>(T);
#[cfg(target_arch = "wasm32")]
unsafe impl<T> Send for AssertSend<T> {}
#[cfg(target_arch = "wasm32")]
impl<T: Future> Future for AssertSend<T> {
    type Output = T::Output;
    fn poll(
        self: std::pin::Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
    ) -> std::task::Poll<Self::Output> {
        // SAFETY: structural pinning of the only field.
        unsafe { self.map_unchecked_mut(|s| &mut s.0) }.poll(cx)
    }
}

#[cfg(target_arch = "wasm32")]
pub async fn timeout<F: Future>(duration: Duration, future: F) -> Result<F::Output, Elapsed> {
    use futures::future::{Either, select};
    let mut sleep = AssertSend(Box::pin(gloo_timers::future::sleep(duration)));
    futures::pin_mut!(future);
    match select(future, &mut sleep).await {
        Either::Left((out, _)) => Ok(out),
        Either::Right(_) => Err(Elapsed),
    }
}
