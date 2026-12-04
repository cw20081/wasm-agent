//! GPUI is a plain-text editor only. All workspace I/O is delegated to the
//! authenticated parent through a narrow JSON/MessagePort contract.
use gpui::{Context,Entity,Focusable,ScrollHandle,Subscription,Task,Window,actions,div,prelude::*,px,rgb};
use crate::text_input::TextInput;
use serde_json::{Value,json};
use ui_i18n::t;
use wasm_bindgen::JsValue;
actions!(editor,[Save]);
#[wasm_bindgen::prelude::wasm_bindgen]
extern "C" {
 #[wasm_bindgen(js_namespace=globalThis,js_name=wasmAgentEditorRequest,catch)]
 fn request(source:&str)->Result<js_sys::Promise,JsValue>;
 #[wasm_bindgen(js_namespace=globalThis,js_name=wasmAgentEditorDirty)]
 fn report_dirty(dirty:bool);
 #[wasm_bindgen(js_namespace=globalThis,js_name=wasmAgentEditorConfirm)]
 fn confirm_discard()->bool;
}
async fn send(value:Value)->Result<Value,String>{
 let promise=request(&value.to_string()).map_err(describe)?;
 let value=wasm_bindgen_futures::JsFuture::from(promise).await.map_err(describe)?;
 serde_json::from_str(&value.as_string().ok_or("ui.editor.invalid_response")?).map_err(|_|"ui.editor.invalid_response".into())
}
fn describe(value:JsValue)->String{value.as_string().or_else(||js_sys::Reflect::get(&value,&"message".into()).ok().and_then(|v|v.as_string())).unwrap_or("ui.editor.failed".into())}
pub struct Editor {
 input:Entity<TextInput>, directory:String, files:Vec<(String,bool)>, path:String,
 original:String,line_endings:Vec<String>,version:String,context:String,busy:bool,read_only:bool,dirty:bool,
 notice:String,scroll:ScrollHandle,tasks:Vec<Task<()>>,_input:Subscription,
}
impl Editor {
 pub fn new(window:&mut Window,cx:&mut Context<Self>)->Self{
  let input=cx.new(|cx|TextInput::new(cx,"ui.editor.placeholder","",false).editor());
  let observe=cx.observe(&input,|this,_,cx|{
   let dirty=this.input.read(cx).text()!=this.original;
   if dirty!=this.dirty {this.dirty=dirty;report_dirty(dirty);}cx.notify();
  });
  cx.bind_keys([gpui::KeyBinding::new("ctrl-s",Save,Some("Editor")),gpui::KeyBinding::new("cmd-s",Save,Some("Editor"))]);
  let mut editor=Self{input,directory:String::new(),files:vec![],path:String::new(),original:String::new(),line_endings:vec![],version:String::new(),context:String::new(),busy:false,read_only:false,dirty:false,notice:String::new(),scroll:ScrollHandle::new(),tasks:vec![],_input:observe};
  editor.list(String::new(),window,cx);editor
 }
 fn list(&mut self,path:String,window:&mut Window,cx:&mut Context<Self>){
  if self.busy{return;}self.busy=true;self.notice="ui.editor.loading".into();cx.notify();
  self.tasks.push(cx.spawn_in(window,async move|this,cx|{
   let result=send(json!({"action":"list","path":path})).await;
   this.update_in(cx,|this,_,cx|{this.busy=false;match result{
    Ok(value)=>{this.directory=path;this.files=serde_json::from_value(value["entries"].clone()).unwrap_or_default();this.files.sort_by(|a,b|b.1.cmp(&a.1).then_with(||a.0.cmp(&b.0)));this.notice.clear();},
    Err(error)=>this.notice=error,
   }cx.notify();}).ok();
  }));
 }
 fn open(&mut self,path:String,window:&mut Window,cx:&mut Context<Self>){
  if self.busy || (self.dirty&&!confirm_discard()){return;}self.busy=true;self.notice="ui.editor.loading".into();cx.notify();
  self.tasks.push(cx.spawn_in(window,async move|this,cx|{
   let result=send(json!({"action":"read","path":path})).await;
   this.update_in(cx,|this,window,cx|{this.busy=false;match result{
    Ok(value)=>{this.path=path;let (text,endings)=editable_text(value["content"].as_str().unwrap_or_default());this.original=text;this.line_endings=endings;this.version=value["version"].as_str().unwrap_or_default().into();this.context=value["context"].as_str().unwrap_or_default().into();this.read_only=value["readOnly"]==true;this.dirty=false;report_dirty(false);this.input.update(cx,|input,cx|{input.read_only=this.read_only;input.set_text(&this.original,window,cx);});window.focus(&this.input.focus_handle(cx),cx);this.notice.clear();},
    Err(error)=>this.notice=error,
   }cx.notify();}).ok();
  }));
 }
 fn save(&mut self,_:&Save,window:&mut Window,cx:&mut Context<Self>){
  if self.busy||self.path.is_empty()||self.read_only||!self.dirty{return;}
  self.busy=true;self.notice="ui.editor.saving".into();cx.notify();
  let text=self.input.read(cx).text().to_owned();let request=json!({"action":"save","path":self.path,"content":restore_endings(&text,&self.line_endings),"version":self.version,"context":self.context});
  self.tasks.push(cx.spawn_in(window,async move|this,cx|{
   let result=send(request).await;
   this.update_in(cx,|this,_,cx|{this.busy=false;match result{
    Ok(value)=>{this.original=text;this.version=value["version"].as_str().unwrap_or_default().into();this.dirty=this.input.read(cx).text()!=this.original;report_dirty(this.dirty);this.notice="ui.editor.saved".into();},
    Err(error)=>this.notice=error,
   }cx.notify();}).ok();
  }));
 }
}
impl Render for Editor {
 fn render(&mut self,_:&mut Window,cx:&mut Context<Self>)->impl IntoElement{
  let parent=self.directory.rsplit_once('/').map(|(p,_)|p).unwrap_or("").to_owned();
  div().id("workspace-editor").key_context("Editor").size_full().flex().flex_col().min_h_0().bg(rgb(0x161b22)).text_color(rgb(0xdde6ef)).font_family("IBM Plex Sans").text_size(px(14.))
   .on_action(cx.listener(Self::save))
   .child(div().flex().items_center().gap_3().p_2().border_b_1().border_color(rgb(0x39424f))
    .child(div().flex_1().overflow_hidden().child(if self.path.is_empty(){t("ui.editor.title").to_owned()}else{format!("{}{}",self.path,if self.dirty{" *"}else{""})}))
    .child(div().id("editor-save").role(gpui::Role::Button).aria_label(t("ui.editor.save").to_owned()).cursor_pointer().px_3().py_1().rounded_md().bg(rgb(if self.dirty&&!self.read_only{0x36567e}else{0x272e38})).child(t("ui.editor.save").to_owned()).on_click(cx.listener(|this,_,window,cx|this.save(&Save,window,cx))))
   )
   .child(div().flex().flex_1().min_h_0()
    .child(div().flex().flex_col().w(px(190.)).min_w(px(100.)).border_r_1().border_color(rgb(0x39424f))
     .child(div().flex().gap_2().p_2()
      .child(div().id("editor-root").cursor_pointer().child("/").on_click(cx.listener(|this,_,window,cx|this.list(String::new(),window,cx))))
      .child(div().id("editor-parent").cursor_pointer().child("..").on_click(cx.listener(move|this,_,window,cx|this.list(parent.clone(),window,cx))))
      .child(div().id("editor-refresh").cursor_pointer().child(t("ui.editor.refresh").to_owned()).on_click(cx.listener(|this,_,window,cx|this.list(this.directory.clone(),window,cx)))))
     .child(div().id("editor-files").flex_1().overflow_y_scroll().track_scroll(&self.scroll)
      .children(self.files.iter().enumerate().map(|(index,(name,directory))|{
       let path=if self.directory.is_empty(){name.clone()}else{format!("{}/{name}",self.directory)};let is_dir=*directory;
       div().id(("editor-file",index)).role(gpui::Role::Button).aria_label(name.clone()).cursor_pointer().p_2().overflow_hidden().bg(rgb(if path==self.path{0x29384c}else{0x161b22}))
        .child(format!("{}{}",if is_dir{"▸ "}else{""},name))
        .on_click(cx.listener(move|this,_,window,cx|if is_dir{this.list(path.clone(),window,cx)}else{this.open(path.clone(),window,cx)}))
      }))))
    .child(div().flex_1().min_w_0().min_h_0().child(self.input.clone())))
   .child(div().p_2().text_color(rgb(0x9eb0c5)).child(if self.read_only{t("ui.editor.read_only").to_owned()}else if !self.notice.is_empty(){t(&self.notice).to_owned()}else{t("ui.editor.text_only").to_owned()}))
 }
}

// The browser IME mirror normalizes newlines. Keep LF in the editing model,
// restoring the source document's line endings only at the I/O boundary.
fn editable_text(source:&str)->(String,Vec<String>){
 let mut text=String::new();let mut endings=vec![];let mut chars=source.chars().peekable();
 while let Some(ch)=chars.next(){match ch{
  '\r'=>{let ending=if chars.peek()==Some(&'\n'){chars.next();"\r\n"}else{"\r"};endings.push(ending.into());text.push('\n');},
  '\n'=>{endings.push("\n".into());text.push('\n');},
  other=>text.push(other),
 }}(text,endings)
}
fn restore_endings(text:&str,endings:&[String])->String{
 let default=endings.first().map(String::as_str).unwrap_or("\n");let mut output=String::new();
 for (index,line) in text.split_inclusive('\n').enumerate(){
  if let Some(line)=line.strip_suffix('\n'){output.push_str(line);output.push_str(endings.get(index).map(String::as_str).unwrap_or(default));}else{output.push_str(line);}
 }output
}
