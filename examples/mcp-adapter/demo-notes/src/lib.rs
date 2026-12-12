//! A minimal MCP server in wasm, written only to prove the generic
//! adapter (examples/mcp-adapter) against a second module whose tools
//! share nothing with PhotoCraft's: different names, camelCase-free
//! arguments, optional arrays/objects, a oneOf argument, a >300-char
//! description, and *_bytes file tools. It exports exactly the surface
//! the generic adapter asks of any app: mcp_call / mcp_catalog / mcp_reset.

use std::cell::RefCell;

use serde_json::{json, Value};
use wasm_bindgen::prelude::*;

#[derive(Clone)]
struct Note {
    id: u64,
    title: String,
    body: String,
    tags: Vec<String>,
    pinned: bool,
}

thread_local! {
    static NOTES: RefCell<Vec<Note>> = const { RefCell::new(Vec::new()) };
    static NEXT_ID: RefCell<u64> = const { RefCell::new(1) };
}

fn note_json(n: &Note) -> Value {
    json!({"id": n.id, "title": n.title, "body": n.body, "tags": n.tags, "pinned": n.pinned})
}

pub fn tool_definitions() -> Value {
    json!([
        {"name": "note_create",
         "description": "Create a note with a title and optional body, tags and pin. Returns the created note including its assigned numeric id, which later note_get / note_update / note_delete calls use. Titles need not be unique; searching matches title, body and tags case-insensitively, and pinned notes sort first in note_list regardless of the requested ordering.",
         "inputSchema": {"type": "object", "additionalProperties": false,
           "properties": {
             "title": {"type": "string"},
             "body": {"type": "string"},
             "tags": {"type": "array", "items": {"type": "string"}},
             "pinned": {"type": "boolean"}},
           "required": ["title"]}},
        {"name": "note_list",
         "description": "List notes, optionally filtered by a search query.",
         "inputSchema": {"type": "object", "additionalProperties": false,
           "properties": {
             "query": {"type": "string"},
             "limit": {"type": "integer"},
             "sort": {"oneOf": [{"type": "string", "enum": ["newest", "oldest", "title"]},
                                {"type": "integer"}],
                      "description": "Sort order name, or 0/1/2"}},
           "required": []}},
        {"name": "note_get", "description": "Read one note by id.",
         "inputSchema": {"type": "object", "additionalProperties": false,
           "properties": {"id": {"type": "integer"}}, "required": ["id"]}},
        {"name": "note_update", "description": "Update a note's title, body or pin by id.",
         "inputSchema": {"type": "object", "additionalProperties": false,
           "properties": {
             "id": {"type": "integer"},
             "title": {"type": "string"},
             "body": {"type": "string"},
             "pinned": {"type": "boolean"}},
           "required": ["id"]}},
        {"name": "note_delete", "description": "Delete a note by id.",
         "inputSchema": {"type": "object", "additionalProperties": false,
           "properties": {"id": {"type": "integer"}}, "required": ["id"]}},
        {"name": "note_import_bytes",
         "description": "Import a note from UTF-8 text bytes (base64); first line is the title.",
         "inputSchema": {"type": "object", "additionalProperties": false,
           "properties": {"name": {"type": "string"}, "dataBase64": {"type": "string"}},
           "required": ["name", "dataBase64"]}},
        {"name": "note_export_bytes",
         "description": "Export all notes as one UTF-8 text file (base64).",
         "inputSchema": {"type": "object", "additionalProperties": false,
           "properties": {"name": {"type": "string"}}, "required": ["name"]}},
        {"name": "stats", "description": "Note counts.",
         "inputSchema": {"type": "object", "additionalProperties": false,
           "properties": {}, "required": []}}
    ])
}

