//! Goose retry policy, restricted to before response headers. Body/stream errors never replay.
use crate::BrokerError;
use goose_provider_types::{
    errors::ProviderError,
    retry::{RetryConfig, should_retry},
};
use std::{future::Future, time::Duration};

pub async fn sleep(duration: Duration) {
    #[cfg(target_arch = "wasm32")]
    gloo_timers::future::TimeoutFuture::new(duration.as_millis().min(u32::MAX as u128) as u32)
        .await;
    #[cfg(not(target_arch = "wasm32"))]
    tokio::time::sleep(duration).await;
}

pub async fn timed<T>(
    future: impl Future<Output = T>,
    duration: Duration,
    stage: &'static str,
) -> Result<T, BrokerError> {
    let work = std::pin::pin!(future);
    let timer = std::pin::pin!(sleep(duration));
    match futures::future::select(work, timer).await {
        futures::future::Either::Left((value, _)) => Ok(value),
        futures::future::Either::Right(_) => Err(BrokerError::Timeout(stage)),
    }
}

pub fn retry_delay(error: &BrokerError, attempt: usize) -> Option<Duration> {
    let config = RetryConfig {
        transient_only: true,
        ..Default::default()
    };
    if attempt > config.max_retries {
        return None;
    }
    let classified = match error {
        BrokerError::Http {
            status: 429,
            retry_after_ms,
            ..
        } => ProviderError::RateLimitExceeded {
            details: String::new(),
            retry_delay: retry_after_ms.map(Duration::from_millis),
        },
        BrokerError::Http {
            status: 500..=599, ..
        } => ProviderError::ServerError(String::new()),
        // A network failure/timeout may have reached the server already. Require an explicit
        // HTTP rejection before replaying; this also avoids retrying deterministic CORS errors.
        _ => return None,
    };
    if !should_retry(&classified, &config) {
        return None;
    }
    if let BrokerError::Http {
        retry_after_ms: Some(ms),
        ..
    } = error
    {
        // Never retry earlier than Retry-After. Very long waits are returned to the user.
        return (*ms <= 120_000).then(|| Duration::from_millis(*ms));
    }
    Some(config.delay_for_attempt(attempt))
}

pub async fn retry_before_headers<T, F, Fut, N, W, Wait>(
    mut open: F,
    mut notify: N,
    mut wait: W,
) -> Result<T, BrokerError>
where
    F: FnMut() -> Fut,
    Fut: Future<Output = Result<T, BrokerError>>,
    N: FnMut(Option<(usize, Duration)>),
    W: FnMut(Duration) -> Wait,
    Wait: Future<Output = ()>,
{
    let mut attempt = 0;
    loop {
        let result = open().await;
        let delay = result
            .as_ref()
            .err()
            .and_then(|e| retry_delay(e, attempt + 1));
        let Some(delay) = delay else {
            if attempt > 0 {
                notify(None);
            }
            return result;
        };
        attempt += 1;
        notify(Some((attempt, delay)));
        wait(delay).await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn policy_honors_retry_after_and_never_replays_uncertain_or_client_failures() {
        let err = |status, ms| BrokerError::Http {
            status,
            retry_after_ms: ms,
            message: String::new(),
        };
        assert_eq!(
            retry_delay(&err(429, Some(2500)), 1),
            Some(Duration::from_millis(2500))
        );
        assert!(retry_delay(&err(503, None), 1).is_some());
        for status in [400, 401, 403, 404, 409] {
            assert!(retry_delay(&err(status, None), 1).is_none());
        }
        assert!(retry_delay(&err(503, None), 4).is_none());
        assert!(retry_delay(&err(429, Some(999_999)), 1).is_none());
        assert!(retry_delay(&BrokerError::Timeout("headers"), 1).is_none());
        assert!(retry_delay(&BrokerError::Web("CORS/network".into()), 1).is_none());
    }
    #[tokio::test]
    async fn timeout_drops_pending_work_and_immediate_results_pass_through() {
        assert_eq!(
            timed(async { 42 }, Duration::from_secs(1), "test")
                .await
                .unwrap(),
            42
        );
        assert!(matches!(
            timed(
                futures::future::pending::<()>(),
                Duration::from_millis(1),
                "test"
            )
            .await,
            Err(BrokerError::Timeout(_))
        ));
    }
    #[tokio::test]
    async fn explicit_rejections_retry_before_headers_but_client_errors_stop_immediately() {
        use std::cell::Cell;
        let calls = Cell::new(0);
        let mut attempts = Vec::new();
        let result = retry_before_headers(
            || {
                let n = calls.get() + 1;
                calls.set(n);
                futures::future::ready(if n < 3 {
                    Err(BrokerError::Http {
                        status: 429,
                        retry_after_ms: Some(0),
                        message: String::new(),
                    })
                } else {
                    Ok(42)
                })
            },
            |state| attempts.push(state.map(|s| s.0)),
            |_| futures::future::ready(()),
        )
        .await
        .unwrap();
        assert_eq!(result, 42);
        assert_eq!(calls.get(), 3);
        assert_eq!(attempts, [Some(1), Some(2), None]);
        calls.set(0);
        let result: Result<(), _> = retry_before_headers(
            || {
                calls.set(calls.get() + 1);
                futures::future::ready(Err(BrokerError::Http {
                    status: 401,
                    retry_after_ms: None,
                    message: String::new(),
                }))
            },
            |_| {},
            |_| futures::future::ready(()),
        )
        .await;
        assert!(result.is_err());
        assert_eq!(calls.get(), 1);
    }
}
