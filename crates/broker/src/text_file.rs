//! Conservative text detection and lossless encoding for the canvas editor.
use crate::BrokerError;
pub struct TextFile {
    pub content: String,
    pub encoding: &'static str,
}
pub fn valid_text(text: &str) -> bool {
    !text
        .chars()
        .any(|c| c.is_control() && !matches!(c, '\t' | '\r' | '\n'))
}
pub fn decode(bytes: &[u8]) -> Result<TextFile, BrokerError> {
    let (content, encoding) =
        if bytes.starts_with(&[0xff, 0xfe]) || bytes.starts_with(&[0xfe, 0xff]) {
            if bytes.len() % 2 != 0 {
                return Err(BrokerError::Agent("ui.editor.not_text".into()));
            }
            let little = bytes[0] == 0xff;
            let units = bytes[2..]
                .chunks_exact(2)
                .map(|p| {
                    if little {
                        u16::from_le_bytes([p[0], p[1]])
                    } else {
                        u16::from_be_bytes([p[0], p[1]])
                    }
                })
                .collect::<Vec<_>>();
            (
                String::from_utf16(&units)
                    .map_err(|_| BrokerError::Agent("ui.editor.not_text".into()))?,
                if little { "utf16le" } else { "utf16be" },
            )
        } else {
            let bom = bytes.starts_with(&[0xef, 0xbb, 0xbf]);
            let source = if bom { &bytes[3..] } else { bytes };
            (
                std::str::from_utf8(source)
                    .map_err(|_| BrokerError::Agent("ui.editor.not_text".into()))?
                    .to_owned(),
                if bom { "utf8bom" } else { "utf8" },
            )
        };
    if !valid_text(&content) {
        return Err(BrokerError::Agent("ui.editor.not_text".into()));
    }
    Ok(TextFile { content, encoding })
}
pub fn encode(text: &str, encoding: &str) -> Result<Vec<u8>, BrokerError> {
    if !valid_text(text) {
        return Err(BrokerError::Agent("ui.editor.not_text".into()));
    }
    Ok(match encoding {
        "utf8" => text.as_bytes().to_vec(),
        "utf8bom" => [&[0xef, 0xbb, 0xbf][..], text.as_bytes()].concat(),
        "utf16le" | "utf16be" => {
            let little = encoding == "utf16le";
            let mut out = if little {
                vec![0xff, 0xfe]
            } else {
                vec![0xfe, 0xff]
            };
            for c in text.encode_utf16() {
                out.extend_from_slice(&if little {
                    c.to_le_bytes()
                } else {
                    c.to_be_bytes()
                });
            }
            out
        }
        _ => return Err(BrokerError::Agent("ui.editor.not_text".into())),
    })
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn unicode_bom_and_line_endings_roundtrip() {
        let content = "// 知識\r\nconst x = '😀';\r\n\treturn x;\n";
        for encoding in ["utf8", "utf8bom", "utf16le", "utf16be"] {
            let bytes = encode(content, encoding).unwrap();
            let file = decode(&bytes).unwrap();
            assert_eq!(file.content, content);
            assert_eq!(file.encoding, encoding);
            assert_eq!(encode(&file.content, file.encoding).unwrap(), bytes);
        }
    }
    #[test]
    fn refuses_binary_and_invalid_unicode() {
        for bytes in [
            &b"PNG\0binary"[..],
            &[0xff, 0xfe, 0x00],
            &[0xff, 0xfe, 0x00, 0xd8],
            &[0xff, 0x00],
        ] {
            assert!(decode(bytes).is_err());
        }
    }
    #[test]
    fn empty_and_arbitrary_extensions_are_text() {
        assert_eq!(decode(b"").unwrap().content, "");
        assert!(decode(b"print('ok')\n").is_ok());
    }
}
