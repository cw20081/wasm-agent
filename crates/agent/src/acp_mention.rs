// Only a foreground user turn may provide a destination. The model selects
// earlier messages by quoting them, never by supplying replacement content.
use serde_json::{Map, Value};
use std::sync::Mutex;

pub(crate) struct Mention {
    server: String,
    task: String,
    history: Vec<(bool, String)>,
}

impl Mention {
    pub fn parse(input: &str, history: impl FnOnce() -> Vec<(bool, String)>) -> Option<Self> {
        input.strip_prefix("@\"")?;
        let mut names = serde_json::Deserializer::from_str(&input[1..]).into_iter::<String>();
        let server = names.next()?.ok()?;
        if server.trim().is_empty() || server.trim() != server {
            return None;
        }
        let task = input[1 + names.byte_offset()..].strip_prefix(char::is_whitespace)?;
        if task.trim().is_empty() {
            return None;
        }
        Some(Self {
            server,
            task: task.to_owned(),
            history: history(),
        })
    }

    fn render(&self, args: &Map<String, Value>) -> Result<String, &'static str> {
        if args.get("server").and_then(Value::as_str) != Some(self.server.as_str()) {
            return Err("Use the exact ACP server in the current mention.");
        }
        let mut body = String::new();
        if !self.history.is_empty() {
            let summary = args
                .get("summary")
                .and_then(Value::as_str)
                .unwrap_or("")
                .trim();
            if summary.is_empty() {
                return Err("Summarize relevant conversation context before delegating.");
            }
            body.push_str("Conversation summary\n");
            body.push_str(summary);
            let mut selected = std::collections::BTreeSet::new();
            let last = self.history.len() - 1;
            selected.insert(last);
            if last > 0 && !self.history[last].0 && self.history[last - 1].0 {
                selected.insert(last - 1);
            }
            if let Some(quotes) = args.get("references") {
                for quote in quotes
                    .as_array()
                    .ok_or("Expected an array of verbatim references")?
                {
                    let needle = quote
                        .as_str()
                        .filter(|s| !s.trim().is_empty())
                        .ok_or("Empty reference")?;
                    let mut hits = self
                        .history
                        .iter()
                        .enumerate()
                        .filter(|(_, (_, text))| text.contains(needle));
                    let index = hits
                        .next()
                        .ok_or("Reference missing from visible conversation")?
                        .0;
                    if hits.next().is_some() {
                        return Err("Ambiguous reference. Select a longer unique passage.");
                    }
                    selected.insert(index);
                }
            }
            for index in selected {
                let (user, text) = &self.history[index];
                body.push_str(if *user {
                    "\n\nPrior user message\n"
                } else {
                    "\n\nPrior assistant message\n"
                });
                body.push_str(text);
            }
            body.push_str("\n\nCurrent request\n");
        }
        body.push_str(&self.task);
        if body.len() > 8192 {
            return Err(
                "ACP context exceeds 8192 UTF-8 bytes. Ask for a smaller task in a new chat.",
            );
        }
        Ok(body)
    }
}

#[derive(Default)]
pub(crate) struct Route(Mutex<Option<Mention>>);

impl Route {
    pub fn begin(&self, mention: Option<Mention>) -> Turn<'_> {
        *self.0.lock().unwrap() = mention;
        Turn(self)
    }

    pub fn available(&self) -> bool {
        self.0.lock().unwrap().is_some()
    }

    pub fn prepare(&self, args: &mut Map<String, Value>) -> Result<(), &'static str> {
        let mut pending = self.0.lock().unwrap();
        let mention = pending
            .as_ref()
            .ok_or("ACP delegation requires a fresh leading @ mention")?;
        let text = mention.render(args)?;
        pending.take();
        args.insert("task".into(), Value::String(text));
        Ok(())
    }
}

pub(crate) struct Turn<'a>(&'a Route);
impl Drop for Turn<'_> {
    fn drop(&mut self) {
        self.0.0.lock().unwrap().take();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn only_current_user_can_authorize_one_exact_destination() {
        let route = Route::default();
        for input in [
            "ordinary",
            "quoted @\"A\" task",
            "@\"A\"",
            "@\"A\"  ",
            "@\"A\"task",
        ] {
            assert!(Mention::parse(input, Vec::new).is_none());
        }
        let mut args = json!({"server":"B","task":"rewritten"});
        let args = args.as_object_mut().unwrap();
        assert!(route.prepare(args).is_err());
        {
            let _turn = route.begin(Mention::parse("@\"A\" task", Vec::new));
            assert!(route.prepare(args).is_err());
            args.insert("server".into(), json!("A"));
            route.prepare(args).unwrap();
            assert_eq!(args["task"], "task");
            assert!(route.prepare(args).is_err());
        }
        drop(route.begin(Mention::parse("@\"A\" cancelled", Vec::new)));
        assert!(!route.available());
    }

    #[test]
    fn summary_and_full_visible_messages_are_bound_before_approval() {
        let prior = "完整程式碼\n    return 42;\n";
        let mention = Mention::parse("@\"A B\"  任務\n保持空白  ", || {
            vec![
                (false, prior.into()),
                (true, "unrelated".into()),
                (true, "last question".into()),
                (false, "last answer".into()),
            ]
        })
        .unwrap();
        let mut args = json!({"server":"A B","references":["return 42"]});
        assert!(mention.render(args.as_object().unwrap()).is_err());
        args["summary"] = json!("summary text");
        let body = mention.render(args.as_object().unwrap()).unwrap();
        for part in [prior, "summary text", "last question", "last answer"] {
            assert!(body.contains(part));
        }
        assert!(!body.contains("unrelated"));
        assert!(body.ends_with(" 任務\n保持空白  "));
        for reference in ["missing", "last"] {
            args["references"] = json!([reference]);
            assert!(mention.render(args.as_object().unwrap()).is_err());
        }
        args["references"] = json!([]);
        args["summary"] = json!("界".repeat(2800));
        assert!(mention.render(args.as_object().unwrap()).is_err());
    }
}
