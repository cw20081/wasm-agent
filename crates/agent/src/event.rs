//! The persisted form of a GDK effect.
//!
//! goose's own `SessionManager::apply_effects` turns each effect into a database write. Here each
//! effect becomes one [`Event`] appended to an encrypted log, and replaying the log rebuilds the
//! conversation. Same effects, different sink (append-only instead of SQL UPDATEs), which is what
//! makes incremental cloud sync and "no overwrite" possible.

use anyhow::Result;
use goose_agent::operation::ConversationEffect;
use goose_provider_types::conversation::{
    Conversation, message::Message, token_usage::ProviderUsage,
};
use serde::{Deserialize, Serialize};

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(tag = "t", rename_all = "snake_case")]
pub enum Event {
    WorkerSelection {
        selection: crate::WorkerSelection,
    },
    Delegation {
        child_id: String,
        parent_id: String,
        state: String,
        prompt: Option<String>,
        worker: crate::WorkerSelection,
    },
    DelegationOrigin {
        parent_id: String,
    },
    SetReviewMode,
    SetMode {
        mode: goose_provider_types::goose_mode::GooseMode,
    },
    SetReadOnly {
        read_only: bool,
    },
    SetContextPercent {
        percent: usize,
    },
    TaskPlan { plan: Option<crate::TaskPlan> },
    SetTodo {
        content: String,
    },
    Approval {
        request_id: String,
        tool: String,
        arguments_hash: String,
        summary: String,
        decision: String,
        source: String,
        at_ms: u64,
    },
    /// `ConversationEffect::AppendMessage`
    Append {
        message: Message,
    },
    /// `ConversationEffect::ReplaceConversation` (also how compaction will be recorded)
    Replace {
        messages: Vec<Message>,
    },
    /// `ConversationEffect::SetMessageVisibility`
    SetVisibility {
        message_id: String,
        user_visible: bool,
        agent_visible: bool,
    },
    /// `ConversationEffect::SetMessageOperationNote`
    SetOperationNote {
        message_id: String,
        operation: String,
        key: String,
        value: serde_json::Value,
    },
    PatchToolMeta {
        tool_call_id: String,
        patch: serde_json::Value,
    },
    /// Token usage of one model call (kept for accounting; does not change the conversation).
    Usage {
        usage: ProviderUsage,
    },
    /// Host-level compensation: drop everything after the first `keep` messages. Used to retract
    /// a failed turn without ever rewriting or deleting log entries.
    Truncate {
        keep: usize,
    },
}

impl Event {
    pub fn from_conversation_effect(effect: &ConversationEffect) -> Result<Self> {
        Ok(match effect {
            ConversationEffect::AppendMessage(m) => Event::Append { message: m.clone() },
            ConversationEffect::ReplaceConversation(c) => Event::Replace {
                messages: c.messages().clone(),
            },
            ConversationEffect::SetMessageVisibility {
                message_id,
                user_visible,
                agent_visible,
            } => Event::SetVisibility {
                message_id: message_id.clone(),
                user_visible: *user_visible,
                agent_visible: *agent_visible,
            },
            ConversationEffect::SetMessageOperationNote {
                message_id,
                operation,
                key,
                value,
            } => Event::SetOperationNote {
                message_id: message_id.clone(),
                operation: operation.clone(),
                key: key.clone(),
                value: value.clone(),
            },
            ConversationEffect::PatchToolRequestMeta {
                tool_call_id,
                patch,
            } => Event::PatchToolMeta {
                tool_call_id: tool_call_id.clone(),
                patch: patch.clone(),
            },
        })
    }
}

