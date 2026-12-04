use serde_json::{json, Value as Json};
use wasm_bindgen::prelude::*;
use wasm_component_layer::{
    Component, Engine, Enum, Flags, Linker, List, OptionValue, Record, ResultValue, Store, Tuple,
    Value, ValueType, Variant,
};
use wasmparser::{Encoding, Parser, Payload, TypeRef};

fn check_component(bytes: &[u8], max_pages: u64) -> Result<(), &'static str> {
    let mut memory_pages = 0_u64;
    let mut headers = Parser::new(0).parse_all(bytes);
    if !matches!(
        headers.next(),
        Some(Ok(Payload::Version {
            encoding: Encoding::Component,
            ..
        }))
    ) {
        return Err("Expected a WebAssembly Component");
    }
    // Module definitions may be instantiated more than once. This bounds each
    // definition, while Worker termination bounds the lifetime of the guest.
    for event in headers {
        match event.map_err(|_| "Invalid WebAssembly Component")? {
            Payload::StartSection { .. } | Payload::ComponentStartSection { .. } => {
                return Err("Start functions are not supported");
            }
            Payload::ComponentImportSection(imports) if imports.count() != 0 => {
                return Err("Component imports are not supported");
            }
            Payload::ImportSection(imports) => {
                for import in imports {
                    if matches!(
                        import.map_err(|_| "Invalid core import")?.ty,
                        TypeRef::Memory(_)
                    ) {
                        return Err("Imported memory is not supported");
                    }
                }
            }
            Payload::MemorySection(memories) => {
                for memory in memories {
                    let memory = memory.map_err(|_| "Invalid memory")?;
                    let max = memory.maximum.ok_or("Memory maximum is required")?;
                    if memory.shared || memory.memory64 || max > max_pages - memory_pages {
                        return Err("Memory maximum exceeds this profile");
                    }
                    memory_pages += max;
                }
            }
            _ => {}
        }
    }
    Ok(())
}

fn describe(ty: &ValueType, depth: usize) -> Option<Json> {
    describe_bounded(ty, depth, &mut 256)
}

fn describe_bounded(ty: &ValueType, depth: usize, remaining: &mut usize) -> Option<Json> {
    *remaining = remaining.checked_sub(1)?;
    if depth > 8 {
        return None;
    }
    let name = match ty {
        ValueType::S8 => "s8",
        ValueType::U8 => "u8",
        ValueType::S16 => "s16",
        ValueType::U16 => "u16",
        ValueType::S32 => "s32",
        ValueType::U32 => "u32",
        ValueType::S64 => "s64",
        ValueType::U64 => "u64",
        ValueType::Char => "char",
        ValueType::Bool => "bool",
        ValueType::String => "string",
        ValueType::List(list) if list.element_ty() == ValueType::U8 => "list<u8>",
        ValueType::F32 => "f32",
        ValueType::F64 => "f64",
        ValueType::List(list) => {
            return Some(json!({"list":describe_bounded(&list.element_ty(),depth+1,remaining)?}))
        }
        ValueType::Record(record) if record.fields().len() <= 32 => {
            let fields = record
                .fields()
                .map(|(name, ty)| {
                    Some((
                        name.to_owned(),
                        describe_bounded(&ty, depth + 1, remaining)?,
                    ))
                })
                .collect::<Option<serde_json::Map<_, _>>>()?;
            return Some(json!({"record":fields}));
        }
        ValueType::Tuple(tuple) if tuple.fields().len() <= 32 => {
            let fields = tuple
                .fields()
                .iter()
                .map(|ty| describe_bounded(ty, depth + 1, remaining))
                .collect::<Option<Vec<_>>>()?;
            return Some(json!({"tuple":fields}));
        }
        ValueType::Enum(ty) if ty.cases().len() <= 32 => {
            return Some(json!({"enum":ty.cases().collect::<Vec<_>>()}))
        }
        ValueType::Flags(ty) if ty.names().len() <= 32 => {
            return Some(json!({"flags":ty.names().collect::<Vec<_>>()}))
        }
        ValueType::Option(ty) => {
            return Some(json!({"option":describe_bounded(&ty.some_ty(),depth+1,remaining)?}))
        }
        ValueType::Result(ty) => {
            let mut payload = |ty: Option<ValueType>| match ty {
                Some(ty) => describe_bounded(&ty, depth + 1, remaining),
                None => Some(Json::Null),
            };
            return Some(json!({"result":{"ok":payload(ty.ok_ty())?,"err":payload(ty.err_ty())?}}));
        }
        ValueType::Variant(ty) if ty.cases().len() <= 32 => {
            let cases = ty
                .cases()
                .iter()
                .map(|case| {
                    let payload = match case.ty() {
                        Some(ty) => describe_bounded(&ty, depth + 1, remaining)?,
                        None => Json::Null,
                    };
                    Some(json!([case.name(), payload]))
                })
                .collect::<Option<Vec<_>>>()?;
            return Some(json!({"variant":cases}));
        }
        _ => return None,
    };
    Some(json!(name))
}

