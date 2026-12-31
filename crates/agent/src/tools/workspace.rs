//! Workspace operations borrow only the approved filesystem and call arguments.
use super::{
    Fs, JsonObject, MAX_DIR_DEPTH, MAX_GREP_FILE_BYTES, MAX_GREP_MATCHES, MAX_OUTPUT_BYTES,
    MAX_READ_LINES, Value, clean_path, json, truncate,
};

pub(super) struct WorkspaceCall<'a> {
    pub(super) fs: &'a dyn Fs,
    pub(super) args: &'a JsonObject,
}

impl WorkspaceCall<'_> {
    fn string(&self, key: &str) -> Option<&str> {
        self.args.get(key).and_then(Value::as_str)
    }

    fn need(&self, key: &str) -> Result<&str, String> {
        self.string(key)
            .ok_or_else(|| format!("missing string argument `{key}`"))
    }

    fn file_path(&self) -> Result<String, String> {
        let path = clean_path(self.need("path")?)?;
        if path.is_empty() {
            return Err("`path` must name a file".into());
        }
        Ok(path)
    }

    pub(super) async fn read_file(&self) -> Result<String, String> {
        let path = self.file_path()?;
        let text = self
            .fs
            .read(&path)
            .await?
            .ok_or_else(|| format!("{path}: no such file"))?;
        let offset = self
            .args
            .get("offset")
            .and_then(Value::as_u64)
            .unwrap_or(1)
            .max(1) as usize;
        let limit = self
            .args
            .get("limit")
            .and_then(Value::as_u64)
            .map_or(MAX_READ_LINES, |l| (l as usize).min(MAX_READ_LINES));
        let total = text.lines().count();
        let mut out: String = text
            .lines()
            .enumerate()
            .skip(offset - 1)
            .take(limit)
            .map(|(i, l)| format!("{:>6}\t{l}\n", i + 1))
            .collect();
        let cut = truncate(&mut out, MAX_OUTPUT_BYTES);
        if offset - 1 + limit < total || cut {
            out.push_str(&format!(
                "\n[{total} lines total; use offset/limit to read more]"
            ));
        }
        Ok(out)
    }

    pub(super) async fn write_file(&self) -> Result<String, String> {
        let path = self.file_path()?;
        let content = self.need("content")?;
        self.fs.write(&path, content).await?;
        Ok(format!("wrote {} bytes to {path}", content.len()))
    }

    pub(super) async fn export_document(&self) -> Result<String, String> {
        let path = self.file_path()?;
        let format = self.need("format")?;
        if !path.to_lowercase().ends_with(&format!(".{format}")) {
            return Err(format!("path must end with .{format}"));
        }
        let generated = crate::document::generate(format, &Value::Object(self.args.clone()))?;
        self.fs.write_bytes(&path, &generated.bytes).await?;
        Ok(match generated.warning {
            Some(warning) => format!(
                "wrote {} bytes to {path} (warning: {warning})",
                generated.bytes.len()
            ),
            None => format!("wrote {} bytes to {path}", generated.bytes.len()),
        })
    }

    pub(super) async fn str_replace(&self) -> Result<String, String> {
        let path = self.file_path()?;
        let (old, new) = (self.need("old")?, self.need("new")?);
        if old.is_empty() {
            return Err("`old` must not be empty".into());
        }
        let text = self
            .fs
            .read(&path)
            .await?
            .ok_or_else(|| format!("{path}: no such file"))?;
        match text.matches(old).count() {
            0 => Err(format!("`old` was not found in {path}")),
            1 => {
                self.fs.write(&path, &text.replacen(old, new, 1)).await?;
                Ok(format!("edited {path}"))
            }
            n => Err(format!(
                "`old` occurs {n} times in {path}; add surrounding context so it is unique"
            )),
        }
    }

    pub(super) async fn list_dir(&self) -> Result<String, String> {
        let dir = clean_path(self.string("path").unwrap_or(""))?;
        let mut entries = self.fs.list(&dir).await?;
        entries.sort_by(|a, b| (!a.is_dir, &a.name).cmp(&(!b.is_dir, &b.name)));
        if entries.is_empty() {
            return Ok("(empty or missing directory)".into());
        }
        Ok(entries
            .iter()
            .map(|e| {
                if e.is_dir {
                    format!("{}/\n", e.name)
                } else {
                    format!("{}\n", e.name)
                }
            })
            .collect())
    }

    pub(super) async fn delete_file(&self) -> Result<String, String> {
        let path = self.file_path()?;
        self.fs.delete(&path).await?;
        Ok(format!("deleted {path}"))
    }

    pub(super) async fn grep(&self) -> Result<String, String> {
        let pattern = self.need("pattern")?;
        if pattern.is_empty() {
            return Err("`pattern` must not be empty".into());
        }
        let root = clean_path(self.string("path").unwrap_or(""))?;
        let mut out = String::new();
        let mut matches = 0;
        let mut stack = vec![(root, 0usize)];
        'walk: while let Some((dir, depth)) = stack.pop() {
            for e in self.fs.list(&dir).await? {
                let full = if dir.is_empty() {
                    e.name.clone()
                } else {
                    format!("{dir}/{}", e.name)
                };
                if e.is_dir {
                    if depth < MAX_DIR_DEPTH {
                        stack.push((full, depth + 1));
                    }
                    continue;
                }
                let Some(text) = self.fs.read_for_search(&full, MAX_GREP_FILE_BYTES).await? else {
                    continue;
                };
                for (i, line) in text
                    .lines()
                    .enumerate()
                    .filter(|(_, l)| l.contains(pattern))
                {
                    out.push_str(&format!("{full}:{}: {}\n", i + 1, line.trim_end()));
                    matches += 1;
                    if matches >= MAX_GREP_MATCHES {
                        out.push_str("… (match limit reached)\n");
                        break 'walk;
                    }
                }
            }
        }
        truncate(&mut out, MAX_OUTPUT_BYTES);
        Ok(if out.is_empty() {
            "no matches".into()
        } else {
            out
        })
    }

    pub(super) async fn file_info(&self) -> Result<String, String> {
        let path = self.file_path()?;
        let (parent, name) = path.rsplit_once('/').unwrap_or(("", path.as_str()));
        let entry = self
            .fs
            .list(parent)
            .await?
            .into_iter()
            .find(|e| e.name == name)
            .ok_or("no such file or directory")?;
        if entry.is_dir {
            Ok(json!({"path":path,"type":"directory","read_only":self.fs.read_only()}).to_string())
        } else {
            let bytes = self.fs.read_bytes(&path).await?.ok_or("no such file")?;
            let lines = std::str::from_utf8(&bytes).ok().map(|t| t.lines().count());
            Ok(json!({"path":path,"type":"file","bytes":bytes.len(),"lines":lines,"read_only":self.fs.read_only()}).to_string())
        }
    }

    pub(super) async fn glob(&self) -> Result<String, String> {
        let pattern = self.need("pattern")?;
        if pattern.len() > 1024
            || pattern.split('/').any(|p| p == "..")
            || pattern.starts_with('/')
            || pattern.contains('\\')
        {
            return Err("invalid relative glob".into());
        }
        let matcher = globset::GlobBuilder::new(pattern)
            .literal_separator(true)
            .build()
            .map_err(|e| e.to_string())?
            .compile_matcher();
        let root = clean_path(self.string("path").unwrap_or(""))?;
        let mut stack = vec![(root, 0)];
        let mut out = vec![];
        let mut visited = 0;
        'walk: while let Some((dir, depth)) = stack.pop() {
            for e in self.fs.list(&dir).await? {
                visited += 1;
                if visited > 10_000 {
                    out.push("[entry limit reached]".into());
                    break 'walk;
                }
                if e.name == ".git" {
                    continue;
                }
                let full = if dir.is_empty() {
                    e.name
                } else {
                    format!("{dir}/{}", e.name)
                };
                if e.is_dir {
                    if depth < MAX_DIR_DEPTH {
                        stack.push((full, depth + 1));
                    }
                } else if matcher.is_match(&full) {
                    out.push(full);
                    if out.len() >= 1000 {
                        out.push("[match limit reached]".into());
                        break 'walk;
                    }
                }
            }
        }
        out.sort();
        Ok(out.join("\n"))
    }
}

#[cfg(test)]
mod scoped_enumeration_tests {
    use super::*;
    use crate::{MemFs, ScopedFs};
    use std::sync::Arc;

    #[tokio::test]
    async fn recursive_search_reaches_only_authorized_scope() {
        let inner = Arc::new(MemFs::default());
        for name in ["data/allowed/one.txt", "data/other/two.txt", "three.txt"] {
            inner.write(name, "synthetic fixture").await.unwrap();
        }
        let fs = ScopedFs::new(inner, vec!["data/allowed".into()], vec![], "test".into(), vec![]);
        let glob_args = json!({"pattern":"**/*.txt","path":"/workspace"});
        let glob = WorkspaceCall { fs: &fs, args: glob_args.as_object().unwrap() };
        assert_eq!(glob.glob().await.unwrap(), "data/allowed/one.txt");
        let grep_args = json!({"pattern":"fixture","path":"data"});
        let grep = WorkspaceCall { fs: &fs, args: grep_args.as_object().unwrap() };
        let result = grep.grep().await.unwrap();
        assert!(result.contains("data/allowed/one.txt"));
        assert!(!result.contains("two.txt") && !result.contains("three.txt"));
    }
}
