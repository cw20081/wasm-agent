use futures::future::{AbortHandle, AbortRegistration};
use std::collections::{HashMap, hash_map::Entry};

#[derive(Default)]
pub(super) struct Inflight(HashMap<String, (String, AbortHandle)>);

impl Inflight {
    pub fn start(&mut self, key: String, method: &str) -> Option<(AbortHandle, AbortRegistration)> {
        let Entry::Vacant(entry) = self.0.entry(key) else {
            return None;
        };
        let (handle, registration) = AbortHandle::new_pair();
        entry.insert((method.to_owned(), handle.clone()));
        Some((handle, registration))
    }

    pub fn cancel(&mut self, key: &str) -> Option<String> {
        let (method, handle) = self.0.remove(key)?;
        handle.abort();
        Some(method)
    }

    pub fn finish(&mut self, key: &str, handle: &AbortHandle) -> bool {
        // Cancellation releases the ID immediately. Its next owner may already be running.
        !handle.is_aborted() && self.0.remove(key).is_some()
    }

    pub fn close(&mut self) {
        for (_, (_, handle)) in self.0.drain() {
            handle.abort();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cancelled_task_cannot_remove_reused_id() {
        let mut calls = Inflight::default();
        let (old, _) = calls.start("1".into(), "session/prompt").unwrap();
        assert!(calls.start("1".into(), "duplicate").is_none());
        assert_eq!(calls.cancel("1").as_deref(), Some("session/prompt"));
        let (new, _) = calls
            .start("1".into(), "session/request_permission")
            .unwrap();
        assert!(!calls.finish("1", &old));
        assert_eq!(
            calls.cancel("1").as_deref(),
            Some("session/request_permission")
        );
        assert!(new.is_aborted());
        let (done, _) = calls.start("1".into(), "session/new").unwrap();
        assert!(calls.finish("1", &done));
        let (pending, _) = calls.start("1".into(), "session/load").unwrap();
        calls.close();
        assert!(pending.is_aborted());
    }
}