fn b64_encode(bytes: &[u8]) -> String {
    const T: &[u8] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::new();
    for chunk in bytes.chunks(3) {
        let b = [chunk[0], *chunk.get(1).unwrap_or(&0), *chunk.get(2).unwrap_or(&0)];
        let n = ((b[0] as u32) << 16) | ((b[1] as u32) << 8) | b[2] as u32;
        out.push(T[(n >> 18) as usize & 63] as char);
        out.push(T[(n >> 12) as usize & 63] as char);
        out.push(if chunk.len() > 1 { T[(n >> 6) as usize & 63] as char } else { '=' });
        out.push(if chunk.len() > 2 { T[n as usize & 63] as char } else { '=' });
    }
    out
}

fn b64_decode(text: &str) -> Result<Vec<u8>, String> {
    let mut vals = Vec::new();
    for c in text.bytes() {
        let v = match c {
            b'A'..=b'Z' => c - b'A',
            b'a'..=b'z' => c - b'a' + 26,
            b'0'..=b'9' => c - b'0' + 52,
            b'+' => 62,
            b'/' => 63,
            b'=' => break,
            b'\n' | b'\r' | b' ' => continue,
            _ => return Err("invalid base64".into()),
        };
        vals.push(v);
    }
    let mut out = Vec::new();
    for chunk in vals.chunks(4) {
        let mut n: u32 = 0;
        for i in 0..4 {
            n = (n << 6) | *chunk.get(i).unwrap_or(&0) as u32;
        }
        out.push((n >> 16) as u8);
        if chunk.len() > 2 {
            out.push((n >> 8) as u8);
        }
        if chunk.len() > 3 {
            out.push(n as u8);
        }
    }
    Ok(out)
}

fn call_tool(name: &str, a: &Value) -> Result<Value, String> {
    let s = |k: &str| a.get(k).and_then(Value::as_str).map(str::to_string);
    NOTES.with(|notes| {
        let mut notes = notes.borrow_mut();
        match name {
            "note_create" => {
                let id = NEXT_ID.with(|n| {
                    let mut n = n.borrow_mut();
                    let id = *n;
                    *n += 1;
                    id
                });
                let note = Note {
                    id,
                    title: s("title").ok_or("missing title")?,
                    body: s("body").unwrap_or_default(),
                    tags: a
                        .get("tags")
                        .and_then(Value::as_array)
                        .map(|t| t.iter().filter_map(|v| v.as_str().map(str::to_string)).collect())
                        .unwrap_or_default(),
                    pinned: a.get("pinned").and_then(Value::as_bool).unwrap_or(false),
                };
                notes.push(note.clone());
                Ok(note_json(&note))
            }
            "note_list" => {
                let query = s("query").unwrap_or_default().to_lowercase();
                let limit = a.get("limit").and_then(Value::as_u64).unwrap_or(100) as usize;
                let sort = match a.get("sort") {
                    Some(Value::String(v)) => v.clone(),
                    Some(Value::Number(v)) => ["newest", "oldest", "title"]
                        .get(v.as_u64().unwrap_or(0) as usize)
                        .unwrap_or(&"newest")
                        .to_string(),
                    _ => "newest".into(),
                };
                let mut found: Vec<&Note> = notes
                    .iter()
                    .filter(|n| {
                        query.is_empty()
                            || n.title.to_lowercase().contains(&query)
                            || n.body.to_lowercase().contains(&query)
                            || n.tags.iter().any(|t| t.to_lowercase().contains(&query))
                    })
                    .collect();
                match sort.as_str() {
                    "oldest" => found.sort_by_key(|n| n.id),
                    "title" => found.sort_by(|x, y| x.title.cmp(&y.title)),
                    _ => found.sort_by_key(|n| std::cmp::Reverse(n.id)),
                }
                found.sort_by_key(|n| !n.pinned);
                Ok(json!({"notes": found.iter().take(limit).map(|n| note_json(n)).collect::<Vec<_>>(),
                          "sort": sort}))
            }
            "note_get" => {
                let id = a.get("id").and_then(Value::as_u64).ok_or("missing id")?;
                notes.iter().find(|n| n.id == id).map(note_json).ok_or_else(|| format!("no note {id}"))
            }
            "note_update" => {
                let id = a.get("id").and_then(Value::as_u64).ok_or("missing id")?;
                let note = notes.iter_mut().find(|n| n.id == id).ok_or_else(|| format!("no note {id}"))?;
                if let Some(v) = s("title") {
                    note.title = v;
                }
                if let Some(v) = s("body") {
                    note.body = v;
                }
                if let Some(v) = a.get("pinned").and_then(Value::as_bool) {
                    note.pinned = v;
                }
                Ok(note_json(note))
            }
            "note_delete" => {
                let id = a.get("id").and_then(Value::as_u64).ok_or("missing id")?;
                let before = notes.len();
                notes.retain(|n| n.id != id);
                if notes.len() == before {
                    return Err(format!("no note {id}"));
                }
                Ok(json!({"deleted": id}))
            }
            "note_import_bytes" => {
                let bytes = b64_decode(&s("dataBase64").ok_or("missing dataBase64")?)?;
                let text = String::from_utf8(bytes).map_err(|e| e.to_string())?;
                let mut lines = text.lines();
                let title = lines.next().unwrap_or("Imported").to_string();
                let body = lines.collect::<Vec<_>>().join("\n");
                drop(notes);
                call_tool("note_create", &json!({"title": title, "body": body}))
            }
            "note_export_bytes" => {
                let text = notes
                    .iter()
                    .map(|n| format!("# {}\n{}\n", n.title, n.body))
                    .collect::<Vec<_>>()
                    .join("\n");
                Ok(json!({"dataBase64": b64_encode(text.as_bytes()),
                          "byteLength": text.len(), "warnings": []}))
            }
            "stats" => Ok(json!({"count": notes.len(),
                                 "pinned": notes.iter().filter(|n| n.pinned).count()})),
            other => Err(format!("unknown tool {other}")),
        }
    })
}

