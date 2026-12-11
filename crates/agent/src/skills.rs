//! Workspace discovery uses Fs; rendering and argument substitution use Goose directly.
use crate::Fs;
use goose_sdk_types::custom_requests::SourceEntry;
use serde::Deserialize;

const GOOSE_SETTINGS: &str = include_str!("../../../skills/goose-settings/SKILL.md");
const WASM_PLUGIN: &str = include_str!("../../../skills/wasm-plugin/SKILL.md");
const CANVAS_PLUGIN: &str = include_str!("../../../skills/canvas-plugin/SKILL.md");
pub const BROWSER_TAB: &str = include_str!("../../../skills/browser-tab/SKILL.md");
const PRICE_COMPARE: &str = include_str!("../../../skills/price-compare/SKILL.md");
const RESTAURANT_BOOKING: &str = include_str!("../../../skills/restaurant-booking/SKILL.md");
const GOALS_TRACKER: &str = include_str!("../../../skills/goals-tracker/SKILL.md");

#[derive(Default, Deserialize)]
struct Header {
    name: String,
    #[serde(default)]
    description: String,
    #[serde(default)]
    metadata: std::collections::HashMap<String, serde_json::Value>,
    #[serde(default)]
    arguments: Vec<String>,
}

pub fn valid_name(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 64
        && name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
}

async fn plugin_roots(fs: &dyn Fs) -> Result<Vec<String>, String> {
    let plugins = fs.list(".agents/plugins").await?;
    Ok(plugins
        .into_iter()
        .filter(|p| p.is_dir && valid_name(&p.name))
        .map(|p| p.name)
        .collect())
}

pub async fn entries(fs: &dyn Fs) -> Result<std::collections::BTreeMap<String, String>, String> {
    let mut skills = std::collections::BTreeMap::new();
    let mut roots = vec![
        (String::new(), ".agents/skills".to_owned()),
        (String::new(), ".goose/skills".to_owned()),
    ];
    for plugin in plugin_roots(fs).await? {
        roots.push((
            format!("{plugin}:"),
            format!(".agents/plugins/{plugin}/skills"),
        ));
    }
    for (prefix, root) in roots {
        for entry in fs.list(&root).await? {
            if !entry.is_dir || !valid_name(&entry.name) {
                continue;
            }
            let dir = format!("{root}/{}", entry.name);
            if fs
                .list(&dir)
                .await?
                .iter()
                .any(|e| e.name == "SKILL.md" && !e.is_dir)
            {
                skills
                    .entry(format!("{prefix}{}", entry.name))
                    .or_insert(dir);
            }
        }
    }
    skills.remove("browser-tab");
    skills.remove("goose-settings");
    skills.remove("canvas-plugin");
    skills.remove("wasm-plugin");
    skills.remove("price-compare");
    skills.remove("restaurant-booking");
    skills.remove("goals-tracker");
    Ok(skills)
}

pub async fn load(fs: &dyn Fs, request: &str, args: Option<&str>) -> Result<String, String> {
    let (name, file) = request
        .split_once('/')
        .map_or((request, None), |(n, f)| (n, Some(f)));
    let (plugin, short) = name
        .split_once(':')
        .map_or((None, name), |(p, n)| (Some(p), n));
    if !valid_name(short) || plugin.is_some_and(|p| !valid_name(p)) {
        return Err("skill 名稱無效".into());
    }
    let (path, text) = if name == "browser-tab" && file.is_none() {
        ("built-in/browser-tab".to_owned(), BROWSER_TAB.to_owned())
    } else if name == "goose-settings" && file.is_none() {
        (
            "built-in/goose-settings".to_owned(),
            GOOSE_SETTINGS.to_owned(),
        )
    } else if name == "wasm-plugin" && file.is_none() {
        ("built-in/wasm-plugin".to_owned(), WASM_PLUGIN.to_owned())
    } else if name == "canvas-plugin" && file.is_none() {
        (
            "built-in/canvas-plugin".to_owned(),
            CANVAS_PLUGIN.to_owned(),
        )
    } else if name == "price-compare" && file.is_none() {
        (
            "built-in/price-compare".to_owned(),
            PRICE_COMPARE.to_owned(),
        )
    } else if name == "restaurant-booking" && file.is_none() {
        (
            "built-in/restaurant-booking".to_owned(),
            RESTAURANT_BOOKING.to_owned(),
        )
    } else if name == "goals-tracker" && file.is_none() {
        (
            "built-in/goals-tracker".to_owned(),
            GOALS_TRACKER.to_owned(),
        )
    } else {
        let dir = entries(fs)
            .await?
            .remove(name)
            .ok_or_else(|| format!("找不到 skill：{name}"))?;
        let file = file.unwrap_or("SKILL.md");
        if file.is_empty()
            || file.contains('\\')
            || file.contains('\0')
            || file.split('/').any(|p| matches!(p, "" | "." | ".."))
        {
            return Err("skill 路徑無效".into());
        }
        let path = format!("{dir}/{file}");
        let text = fs
            .read(&path)
            .await?
            .ok_or_else(|| format!("找不到 {path}"))?;
        if text.len() > 128 * 1024 {
            return Err("skill 檔案超過 128 KiB".into());
        }
        if file != "SKILL.md" {
            return Ok(format!("Supporting file from {path}:\n\n{text}"));
        }
        (dir, text)
    };
    render(&text, short, &path, args)
}

