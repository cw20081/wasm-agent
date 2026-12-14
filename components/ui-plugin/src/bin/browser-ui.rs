wit_bindgen::generate!({ world: "plugin" });

use exports::wasm_agent::ui_plugin::tool::{
    BrowserAction, DragMotion, Guest, Invocation, JavascriptInvocation, Point,
};
use serde_json::Value;

struct BrowserUi;

impl Guest for BrowserUi {
    fn invoke(operation: String, arguments_json: String) -> Result<Invocation, String> {
        let arguments: Value =
            serde_json::from_str(&arguments_json).map_err(|_| "ui.tools.invalid".to_owned())?;
        let action = match operation.as_str() {
            "open" => {
                let path = arguments["path"].as_str().ok_or("ui.tools.invalid")?;
                if path.is_empty()
                    || path.len() > 4096
                    || path.contains(['\0', '\\'])
                    || path
                        .split('/')
                        .any(|segment| matches!(segment, "" | "." | ".."))
                {
                    return Err("ui.tools.invalid".into());
                }
                BrowserAction::OpenWorkspaceFile(path.into())
            }
            "canvas_snapshot" => BrowserAction::CanvasSnapshot,
            "canvas_click" => BrowserAction::CanvasClick(point(&arguments)?),
            "canvas_drag" => BrowserAction::CanvasDrag(DragMotion {
                start: point(&arguments["from"])?,
                end: point(&arguments["to"])?,
            }),
            "canvas_scroll" => BrowserAction::CanvasScroll(coordinates(&arguments)?),
            "canvas_type" => {
                let text = arguments["text"].as_str().ok_or("ui.tools.invalid")?;
                if text.is_empty() || text.len() > 512 {
                    return Err("ui.tools.invalid".into());
                }
                BrowserAction::CanvasType(text.into())
            }
            _ if operation.starts_with("js_") && operation.len() <= 64 => {
                BrowserAction::JavascriptCall(JavascriptInvocation {
                    operation,
                    arguments_json,
                })
            }
            _ => return Err("ui.tools.unsupported_method".into()),
        };
        Ok(Invocation::BrowserAction(action))
    }
}

fn coordinates(value: &Value) -> Result<Point, String> {
    let x = value["x"].as_f64().ok_or("ui.tools.invalid")?;
    let y = value["y"].as_f64().ok_or("ui.tools.invalid")?;
    Ok(Point { x, y })
}

fn point(value: &Value) -> Result<Point, String> {
    let point = coordinates(value)?;
    if (0.0..=1.0).contains(&point.x) && (0.0..=1.0).contains(&point.y) {
        Ok(point)
    } else {
        Err("ui.tools.invalid".into())
    }
}

export!(BrowserUi);
