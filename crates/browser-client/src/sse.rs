//! ACP SSE framing in Rust, including UTF-8 split across network chunks.
use serde_json::Value;
#[derive(Default)]
pub struct Parser {
    line: Vec<u8>,
    data: Vec<String>,
    previous_cr: bool,
    pub frames: usize,
    size: usize,
}
impl Parser {
    pub fn pending(&self) -> usize {
        self.line.len() + self.size
    }
    fn complete(&mut self, partial: bool) -> Option<Value> {
        let tail = if partial {
            std::str::from_utf8(&self.line)
                .ok()?
                .strip_prefix("data:")
                .map(|v| v.strip_prefix(' ').unwrap_or(v))
        } else {
            None
        };
        if self.data.is_empty() && tail.is_none() {
            return None;
        }
        let mut text = self.data.join("\n");
        if let Some(tail) = tail {
            if !self.data.is_empty() {
                text.push('\n');
            }
            text.push_str(tail);
        }
        let v: Value = serde_json::from_str(&text).ok()?;
        fn valid(v: &Value) -> bool {
            v.is_object() && v["jsonrpc"] == "2.0"
        }
        if !(valid(&v)
            || v.as_array()
                .is_some_and(|a| !a.is_empty() && a.iter().all(valid)))
        {
            return None;
        }
        self.data.clear();
        self.size = 0;
        if tail.is_some() {
            self.line.clear();
        }
        self.frames += 1;
        Some(v)
    }
    pub fn push(&mut self, bytes: &[u8]) -> Result<Vec<Value>, String> {
        let mut out = Vec::new();
        for &b in bytes {
            if b == b'\n' && self.previous_cr {
                self.previous_cr = false;
                continue;
            }
            self.previous_cr = b == b'\r';
            if b == b'\r' || b == b'\n' {
                let line = std::mem::take(&mut self.line);
                if line.is_empty() {
                    if !self.data.is_empty() {
                        out.push(self.complete(false).ok_or("Invalid ACP SSE JSON")?);
                    }
                } else {
                    let text = std::str::from_utf8(&line).map_err(|_| "Invalid ACP UTF-8")?;
                    if let Some(v) = text.strip_prefix("data:") {
                        self.data.push(v.strip_prefix(' ').unwrap_or(v).into());
                        self.size += line.len();
                        if let Some(v) = self.complete(false) {
                            out.push(v);
                        }
                    }
                }
            } else {
                self.line.push(b);
            }
            if self.pending() > 32 * 1024 * 1024 {
                return Err("ACP frame exceeds 32 MiB".into());
            }
        }
        if let Some(v) = self.complete(true) {
            out.push(v);
        }
        Ok(out)
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn split_utf8_and_delimiters() {
        let frame = serde_json::json!({"jsonrpc":"2.0","id":"ui-2","result":{"text":"知識 ✓ ∑ ─ 😀".repeat(3000)}});
        for end in ["\n\n", "\r\n\r\n", "\n", ""] {
            for chunk in [137, 15980] {
                let mut p = Parser::default();
                let mut out = vec![];
                let text = format!("data: {frame}{end}");
                for part in text.as_bytes().chunks(chunk) {
                    out.extend(p.push(part).unwrap());
                }
                assert_eq!(out, vec![frame.clone()]);
                assert_eq!(p.pending(), 0);
                assert_eq!(p.frames, 1);
            }
        }
    }
    #[test]
    fn delayed_and_multiline() {
        let mut p = Parser::default();
        assert!(p.push(b"data: {\"jsonrpc\":\"2.0\",\n").unwrap().is_empty());
        assert_eq!(
            p.push(b"data: \"id\":\"x\",\"result\":{}}").unwrap().len(),
            1
        );
        assert!(p.push(b"\n\n").unwrap().is_empty());
    }
}