pub fn validate(text: &str, name: &str) -> Result<(), String> {
    let (header, _) = parse_header(text)?;
    if header.name != name {
        return Err("skill frontmatter 名稱與目錄不符".into());
    }
    Ok(())
}

fn parse_header(text: &str) -> Result<(Header, &str), String> {
    let text = text
        .strip_prefix("---\n")
        .or_else(|| text.strip_prefix("---\r\n"))
        .ok_or("SKILL.md 缺少 YAML frontmatter")?;
    let (header, body) = text
        .split_once("\n---")
        .ok_or("SKILL.md frontmatter 未結束")?;
    let header: Header =
        serde_yaml::from_str(header).map_err(|e| format!("skill frontmatter：{e}"))?;
    Ok((header, body))
}

fn render(text: &str, name: &str, path: &str, args: Option<&str>) -> Result<String, String> {
    let (header, body) = parse_header(text)?;
    if header.name != name {
        return Err("skill frontmatter 名稱與目錄不符".into());
    }
    let mut properties = header.metadata;
    if !header.arguments.is_empty() {
        properties.insert("arguments".into(), serde_json::json!(header.arguments));
    }
    let entry = SourceEntry {
        name: header.name,
        description: header.description,
        content: body.trim_start_matches(['\r', '\n']).into(),
        path: path.into(),
        properties,
        ..Default::default()
    };
    let content =
        goose_agent::skills::skill_content_with_args(&entry, args).map_err(|e| e.to_string())?;
    Ok(goose_agent::skills::loaded_skill_context(&entry, &content))
}

pub async fn catalog(fs: &dyn Fs) -> Result<String, String> {
    let mut names = entries(fs).await?.into_keys().collect::<Vec<_>>();
    names.truncate(96);
    names.insert(0, "wasm-plugin".to_owned());
    names.insert(0, "goose-settings".to_owned());
    names.insert(0, "canvas-plugin".to_owned());
    names.insert(0, "goals-tracker".to_owned());
    names.insert(0, "restaurant-booking".to_owned());
    names.insert(0, "price-compare".to_owned());
    names.insert(0, "browser-tab".to_owned());
    Ok(names.join(", "))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test]
    async fn uses_goose_arguments_and_rejects_traversal() {
        let fs = crate::MemFs::default();
        fs.write(".goose/skills/check/SKILL.md","---\nname: check\ndescription: verify\narguments: [target]\n---\nReview $target with $2").await.unwrap();
        let rendered = load(&fs, "check", Some("\"hello world\" carefully"))
            .await
            .unwrap();
        assert!(rendered.contains("Review hello world with carefully"));
        assert!(load(&fs, "../secret", None).await.is_err());
        assert_eq!(
            catalog(&fs).await.unwrap(),
            "browser-tab, canvas-plugin, goose-settings, wasm-plugin, check"
        );
        assert!(
            load(&fs, "browser-tab", None)
                .await
                .unwrap()
                .contains("browser_snapshot")
        );
        fs.write(".goose/skills/check/reference.md", "support")
            .await
            .unwrap();
        assert!(
            load(&fs, "check/reference.md", None)
                .await
                .unwrap()
                .contains("support")
        );
        assert!(load(&fs, "check/../../secret", None).await.is_err());
    }
}