#[wasm_bindgen]
pub fn inspect_component(bytes: &[u8]) -> Result<String, JsValue> {
    let engine = Engine::new(js_wasm_runtime_layer::Engine::default());
    let component = Component::new(&engine, bytes)
        .map_err(|_| JsValue::from_str("Unsupported Component encoding"))?;
    let exports = component.exports();
    let root = std::iter::once((None, exports.root()));
    let interfaces = exports
        .instances()
        .map(|(id, instance)| (id.to_string(), instance))
        .filter(|(id, _)| id.len() <= 160)
        .map(|(id, instance)| (Some(id), instance));
    let functions: Vec<_> = root.chain(interfaces).flat_map(|(interface, instance)| {
        instance.funcs().filter(|(name, _)| name.len() <= 128).map(move |(name, signature)| json!({
            "interfaceId": interface,
            "name": name,
            "params": signature.params().iter().take(16).map(|ty| describe(ty,0)).collect::<Vec<_>>(),
            "results": signature.results().iter().take(16).map(|ty| describe(ty,0)).collect::<Vec<_>>(),
            "scalarProfile": signature.params().len() <= 16 && signature.results().len() <= 1 &&
                signature.params().iter().chain(signature.results()).all(|ty| describe(ty,0).is_some()),
        }))
    }).take(32).collect();
    Ok(json!(functions).to_string())
}

#[wasm_bindgen]
pub fn invoke_component(
    bytes: &[u8],
    mapping: &str,
    args: &str,
    memory_mib: u32,
) -> Result<String, JsValue> {
    let error = |message: &str| JsValue::from_str(message);
    check_component(bytes, u64::from(memory_mib) * 16).map_err(error)?;
    let mapping: Json = serde_json::from_str(mapping).map_err(|_| error("Invalid mapping"))?;
    let args: Json = serde_json::from_str(args).map_err(|_| error("Invalid arguments"))?;
    let export = mapping["export"]
        .as_str()
        .ok_or_else(|| error("Missing export"))?;
    let params = mapping["params"]
        .as_array()
        .ok_or_else(|| error("Missing parameters"))?;
    let engine = Engine::new(js_wasm_runtime_layer::Engine::default());
    let component = Component::new(&engine, bytes).map_err(|_| error("Unsupported Component"))?;
    let interface = mapping["interfaceId"]
        .as_str()
        .map(|name| name.try_into())
        .transpose()
        .map_err(|_| error("Invalid WIT interface identifier"))?;
    let exports = component.exports();
    let function_type = match &interface {
        Some(name) => exports
            .instance(name)
            .and_then(|instance| instance.func(export)),
        None => exports.root().func(export),
    }
    .ok_or_else(|| error("Missing WIT function"))?;
    let types = function_type.params();
    let results = function_type.results();
    let result_description = match results {
        [] => Some(json!("void")),
        [ty] => describe(ty, 0),
        _ => None,
    };
    if types.len() != params.len()
        || result_description.as_ref() != Some(&mapping["result"])
        || params
            .iter()
            .zip(types)
            .any(|(param, ty)| describe(ty, 0).as_ref() != Some(&param["type"]))
    {
        return Err(error("WIT signature does not match the tool mapping"));
    }
    let mut store = Store::new(&engine, ());
    let instance = Linker::default()
        .instantiate(&mut store, &component)
        .map_err(|_| error("Cannot instantiate Component"))?;
    if args.is_null() {
        return Ok("null".to_owned());
    }
    let function = match &interface {
        Some(name) => instance
            .exports()
            .instance(name)
            .and_then(|interface| interface.func(export)),
        None => instance.exports().root().func(export),
    }
    .ok_or_else(|| error("Missing Component function"))?;
    let arguments = params
        .iter()
        .zip(types)
        .map(|(param, ty)| lower(ty.clone(), args.get(param["name"].as_str()?)?))
        .collect::<Option<Vec<_>>>()
        .ok_or_else(|| error("Invalid Component arguments"))?;
    // The runtime overwrites the output slots and only checks their count.
    let mut output = vec![Value::Bool(false); results.len()];
    function
        .call(&mut store, &arguments, &mut output)
        .map_err(|_| error("Component call failed"))?;
    let mut budget = 64 * 1024;
    let value = match output.first() {
        Some(value) => lift(value, &mut budget).ok_or_else(|| error("Invalid Component result"))?,
        None => Json::Null,
    };
    Ok(value.to_string())
}

