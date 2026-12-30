// The GPUI frame receives file data only. Workspace I/O and capability checks
// stay with the authenticated client; no broker/key is transferred to GPUI.
const EDITOR_LIMIT: usize = 2 * 1024 * 1024;
const DOWNLOAD_LIMIT: usize = 16 * 1024 * 1024;
fn editor_error(id: &str) -> JsValue { JsValue::from_str(id) }
fn editor_version(text: &broker::text_file::TextFile) -> String {
    use sha2::{Digest,Sha256};
    format!("{:x}",Sha256::digest(broker::text_file::encode(&text.content,text.encoding).unwrap_or_default()))
}
impl Host {
    async fn editor_text(&self,path:&str) -> Result<broker::text_file::TextFile,JsValue> {
        let handle=self.workspace.borrow().clone();
        let text = match handle {
            WorkspaceHandle::Sandbox => broker::opfs::text_file(&format!("wasm-agent/workspace/{path}"),EDITOR_LIMIT).await,
            WorkspaceHandle::Folder(handle) => broker::dirfs::text_file(handle.as_js(),path,EDITOR_LIMIT).await,
        }.map_err(js_error)?;
        text.ok_or_else(||editor_error("ui.editor.not_found"))
    }
    async fn editor_bytes(&self,path:&str) -> Result<Vec<u8>,JsValue> {
        let handle=self.workspace.borrow().clone();
        let bytes = match handle {
            WorkspaceHandle::Sandbox => broker::opfs::get_bytes(&format!("wasm-agent/workspace/{path}"),DOWNLOAD_LIMIT).await,
            WorkspaceHandle::Folder(handle) => broker::dirfs::get_bytes(handle.as_js(),path,DOWNLOAD_LIMIT).await,
        }.map_err(js_error)?;
        bytes.ok_or_else(||editor_error("ui.editor.not_found"))
    }
}
#[wasm_bindgen]
impl AcpClient {
    #[wasm_bindgen(js_name=editorRequest)]
    pub async fn editor_request(&self,source:String) -> Result<String,JsValue> {
        let p:Value=serde_json::from_str(&source).map_err(js_error)?;
        if self.inner.closed.get() { return Err(editor_error("ui.editor.locked")); }
        if self.inner.is_remote() { return Err(editor_error("ui.editor.remote_unavailable")); }
        let runtime=self.inner.local.clone();
        let host=runtime.host.clone();
        let generation=host.generation.get();
        let active=self.inner.active_id();
        let context=format!("{active}:{generation}");
        let check=|| -> Result<(),JsValue> {
            if self.inner.closed.get() || self.inner.active_id()!=active || host.generation.get()!=generation {
                Err(editor_error("ui.editor.workspace_changed"))
            } else { Ok(()) }
        };
        let path=p["path"].as_str().unwrap_or_default();
        if path.len()>500 || path.chars().any(char::is_control) || path.split('/').any(|s|s==".") {
            return Err(editor_error("ui.editor.invalid_path"));
        }
        let checked=agent_wire::workspace_path(&format!("/workspace/{path}")).map_err(|_|editor_error("ui.editor.invalid_path"))?;
        if checked!=path { return Err(editor_error("ui.editor.invalid_path")); }
        let result=match p["action"].as_str() {
            Some("list")=>{
                let entries=host.list(path).await.map_err(js_error)?;
                check()?;
                json!({"context":context,"entries":entries,"readOnly":runtime.snapshot().read_only})
            }
            Some("read")=>{
                let text=host.editor_text(path).await?;
                check()?;
                json!({"context":context,"path":path,"version":editor_version(&text),"content":text.content,"encoding":text.encoding,"readOnly":runtime.snapshot().read_only})
            }
            Some("download")=>{
                // Binary-safe download (generated xlsx/pptx/docx/pdf, uploads):
                // the editor cannot display these, but the user must still be
                // able to get the file out of the workspace.
                use base64::{Engine as _,engine::general_purpose::STANDARD};
                let bytes=host.editor_bytes(path).await?;
                check()?;
                let mime=match path.rsplit('.').next().unwrap_or_default().to_lowercase().as_str() {
                    "xlsx"=>"application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
                    "pptx"=>"application/vnd.openxmlformats-officedocument.presentationml.presentation",
                    "docx"=>"application/vnd.openxmlformats-officedocument.wordprocessingml.document",
                    "pdf"=>"application/pdf",
                    "html"|"htm"=>"text/html;charset=utf-8",
                    "csv"=>"text/csv;charset=utf-8",
                    "json"=>"application/json",
                    "md"|"txt"=>"text/plain;charset=utf-8",
                    "png"=>"image/png","jpg"|"jpeg"=>"image/jpeg","gif"=>"image/gif",
                    "svg"=>"image/svg+xml","zip"=>"application/zip",
                    _=>"application/octet-stream",
                };
                json!({"context":context,"path":path,"mime":mime,"base64":STANDARD.encode(&bytes)})
            }
            // User-initiated edit of a pinned app. Seed only a fresh local
            // folder, so the Agent can use ordinary read_file/str_replace on
            // the copy without receiving every asset in its initial prompt.
            Some("forkApp") => {
                let invalid = || editor_error("ui.editor.invalid_path");
                let slug = path.strip_prefix("app/").ok_or_else(invalid)?;
                if slug.len() != 32 || !slug.bytes().all(|c| c.is_ascii_hexdigit()) {
                    return Err(invalid());
                }
                let files = p["files"].as_object().ok_or_else(invalid)?;
                if !files.contains_key("APP.md") || files.len() > 65 {
                    return Err(invalid());
                }
                let mut entries = Vec::new();
                let mut total = 0;
                for (name, source) in files {
                    let text = source.as_str().ok_or_else(invalid)?;
                    total += text.len();
                    let dest = format!("{path}/{name}");
                    if total > 4 * 1024 * 1024 || text.len() > EDITOR_LIMIT {
                        return Err(editor_error("ui.editor.too_large"));
                    }
                    let ext = name.rsplit('.').next().unwrap_or_default();
                    if dest.len() > 500
                        || !matches!(ext, "html" | "css" | "js" | "md" | "json" | "yaml" | "yml")
                        || name.split('/').any(|s| s.is_empty() || s.starts_with('.'))
                        || !name.bytes().all(|c| c.is_ascii_alphanumeric() || b"-_./".contains(&c))
                    {
                        return Err(invalid());
                    }
                    entries.push((dest, text));
                }
                if host.list("").await.map_err(js_error)?.iter().any(|(name, _)| name == "app")
                    && host.list("app").await.map_err(js_error)?.iter().any(|(name, _)| name.eq_ignore_ascii_case(slug))
                {
                    return Err(editor_error("ui.editor.conflict"));
                }
                // Only complete copies appear in My Apps.
                entries.sort_by_key(|(dest, _)| dest == &format!("{path}/APP.md"));
                for (dest, text) in entries {
                    check()?;
                    runtime.write_upload(&dest, text.as_bytes()).await.map_err(js_error)?;
                }
                check()?;
                json!({"context":context,"path":path})
            }
            Some("save")=>{
                if p["context"].as_str()!=Some(context.as_str()) { return Err(editor_error("ui.editor.workspace_changed")); }
                if runtime.snapshot().read_only { return Err(editor_error("ui.editor.read_only")); }
                let text=p["content"].as_str().ok_or_else(||editor_error("ui.editor.not_text"))?;
                if text.len()>EDITOR_LIMIT { return Err(editor_error("ui.editor.too_large")); }
                if text.chars().any(|c|c.is_control()&&!matches!(c,'\t'|'\r'|'\n')) { return Err(editor_error("ui.editor.not_text")); }
                let current=host.editor_text(path).await?;
                check()?;
                if p["version"].as_str()!=Some(editor_version(&current).as_str()) { return Err(editor_error("ui.editor.conflict")); }
                if runtime.snapshot().read_only { return Err(editor_error("ui.editor.read_only")); }
                let bytes=broker::text_file::encode(text,current.encoding).map_err(js_error)?;
                if bytes.len()>EDITOR_LIMIT {return Err(editor_error("ui.editor.too_large"));}
                host.write_bytes(path,&bytes).await.map_err(js_error)?;
                check()?;
                json!({"context":context,"path":path,"version":editor_version(&broker::text_file::TextFile{content:text.to_owned(),encoding:current.encoding})})
            }
            _=>return Err(editor_error("ui.editor.invalid_request")),
        };
        Ok(result.to_string())
    }
}
