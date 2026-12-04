//! Bytes -> text lines, for server-sent-event streams.
//!
//! goose's `response_to_streaming_message` wants a stream of *lines* (what `LinesCodec` produces
//! natively). In the browser the body arrives as arbitrary byte chunks, which can split a line —
//! or a multi-byte UTF-8 character (every CJK character is 3 bytes) — anywhere. This splitter
//! buffers bytes and only decodes complete lines, so nothing is ever mangled.

#[derive(Default)]
pub struct LineSplitter {
    buf: Vec<u8>,
}

/// Enforce the ChatGPT-plan terminal event before treating transport EOF as success.
pub struct PlanMonitor {
    lines: LineSplitter,
    completed: bool,
}
impl Default for PlanMonitor {
    fn default() -> Self {
        Self {
            lines: LineSplitter::new(),
            completed: false,
        }
    }
}
impl PlanMonitor {
    fn line(&mut self, line: &str) -> Result<(), &'static str> {
        if let Some(data) = line.strip_prefix("data:") {
            let data = data.trim();
            if data.is_empty() || data == "[DONE]" {
                return Ok(());
            }
            let event: serde_json::Value =
                serde_json::from_str(data).map_err(|_| "ChatGPT SSE 格式錯誤")?;
            match event["type"].as_str() {
                Some("response.completed") => self.completed = true,
                Some("response.failed" | "response.incomplete" | "error") => {
                    return Err("ChatGPT 推論失敗或未完成");
                }
                _ => {}
            }
        }
        Ok(())
    }
    pub fn push(&mut self, bytes: &[u8]) -> Result<(), &'static str> {
        for line in self.lines.push(bytes)? {
            self.line(&line)?;
        }
        Ok(())
    }
    pub fn finish(&mut self) -> Result<(), &'static str> {
        if let Some(line) = self.lines.finish() {
            self.line(&line)?;
        }
        if self.completed {
            Ok(())
        } else {
            Err("ChatGPT 串流中斷，未收到 response.completed")
        }
    }
}

/// Longest line we accept. A provider that never sends a newline must not grow memory forever.
pub const MAX_LINE_BYTES: usize = 4 * 1024 * 1024;

impl LineSplitter {
    pub fn new() -> Self {
        Self::default()
    }

    /// Feed a chunk; get back every line completed by it (without `\n` / `\r\n`).
    pub fn push(&mut self, chunk: &[u8]) -> Result<Vec<String>, &'static str> {
        self.buf.extend_from_slice(chunk);
        let mut lines = Vec::new();
        let mut start = 0;
        while let Some(rel) = self.buf[start..].iter().position(|b| *b == b'\n') {
            let end = start + rel;
            lines.push(decode(&self.buf[start..end]));
            start = end + 1;
        }
        self.buf.drain(..start);
        if self.buf.len() > MAX_LINE_BYTES {
            return Err("stream line too long");
        }
        Ok(lines)
    }

    /// End of stream: a final line without a trailing newline.
    pub fn finish(&mut self) -> Option<String> {
        if self.buf.is_empty() {
            return None;
        }
        let line = decode(&self.buf);
        self.buf.clear();
        Some(line)
    }
}

fn decode(raw: &[u8]) -> String {
    let raw = raw.strip_suffix(b"\r").unwrap_or(raw);
    String::from_utf8_lossy(raw).into_owned()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn plan_monitor_requires_completion_and_rejects_incomplete_streams() {
        let mut monitor = PlanMonitor::default();
        monitor.push(b"data: {\"type\":\"response.comp").unwrap();
        monitor.push(b"leted\"}\n\n").unwrap();
        monitor.finish().unwrap();
        assert!(PlanMonitor::default().finish().is_err());
        assert!(
            PlanMonitor::default()
                .push(b"data: {\"type\":\"response.incomplete\"}\n")
                .is_err()
        );
    }

    #[test]
    fn splits_on_lf_and_crlf_and_keeps_empty_lines() {
        let mut s = LineSplitter::new();
        assert_eq!(
            s.push(b"data: a\r\n\r\ndata: b\n").unwrap(),
            ["data: a", "", "data: b"]
        );
        assert_eq!(s.finish(), None);
    }

    #[test]
    fn a_line_split_across_chunks_is_joined() {
        let mut s = LineSplitter::new();
        assert!(s.push(b"data: hel").unwrap().is_empty());
        assert_eq!(s.push(b"lo\nda").unwrap(), ["data: hello"]);
        assert_eq!(s.finish().as_deref(), Some("da"));
    }

    #[test]
    fn a_multibyte_character_split_across_chunks_survives() {
        let bytes = "data: 你好\n".as_bytes();
        // cut in the middle of "你" (3 bytes)
        let mut s = LineSplitter::new();
        assert!(s.push(&bytes[..7]).unwrap().is_empty());
        assert_eq!(s.push(&bytes[7..]).unwrap(), ["data: 你好"]);
    }

    #[test]
    fn a_never_ending_line_is_rejected() {
        let mut s = LineSplitter::new();
        let chunk = vec![b'x'; 1024 * 1024];
        let mut result = Ok(vec![]);
        for _ in 0..5 {
            result = s.push(&chunk);
        }
        assert!(result.is_err());
    }
}
