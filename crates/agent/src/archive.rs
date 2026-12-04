//! Goose JSON payload in a vault-encrypted archive. Plain JSON is accepted only on import.
use crate::Cipher;
use goose_provider_types::conversation::message::Message;
use serde::{Deserialize, Serialize};
pub const LABEL: &str = "session-export/v1";
pub fn file_name(id: &str) -> String {
    format!(".goose/exports/{id}-{}.enc", uuid::Uuid::new_v4())
}
#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Envelope {
    format: String,
    version: u8,
    sealed: String,
}

pub async fn export(cipher: &dyn Cipher, id: &str, messages: &[Message]) -> Result<String, String> {
    let data = serde_json::to_vec(&serde_json::json!({"id":id,"conversation":messages}))
        .map_err(|e| e.to_string())?;
    serde_json::to_string_pretty(&Envelope {
        format: "wasm-agent-encrypted-session".into(),
        version: 1,
        sealed: cipher.seal(LABEL, &data).await?,
    })
    .map_err(|e| e.to_string())
}

pub async fn import(cipher: &dyn Cipher, text: &str) -> Result<Vec<Message>, String> {
    if text.len() > 16 * 1024 * 1024 {
        return Err("匯入檔案超過 16 MiB".into());
    }
    let mut value: serde_json::Value = serde_json::from_str(text).map_err(|e| e.to_string())?;
    if value.get("format").is_some() {
        let envelope: Envelope = serde_json::from_value(value).map_err(|e| e.to_string())?;
        if envelope.version != 1 || envelope.format != "wasm-agent-encrypted-session" {
            return Err("不支援此匯出格式".into());
        }
        let plain = cipher.open(LABEL, &envelope.sealed).await?;
        if plain.len() > 16 * 1024 * 1024 {
            return Err("解密後檔案超過 16 MiB".into());
        }
        value = serde_json::from_slice(&plain).map_err(|e| e.to_string())?;
    }
    let messages: Vec<Message> = serde_json::from_value(
        value
            .get("conversation")
            .cloned()
            .ok_or("缺少 Goose conversation")?,
    )
    .map_err(|e| e.to_string())?;
    if messages.len() > 10_000 {
        return Err("匯入訊息超過 10,000 則".into());
    }
    // Archives never grant tool permissions or reactivate pending tool calls. Only the visible
    // text transcript becomes trusted conversational context; metadata and executable blocks do not.
    Ok(messages
        .into_iter()
        .filter(|m| m.is_user_visible())
        .filter_map(|m| {
            let text = m.as_concat_text();
            if text.is_empty() {
                return None;
            }
            let mut clean = if m.role == rmcp::model::Role::User {
                Message::user()
            } else {
                Message::assistant()
            }
            .with_text(text);
            clean.id = Some(uuid::Uuid::new_v4().to_string());
            Some(clean)
        })
        .collect())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test]
    async fn import_never_restores_pending_tool_requests_or_privileges() {
        let cipher = crate::log::test_support::FakeCipher;
        let tool = Message::assistant()
            .with_text("before tool")
            .with_tool_request(
                "call",
                Ok(rmcp::model::CallToolRequestParams::new("delete_file")),
            );
        let text = export(&cipher, "source", &[Message::user().with_text("hi"), tool])
            .await
            .unwrap();
        let imported = import(&cipher, &text).await.unwrap();
        assert_eq!(imported.len(), 2);
        assert!(
            imported
                .iter()
                .flat_map(|m| &m.content)
                .all(|c| c.as_tool_request().is_none())
        );
        assert!(
            import(&cipher, &text.replace("session-export/v1", "wrong-label"))
                .await
                .is_err()
        );
    }
}