fn lower(ty: ValueType, value: &Json) -> Option<Value> {
    match ty {
        ValueType::S8 => i8::try_from(value.as_i64()?).ok().map(Value::S8),
        ValueType::U8 => u8::try_from(value.as_u64()?).ok().map(Value::U8),
        ValueType::S16 => i16::try_from(value.as_i64()?).ok().map(Value::S16),
        ValueType::U16 => u16::try_from(value.as_u64()?).ok().map(Value::U16),
        ValueType::S32 => i32::try_from(value.as_i64()?).ok().map(Value::S32),
        ValueType::U32 => u32::try_from(value.as_u64()?).ok().map(Value::U32),
        ValueType::S64 => value.as_str()?.parse::<i64>().ok().map(Value::S64),
        ValueType::U64 => value.as_str()?.parse::<u64>().ok().map(Value::U64),
        ValueType::Char => {
            let mut chars = value.as_str()?.chars();
            let character = chars.next()?;
            if chars.next().is_some() {
                None
            } else {
                Some(Value::Char(character))
            }
        }
        ValueType::Bool => value.as_bool().map(Value::Bool),
        ValueType::String => value
            .as_str()
            .filter(|s| s.len() <= 32768)
            .map(|s| Value::String(s.into())),
        ValueType::F32 => value.as_f64().map(|n| Value::F32(n as f32)),
        ValueType::F64 => value.as_f64().map(Value::F64),

        ValueType::List(ty) => {
            let values = value.as_array()?;
            if values.len() > 4096 {
                return None;
            }
            let items = values
                .iter()
                .map(|item| lower(ty.element_ty(), item))
                .collect::<Option<Vec<_>>>()?;
            List::new(ty, items).ok().map(Value::List)
        }
        ValueType::Record(ty) => {
            let values = value.as_object()?;
            if values.len() != ty.fields().len() {
                return None;
            }
            let fields = ty
                .fields()
                .map(|(field, ty)| Some((field.to_owned(), lower(ty, values.get(field)?)?)))
                .collect::<Option<Vec<_>>>()?;
            Record::new(ty, fields).ok().map(Value::Record)
        }
        ValueType::Tuple(ty) => {
            let values = value.as_array()?;
            if values.len() != ty.fields().len() {
                return None;
            }
            let fields = ty
                .fields()
                .iter()
                .zip(values)
                .map(|(ty, value)| lower(ty.clone(), value))
                .collect::<Option<Vec<_>>>()?;
            Tuple::new(ty, fields).ok().map(Value::Tuple)
        }
        ValueType::Enum(ty) => {
            let name = value.as_str()?;
            let index = ty.cases().position(|case| case == name)?;
            Enum::new(ty, index).ok().map(Value::Enum)
        }
        ValueType::Flags(ty) => {
            let mut flags = Flags::new(ty.clone());
            let names = value.as_array()?;
            let mut seen = std::collections::HashSet::new();
            for name in names {
                let name = name.as_str()?;
                if !seen.insert(name) {
                    return None;
                }
                flags.set_index(ty.names().position(|flag| flag == name)?, true);
            }
            Some(Value::Flags(flags))
        }
        ValueType::Option(ty) => {
            let (tag, data) = tagged(value)?;
            let value = match tag {
                "none" if data.is_null() => None,
                "some" => Some(lower(ty.some_ty(), data)?),
                _ => return None,
            };
            OptionValue::new(ty, value).ok().map(Value::Option)
        }
        ValueType::Result(ty) => {
            let (tag, data) = tagged(value)?;
            let value = match tag {
                "ok" => Ok(lower_payload(ty.ok_ty(), data)?),
                "err" => Err(lower_payload(ty.err_ty(), data)?),
                _ => return None,
            };
            ResultValue::new(ty, value).ok().map(Value::Result)
        }
        ValueType::Variant(ty) => {
            let (tag, data) = tagged(value)?;
            let index = ty.cases().iter().position(|case| case.name() == tag)?;
            let payload = lower_payload(ty.cases()[index].ty(), data)?;
            Variant::new(ty, index, payload).ok().map(Value::Variant)
        }
        _ => None,
    }
}

