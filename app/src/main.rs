#![cfg_attr(target_family = "wasm", no_main)]
mod editor;
mod text_input;
use std::borrow::Cow;
use gpui::{App, Bounds,KeyBinding,WindowBounds,WindowOptions,prelude::*,px,size};
use text_input::{Backspace,Copy,Cut,Delete,Down,End,Home,Left,Newline,Right,SelectAll,SelectLeft,SelectRight,Submit,Up,Undo,Redo,Indent};
fn key_bindings(mac:bool)->Vec<KeyBinding>{
 vec![
KeyBinding::new("backspace",Backspace,Some("TextInput")),
KeyBinding::new("delete",Delete,Some("TextInput")),
KeyBinding::new("left",Left,Some("TextInput")),
KeyBinding::new("right",Right,Some("TextInput")),
KeyBinding::new("shift-left",SelectLeft,Some("TextInput")),
KeyBinding::new("shift-right",SelectRight,Some("TextInput")),
KeyBinding::new("home",Home,Some("TextInput")),
KeyBinding::new("end",End,Some("TextInput")),
KeyBinding::new("enter",Submit,Some("TextInput")),
KeyBinding::new("shift-enter",Newline,Some("TextInput")),
KeyBinding::new("up",Up,Some("TextInput")),
KeyBinding::new("down",Down,Some("TextInput")),
KeyBinding::new("tab",Indent,Some("TextInput")),
KeyBinding::new(if mac {"cmd-a"}else{"ctrl-a"},SelectAll,Some("TextInput")),
KeyBinding::new(if mac {"cmd-c"}else{"ctrl-c"},Copy,Some("TextInput")),
KeyBinding::new(if mac {"cmd-x"}else{"ctrl-x"},Cut,Some("TextInput")),
KeyBinding::new(if mac {"cmd-z"}else{"ctrl-z"},Undo,Some("TextInput")),
KeyBinding::new(if mac {"cmd-shift-z"}else{"ctrl-shift-z"},Redo,Some("TextInput")),
KeyBinding::new(if mac {"cmd-s"}else{"ctrl-s"},editor::Save,Some("Editor")),
 ]
}
#[cfg(target_family = "wasm")]
fn application() -> gpui::Application {
    let platform = std::rc::Rc::new(gpui_web::WebPlatform::new_with_backend_and_font_fallback(
        true,
        match web_sys::window()
            .and_then(|w| js_sys::Reflect::get(&w, &"wasmAgentRenderer".into()).ok())
            .and_then(|v| v.as_string())
            .as_deref()
        {
            Some("webgpu") => gpui_web::WebBackendPreference::WebGpu,
            Some("webgl") => gpui_web::WebBackendPreference::WebGl,
            _ => gpui_web::WebBackendPreference::Auto,
        },
        gpui_web::CanvasFontFallback::EmojiAndCjk,
    ));
    gpui::Application::with_platform(platform)
}

#[cfg(not(target_family = "wasm"))]
fn application() -> gpui::Application {
    gpui_platform::application()
}


fn run(extra_fonts:Vec<Vec<u8>>) {
 application().run(move |cx:&mut App|{
  let mut fonts=vec![Cow::Borrowed(include_bytes!("../assets/fonts/IBMPlexSans-Regular.ttf").as_slice()),Cow::Borrowed(include_bytes!("../assets/fonts/NotoMono-Regular.ttf").as_slice()),Cow::Borrowed(include_bytes!("../assets/fonts/NotoSansSymbols2-Regular.ttf").as_slice())];
  fonts.extend(extra_fonts.into_iter().map(Cow::Owned));
  if let Err(e)=cx.text_system().add_fonts(fonts){log::error!("editor fonts: {e:#}");return;}
  cx.bind_keys(key_bindings(cx.platform_info().is_mac()));
  cx.open_window(WindowOptions{window_bounds:Some(WindowBounds::Windowed(Bounds::centered(None,size(px(900.),px(700.)),cx))),..Default::default()},|window,cx|cx.new(|cx|editor::Editor::new(window,cx))).expect("editor window");
  cx.activate(true);
 });
}
#[cfg(not(target_family="wasm"))]
fn main(){run(vec![]);}
#[cfg(target_family = "wasm")]
#[wasm_bindgen::prelude::wasm_bindgen(start)]
pub async fn start() {
    gpui_platform::web_init();
    // A WASM panic can make the canvas unusable, so report it in the surrounding
    // document instead of relying on the failed renderer to draw another frame.
    std::panic::set_hook(Box::new(|info| {
        log::error!("GPUI editor panic: {info}");
        if let Ok(value)=js_sys::Reflect::get(&js_sys::global(),&"wasmAgentEditorFatal".into()) {
            use wasm_bindgen::JsCast;
            if let Ok(f)=value.dyn_into::<js_sys::Function>(){let _=f.call0(&wasm_bindgen::JsValue::NULL);}
        }
    }));
    let english=web_sys::window().and_then(|w|w.document()).and_then(|d|d.document_element()).is_some_and(|el|el.get_attribute("lang").as_deref()==Some("en"));
    ui_i18n::set(if english {ui_i18n::Locale::English}else{ui_i18n::Locale::TraditionalChinese});
    log::set_max_level(log::LevelFilter::Info);
    use wasm_bindgen::JsCast;
    if let Some(window) = web_sys::window()
        && let Ok(value) = js_sys::Reflect::get(&window, &"wasmAgentResolveRenderer".into())
        && let Ok(resolve) = value.dyn_into::<js_sys::Function>()
        && let Ok(value) = resolve.call0(&wasm_bindgen::JsValue::NULL)
        && let Ok(promise) = value.dyn_into::<js_sys::Promise>()
    {
        let _ = wasm_bindgen_futures::JsFuture::from(promise).await;
    }
    let font = async {
        let window = web_sys::window().ok_or("No Window")?;
        let base = window
            .document()
            .and_then(|d| d.base_uri().ok().flatten())
            .ok_or("No base URL")?;
        let url = web_sys::Url::new_with_base("runtime/fonts/NotoSansTC.ttf", &base)
            .map_err(|_| "Invalid font URL")?;
        let response = wasm_bindgen_futures::JsFuture::from(window.fetch_with_str(&url.href()))
            .await
            .map_err(|_| "CJK font request failed")?
            .dyn_into::<web_sys::Response>()
            .map_err(|_| "Invalid font response")?;
        if !response.ok() {
            return Err("CJK font unavailable");
        }
        let bytes = wasm_bindgen_futures::JsFuture::from(
            response.array_buffer().map_err(|_| "Invalid font body")?,
        )
        .await
        .map_err(|_| "CJK font download failed")?;
        Ok(js_sys::Uint8Array::new(&bytes).to_vec())
    }
    .await;
    match font {
        Ok(font) => run(vec![font]),
        Err(e) => {
            log::warn!("{e}; using browser CJK fallback");
            run(vec![]);
        }
    }
}