/// Apply one event to an in-memory conversation (used both live and when replaying the log).
pub fn apply(conversation: &mut Conversation, event: &Event) {
    match event {
        Event::Append { message } => conversation.push(message.clone()),
        Event::Replace { messages } => {
            *conversation = Conversation::new_unvalidated(messages.clone())
        }
        Event::SetVisibility {
            message_id,
            user_visible,
            agent_visible,
        } => {
            for m in conversation.messages_mut() {
                if m.id.as_deref() == Some(message_id.as_str()) {
                    m.metadata.user_visible = *user_visible;
                    m.metadata.agent_visible = *agent_visible;
                }
            }
        }
        Event::SetOperationNote {
            message_id,
            operation,
            key,
            value,
        } => {
            for m in conversation.messages_mut() {
                if m.id.as_deref() == Some(message_id.as_str()) {
                    m.metadata.set_operation_note(operation, key, value.clone());
                }
            }
        }
        Event::WorkerSelection { .. }
        | Event::Delegation { .. }
        | Event::DelegationOrigin { .. }
        | Event::Usage { .. }
        | Event::SetReviewMode
        | Event::SetMode { .. }
        | Event::SetReadOnly { .. }
        | Event::SetContextPercent { .. }
        | Event::TaskPlan { .. }
        | Event::SetTodo { .. }
        | Event::Approval { .. } => {}
        Event::PatchToolMeta {
            tool_call_id,
            patch,
        } => {
            // Match Goose SessionStorage::update_tool_request_meta / merge_tool_meta:
            // newest matching call wins; shallow key merge (aaif-goose/goose, Apache-2.0).
            for message in conversation.messages_mut().iter_mut().rev() {
                let request = message.content.iter_mut().find_map(|block| match block {
                    goose_provider_types::conversation::message::MessageContentBlock::ToolRequest(r) if r.id == *tool_call_id => Some(r),
                    _ => None,
                });
                if let Some(request) = request {
                    let mut base = match request.tool_meta.take() {
                        Some(serde_json::Value::Object(map)) => map,
                        _ => serde_json::Map::new(),
                    };
                    if let Some(patch) = patch.as_object() {
                        for (key, value) in patch {
                            base.insert(key.clone(), value.clone());
                        }
                    }
                    request.tool_meta = Some(serde_json::Value::Object(base));
                    break;
                }
            }
        }
        Event::Truncate { keep } => conversation.messages_mut().truncate(*keep),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    fn call() -> Message {
        Message::assistant().with_tool_request_with_metadata(
            "reused",
            Ok(rmcp::model::CallToolRequestParams::new("read_file")),
            None,
            Some(json!({"keep":true,"nested":{"old":1}})),
        )
    }
    #[tokio::test]
    async fn tool_metadata_patches_survive_encrypted_reload_and_only_change_latest_call() {
        use crate::log::{MemoryStore, SessionLog, test_support::FakeCipher};
        use std::sync::Arc;
        let store = Arc::new(MemoryStore::default());
        let log = SessionLog::new(store.clone(), Arc::new(FakeCipher), "meta");
        log.load().await.unwrap();
        let patch = Event::from_conversation_effect(&ConversationEffect::PatchToolRequestMeta {
            tool_call_id: "reused".into(),
            patch: json!({"title":"read file", "nested":{"new":2}}),
        })
        .unwrap();
        log.append(&[
            Event::Append { message: call() },
            Event::Append { message: call() },
            patch,
        ])
        .await
        .unwrap();
        let loaded = SessionLog::new(store, Arc::new(FakeCipher), "meta")
            .load()
            .await
            .unwrap();
        let conversation = replay(&loaded);
        let metas: Vec<_> = conversation
            .messages()
            .iter()
            .flat_map(|m| &m.content)
            .filter_map(|c| c.as_tool_request())
            .map(|r| r.tool_meta.clone().unwrap())
            .collect();
        assert_eq!(metas[0], json!({"keep":true,"nested":{"old":1}}));
        assert_eq!(
            metas[1],
            json!({"keep":true,"nested":{"new":2},"title":"read file"})
        );
    }
    #[test]
    fn missing_call_is_a_noop_and_nonobject_patches_preserve_existing_keys() {
        let mut conversation = Conversation::new_unvalidated([call()]);
        let before = serde_json::to_value(conversation.messages()).unwrap();
        apply(
            &mut conversation,
            &Event::PatchToolMeta {
                tool_call_id: "missing".into(),
                patch: json!({"x":1}),
            },
        );
        apply(
            &mut conversation,
            &Event::PatchToolMeta {
                tool_call_id: "reused".into(),
                patch: json!(null),
            },
        );
        assert_eq!(
            serde_json::to_value(conversation.messages()).unwrap(),
            before
        );
    }
}

pub fn replay(events: &[Event]) -> Conversation {
    let mut c = Conversation::new_unvalidated([]);
    for e in events {
        apply(&mut c, e);
    }
    c
}

/// Text of an assistant chunk carried by `event`, if it is one.
pub fn assistant_text(event: &goose_agent::events::AgentEvent) -> Option<String> {
    match event {
        goose_agent::events::AgentEvent::Message(m) if m.role == rmcp::model::Role::Assistant => {
            Some(m.as_concat_text())
        }
        _ => None,
    }
}

/// Names of the tools an assistant chunk asks to call (for a "working…" indicator).
pub fn tool_calls(event: &goose_agent::events::AgentEvent) -> Vec<String> {
    match event {
        goose_agent::events::AgentEvent::Message(m) if m.role == rmcp::model::Role::Assistant => m
            .content
            .iter()
            .filter_map(|c| c.as_tool_request())
            .filter_map(|r| r.tool_call.as_ref().ok().map(|c| c.name.to_string()))
            .collect(),
        _ => Vec::new(),
    }
}
