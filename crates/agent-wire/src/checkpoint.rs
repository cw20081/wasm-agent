//! Rich, completed-turn conversation transfer into stock Goose Session JSON.
//! Execution privileges/extensions/provider credentials are never imported from the browser.
use serde_json::{Value, json};
use std::collections::HashSet;
pub fn session(
    checkpoint: &Value,
    cwd: &str,
    name: &str,
    timestamp: &str,
) -> Result<Value, String> {
    let messages = checkpoint["conversation"]
        .as_array()
        .ok_or("Missing conversation")?;
    if messages.len() > 10_000 {
        return Err("Checkpoint exceeds 10,000 messages".into());
    }
    let mut pending = HashSet::new();
    let mut completed = HashSet::new();
    for message in messages {
        for content in message["content"]
            .as_array()
            .ok_or("Invalid message content")?
        {
            match content["type"].as_str() {
                Some("toolRequest") => {
                    let id = content["id"].as_str().ok_or("Tool request has no id")?;
                    if !pending.insert(id) || completed.contains(id) {
                        return Err("Duplicate tool request id".into());
                    }
                }
                Some("toolResponse") => {
                    let id = content["id"].as_str().ok_or("Tool response has no id")?;
                    if !pending.remove(id) {
                        return Err("Unpaired tool response".into());
                    }
                    completed.insert(id);
                }
                Some("toolConfirmationRequest" | "actionRequired") => {
                    return Err("Resolve pending tool approval before handoff".into());
                }
                _ => (),
            }
        }
    }
    if !pending.is_empty() {
        return Err("Complete or cancel pending tools before handoff".into());
    }
    Ok(
        json!({"id":checkpoint["id"],"working_dir":cwd,"name":name,"user_set_name":true,
        "session_type":"acp","created_at":timestamp,"updated_at":timestamp,"extension_data":{},
        "message_count":messages.len(),"conversation":messages,"goose_mode":"approve"}),
    )
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn preserves_completed_tools_and_rejects_pending_effects() {
        let request = json!({"type":"toolRequest","id":"call","toolCall":{"name":"write_file","arguments":{"path":"a"}}});
        let response = json!({"type":"toolResponse","id":"call","toolResult":{"content":[{"type":"text","text":"done"}]}});
        let mut c = json!({"id":"local","conversation":[{"role":"assistant","content":[request]}]});
        assert!(session(&c, "/work", "title", "2026-11-17T00:00:00Z").is_err());
        c["conversation"]
            .as_array_mut()
            .unwrap()
            .push(json!({"role":"user","content":[response]}));
        let s = session(&c, "/work", "title", "2026-11-17T00:00:00Z").unwrap();
        assert_eq!(s["conversation"], c["conversation"]);
        assert_eq!(s["goose_mode"], "approve");
        assert_eq!(s["extension_data"], json!({}));
        assert!(s.get("provider_name").is_none());
    }
}
