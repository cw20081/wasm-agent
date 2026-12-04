//! Stock ACP events reduced into the same UI state as a local Worker.
use agent_wire::{SessionRow, Snapshot};
use serde_json::Value;
pub fn apply_update(state: &mut Snapshot, params: &Value) {
    if params["sessionId"].as_str() != Some(state.active.as_str()) {
        return;
    }
    let u = &params["update"];
    match u["sessionUpdate"].as_str() {
        Some("user_message_chunk" | "agent_message_chunk") => {
            let user = u["sessionUpdate"] == "user_message_chunk";
            if let Some(text) = u["content"]["text"].as_str() {
                if let Some((last_user, body)) = state
                    .transcript
                    .last_mut()
                    .filter(|(role, _)| *role == user)
                {
                    let _ = last_user;
                    body.push_str(text);
                } else {
                    state.transcript.push((user, text.into()));
                }
            }
        }
        Some("available_commands_update") => {
            if let Some(commands) = u["availableCommands"].as_array() {
                state.commands = commands.clone();
            }
        }
        Some("current_mode_update") => {
            if let Some(mode) = u["currentModeId"].as_str() {
                state.mode = mode.into();
            }
        }
        Some("session_info_update") => {
            if let Some(title) = u["title"].as_str() {
                if let Some(row) = state.sessions.iter_mut().find(|r| r.id == state.active) {
                    row.title = title.into();
                    row.untitled = false;
                }
            }
        }
        _ => (),
    }
}
pub fn session_rows(value: &Value, active: &str) -> Vec<SessionRow> {
    value["sessions"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|s| {
            let id = s["sessionId"].as_str()?.to_string();
            Some(SessionRow {
                backend: "goose".into(),
                cwd: s["cwd"].as_str().unwrap_or("").into(),
                active: id == active,
                id,
                title: s["title"].as_str().unwrap_or("Goose session").into(),
                untitled: false,
            })
        })
        .collect()
}
#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    #[test]
    fn replay_and_live_chunks_respect_session_and_preserve_text() {
        let mut s = Snapshot {
            active: "server-1".into(),
            ..Default::default()
        };
        for (id, kind, text) in [
            ("other", "agent_message_chunk", "private"),
            ("server-1", "user_message_chunk", "訂位"),
            ("server-1", "agent_message_chunk", "好"),
            ("server-1", "agent_message_chunk", "的"),
        ] {
            apply_update(
                &mut s,
                &json!({"sessionId":id,"update":{"sessionUpdate":kind,"content":{"type":"text","text":text}}}),
            );
        }
        assert_eq!(
            s.transcript,
            vec![(true, "訂位".into()), (false, "好的".into())]
        );
    }
    #[test]
    fn list_uses_native_ids() {
        let rows = session_rows(
            &json!({"sessions":[{"sessionId":"native","title":"設定"},{"title":"invalid"}]}),
            "native",
        );
        assert_eq!(rows.len(), 1);
        assert!(rows[0].active);
        assert!(!rows[0].untitled);
    }
}