fn tagged(value: &Json) -> Option<(&str, &Json)> {
    let value = value.as_object()?;
    if value.len() != 1 {
        return None;
    }
    value
        .iter()
        .next()
        .map(|(name, data)| (name.as_str(), data))
}

fn lower_payload(ty: Option<ValueType>, data: &Json) -> Option<Option<Value>> {
    match ty {
        Some(ty) => Some(Some(lower(ty, data)?)),
        None if data.is_null() => Some(None),
        None => None,
    }
}

fn lift_tag(name: &str, data: Option<&Value>, budget: &mut usize) -> Option<Json> {
    let value = match data {
        Some(value) => lift(value, budget)?,
        None => Json::Null,
    };
    Some(json!({(name):value}))
}

fn lift(value: &Value, budget: &mut usize) -> Option<Json> {
    *budget = budget.checked_sub(1)?;
    Some(match value {
        Value::S8(n) => json!(n),
        Value::U8(n) => json!(n),
        Value::S16(n) => json!(n),
        Value::U16(n) => json!(n),
        Value::S32(n) => json!(n),
        Value::U32(n) => json!(n),
        Value::S64(n) => json!(n.to_string()),
        Value::U64(n) => json!(n.to_string()),
        Value::Char(n) => json!(n.to_string()),
        Value::Bool(n) => json!(n),
        Value::String(n) if n.len() <= 32768 => {
            *budget = budget.checked_sub(n.len())?;
            json!(n.as_ref())
        }

        Value::List(list) if list.len() <= 4096 => Json::Array(
            list.iter()
                .map(|item| lift(&item, budget))
                .collect::<Option<_>>()?,
        ),
        Value::Record(record) => Json::Object(
            record
                .fields()
                .map(|(name, item)| Some((name.to_owned(), lift(&item, budget)?)))
                .collect::<Option<_>>()?,
        ),
        Value::Tuple(tuple) => Json::Array(
            tuple
                .iter()
                .map(|item| lift(item, budget))
                .collect::<Option<_>>()?,
        ),
        Value::Enum(value) => json!(value.ty().cases().nth(value.discriminant())?),
        Value::Flags(flags) => {
            // The pinned layer's getter tests the entire shifted word. Walk
            // high to low and clear each detected bit before reading the next.
            let mut bits = flags.clone();
            let ty = flags.ty();
            let names: Vec<_> = ty.names().collect();
            let mut enabled = Vec::new();
            for (index, name) in names.into_iter().enumerate().rev() {
                if bits.get_index(index) {
                    enabled.push(name);
                    bits.set_index(index, false);
                }
            }
            enabled.reverse();
            json!(enabled)
        }
        Value::Option(value) => match &**value {
            Some(value) => lift_tag("some", Some(value), budget)?,
            None => lift_tag("none", None, budget)?,
        },
        Value::Result(value) => match &**value {
            Ok(value) => lift_tag("ok", value.as_ref(), budget)?,
            Err(value) => lift_tag("err", value.as_ref(), budget)?,
        },
        Value::Variant(value) => lift_tag(
            value.ty().cases().get(value.discriminant())?.name(),
            value.value().as_ref(),
            budget,
        )?,
        Value::F32(n) if n.is_finite() => json!(n),
        Value::F64(n) if n.is_finite() => json!(n),
        _ => return None,
    })
}
