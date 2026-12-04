use agent_wire::acp;
use base64::{Engine as _, engine::general_purpose::STANDARD};
use serde_json::{Value, json};

pub const MAX_IMAGE: usize = 3 * 1024 * 1024;
pub const MAX_TEXT: usize = 128 * 1024;

pub fn attachment(
    capabilities: &Value,
    name: &str,
    mime: &str,
    bytes: &[u8],
) -> Result<Value, String> {
    if bytes.is_empty()
        || name.is_empty()
        || name.len() > 255
        || name.contains(['/', '\\'])
        || name.chars().any(char::is_control)
    {
        return Err("Invalid attachment name or empty file".into());
    }
    let block = match mime {
        "image/png" | "image/jpeg" | "image/webp" | "image/gif" => {
            if capabilities["image"] != true || bytes.len() > MAX_IMAGE {
                return Err(
                    "Server image capability required; each image is limited to 3 MiB".into(),
                );
            }
            let valid = match mime {
                "image/png" => bytes.starts_with(b"\x89PNG\r\n\x1a\n"),
                "image/jpeg" => bytes.starts_with(b"\xff\xd8\xff"),
                "image/gif" => bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a"),
                "image/webp" => bytes.starts_with(b"RIFF") && bytes.get(8..12) == Some(b"WEBP"),
                _ => false,
            };
            if !valid {
                return Err("Image content does not match its MIME type".into());
            }
            json!({"type":"image","mimeType":mime,"data":STANDARD.encode(bytes)})
        }
        _ => {
            if capabilities["embeddedContext"] != true || bytes.len() > MAX_TEXT {
                return Err("Server embedded context capability required; text files are limited to 128 KiB".into());
            }
            let text = std::str::from_utf8(bytes)
                .map_err(|_| "Only UTF-8 text and supported images can be attached over ACP")?;
            if text
                .chars()
                .any(|c| c.is_control() && !matches!(c, '\n' | '\r' | '\t'))
            {
                return Err("Binary file requires a remote file upload endpoint".into());
            }
            let escaped = name
                .bytes()
                .map(|b| {
                    if b.is_ascii_alphanumeric() || b"-._~".contains(&b) {
                        char::from(b).to_string()
                    } else {
                        format!("%{b:02X}")
                    }
                })
                .collect::<String>();
            json!({"type":"resource","resource":{"uri":format!("wasm-agent://attachments/{escaped}"),"mimeType":"text/plain","text":text}})
        }
    };
    serde_json::from_value::<acp::ContentBlock>(block.clone()).map_err(|e| e.to_string())?;
    Ok(block)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn text_attachment_is_embedded_and_requires_server_capability() {
        assert!(attachment(&json!({}), "notes.md", "text/plain", b"x").is_err());
        let cap = json!({"image":false,"embeddedContext":true});
        let block = attachment(&cap, "測試 #.md", "", "繁中".as_bytes()).unwrap();
        assert_eq!(block["resource"]["text"], "繁中");
        assert_eq!(
            block["resource"]["uri"],
            "wasm-agent://attachments/%E6%B8%AC%E8%A9%A6%20%23.md"
        );
        assert!(attachment(&cap, "x.pdf", "", b"%PDF\x00").is_err());
        assert!(attachment(&cap, "x.jpg", "image/jpeg", b"abc").is_err());
    }
}
