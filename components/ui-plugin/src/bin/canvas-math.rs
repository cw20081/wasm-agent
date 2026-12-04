wit_bindgen::generate!({ world: "plugin" });

use exports::wasm_agent::ui_plugin::tool::{Guest, Invocation};
use serde_json::{Value, json};

struct CanvasMath;

impl Guest for CanvasMath {
    fn invoke(operation: String, arguments_json: String) -> Result<Invocation, String> {
        if operation != "sum" {
            return Err("ui.tools.unsupported_method".into());
        }
        let args: Value = serde_json::from_str(&arguments_json).map_err(|_| "ui.tools.invalid")?;
        let a = args["a"].as_f64().ok_or("ui.tools.invalid")?;
        let b = args["b"].as_f64().ok_or("ui.tools.invalid")?;
        let sum = a + b;
        if !sum.is_finite() {
            return Err("ui.tools.invalid_result".into());
        }
        Ok(Invocation::JsonValue(json!({ "sum": sum }).to_string()))
    }
}

export!(CanvasMath);
