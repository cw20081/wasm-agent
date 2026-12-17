use serde_json::Value;

use super::mentioned;

/// Optional values are never guessed. A tool with possible effects requires a
/// direct call syntax in the original user request.
pub(super) fn explicit_arguments(
    input: &str,
    name: &str,
    schema: &Value,
    require_direct: bool,
) -> Option<Value> {
    let (request, json) = input.split_once('{')?;
    let request = request.trim();
    let direct = request.eq_ignore_ascii_case(name)
        || ["call ", "run ", "執行 ", "呼叫 "].iter().any(|prefix| {
            request
                .to_lowercase()
                .strip_prefix(prefix)
                .is_some_and(|tool| tool.eq_ignore_ascii_case(name))
        });
    if !direct && (require_direct || !mentioned(request, name)) {
        return None;
    }
    let arguments = serde_json::from_str::<Value>(&format!("{{{json}")).ok()?;
    verify_arguments(&arguments, schema).then_some(arguments)
}

fn valid_arguments(value: &Value, schema: &Value, depth: usize) -> bool {
    let Some(fields) = schema.as_object() else {
        return false;
    };
    if depth > 8
        || fields.keys().any(|k| {
            !matches!(
                k.as_str(),
                "type"
                    | "properties"
                    | "required"
                    | "additionalProperties"
                    | "items"
                    | "prefixItems"
                    | "minItems"
                    | "maxItems"
                    | "uniqueItems"
                    | "minLength"
                    | "maxLength"
                    | "minimum"
                    | "maximum"
                    | "oneOf"
                    | "enum"
                    | "const"
                    | "title"
                    | "description"
                    | "default"
                    | "examples"
                    | "$schema"
            )
        })
    {
        return false;
    }
    if let Some(choices) = schema.get("oneOf")
        && !choices.as_array().is_some_and(|choices| {
            choices.len() <= 32
                && choices
                    .iter()
                    .filter(|choice| valid_arguments(value, choice, depth + 1))
                    .take(2)
                    .count()
                    == 1
        })
    {
        return false;
    }
    if let Some(kind) = schema.get("type") {
        let matches = match kind.as_str() {
            Some("object") => value.is_object(),
            Some("array") => value.is_array(),
            Some("string") => value.is_string(),
            Some("boolean") => value.is_boolean(),
            Some("number") => value.is_number(),
            Some("integer") => value.is_i64() || value.is_u64(),
            Some("null") => value.is_null(),
            _ => false,
        };
        if !matches {
            return false;
        }
    }
    if schema
        .get("const")
        .is_some_and(|expected| expected != value)
        || schema.get("enum").is_some_and(|choices| {
            !choices
                .as_array()
                .is_some_and(|values| values.contains(value))
        })
    {
        return false;
    }
    for (key, actual, minimum) in [
        (
            "minLength",
            value.as_str().map(|s| s.chars().count() as f64),
            true,
        ),
        (
            "maxLength",
            value.as_str().map(|s| s.chars().count() as f64),
            false,
        ),
        ("minItems", value.as_array().map(|a| a.len() as f64), true),
        ("maxItems", value.as_array().map(|a| a.len() as f64), false),
        ("minimum", value.as_f64(), true),
        ("maximum", value.as_f64(), false),
    ] {
        if let (Some(rule), Some(actual)) = (schema.get(key), actual)
            && !rule.as_f64().is_some_and(|bound| {
                if minimum {
                    actual >= bound
                } else {
                    actual <= bound
                }
            })
        {
            return false;
        }
    }
    if let Some(object) = value.as_object() {
        if schema.get("required").is_some_and(|required| {
            !required.as_array().is_some_and(|keys| {
                keys.iter()
                    .all(|key| key.as_str().is_some_and(|key| object.contains_key(key)))
            })
        }) {
            return false;
        }
        if schema.get("oneOf").is_some() && schema.get("properties").is_none() {
            return true;
        }
        return object.iter().all(|(key, item)| {
            schema["properties"]
                .get(key)
                .is_some_and(|rule| valid_arguments(item, rule, depth + 1))
        });
    }
    if let Some(items) = value.as_array() {
        if schema["uniqueItems"] == true
            && items
                .iter()
                .enumerate()
                .any(|(index, item)| items[..index].contains(item))
        {
            return false;
        }
        let prefix = schema["prefixItems"].as_array();
        return items.iter().enumerate().all(|(index, item)| {
            prefix
                .and_then(|p| p.get(index))
                .or_else(|| schema.get("items"))
                .is_some_and(|rule| valid_arguments(item, rule, depth + 1))
        });
    }
    true
}

pub(crate) fn verify_arguments(args: &Value, schema: &Value) -> bool {
    args.is_object() && valid_arguments(args, schema, 0)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn only_explicit_complete_and_valid_json_arguments_are_routed() {
        let schema = json!({"type":"object", "required":["zone"], "properties":{
            "zone":{"type":"string","enum":["office","bedroom"]},"limit":{"type":"integer"}
        }});
        for ambiguous in [
            "Read office temperature",
            "Read GetTemperature",
            "Read Other {\"zone\":\"office\"}",
            "Read GetTemperature {\"zone\":\"unknown\"}",
            "Read GetTemperature {\"zone\":\"office\",\"limit\":1.1}",
            "Read GetTemperature {\"zone\":\"office\",\"arbitrary\":true}",
        ] {
            assert!(
                explicit_arguments(ambiguous, "GetTemperature", &schema, false).is_none(),
                "{ambiguous}"
            );
        }
        let args = explicit_arguments(
            "GetTemperature {\"zone\":\"office\",\"limit\":2}",
            "GetTemperature",
            &schema,
            false,
        );
        assert_eq!(args, Some(json!({"zone":"office","limit":2})));
        assert!(!verify_arguments(
            &args.unwrap(),
            &json!({"properties":{"zone":{"pattern":"^bedroom$"}}})
        ));
    }
}