fn handle(msg: &Value) -> Option<Value> {
    let id = msg.get("id")?.clone();
    let method = msg.get("method").and_then(Value::as_str).unwrap_or("");
    let params = msg.get("params").cloned().unwrap_or(Value::Null);
    let result = match method {
        "initialize" => Ok(json!({
            "protocolVersion": "2025-06-18",
            "capabilities": {"tools": {}},
            "serverInfo": {"name": "notes-mcp", "version": env!("CARGO_PKG_VERSION")}})),
        "tools/list" => Ok(json!({"tools": tool_definitions()})),
        "tools/call" => {
            let name = params.get("name").and_then(Value::as_str).unwrap_or("");
            let args = params.get("arguments").cloned().unwrap_or(json!({}));
            Ok(match call_tool(name, &args) {
                Ok(v) => json!({"content": [{"type": "text", "text": v.to_string()}],
                                "structuredContent": v, "isError": false}),
                Err(e) => json!({"content": [{"type": "text", "text": e}], "isError": true}),
            })
        }
        other => Err(format!("method not found: {other}")),
    };
    Some(match result {
        Ok(r) => json!({"jsonrpc": "2.0", "id": id, "result": r}),
        Err(e) => json!({"jsonrpc": "2.0", "id": id,
                         "error": {"code": -32601, "message": e}}),
    })
}

#[wasm_bindgen]
pub fn mcp_call(message: &str) -> String {
    let msg: Value = serde_json::from_str(message).unwrap_or(Value::Null);
    handle(&msg).map(|r| r.to_string()).unwrap_or_default()
}

#[wasm_bindgen]
pub fn mcp_catalog() -> String {
    json!({"serverInfo": {"name": "notes-mcp", "version": env!("CARGO_PKG_VERSION")},
           "tools": tool_definitions()})
    .to_string()
}

#[wasm_bindgen]
pub fn mcp_reset() {
    NOTES.with(|n| n.borrow_mut().clear());
    NEXT_ID.with(|n| *n.borrow_mut() = 1);
}
