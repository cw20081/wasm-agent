// The GPUI frame receives file data only. Workspace I/O and capability checks
// stay with the authenticated client; no broker/key is transferred to GPUI.
const EDITOR_LIMIT: usize = 2 * 1024 * 1024;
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
