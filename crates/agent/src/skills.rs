//! Workspace discovery uses Fs; rendering and argument substitution use Goose directly.
use crate::Fs;
use goose_sdk_types::custom_requests::SourceEntry;
use serde::Deserialize;
use sha2::{Digest, Sha256};

const GOOSE_SETTINGS: &str = include_str!("../../../skills/goose-settings/SKILL.md");
const WASM_PLUGIN: &str = include_str!("../../../skills/wasm-plugin/SKILL.md");
const CANVAS_PLUGIN: &str = include_str!("../../../skills/canvas-plugin/SKILL.md");
pub const BROWSER_TAB: &str = include_str!("../../../skills/browser-tab/SKILL.md");
const PRICE_COMPARE: &str = include_str!("../../../skills/price-compare/SKILL.md");
const RESTAURANT_BOOKING: &str = include_str!("../../../skills/restaurant-booking/SKILL.md");
const GOALS_TRACKER: &str = include_str!("../../../skills/goals-tracker/SKILL.md");
const TRAVEL_SEARCH: &str = include_str!("../../../skills/travel-search/SKILL.md");
const SHOPPING_SEARCH: &str = include_str!("../../../skills/shopping-search/SKILL.md");
const MAIL_CALENDAR: &str = include_str!("../../../skills/mail-calendar/SKILL.md");
const FILE_OUTPUT: &str = include_str!("../../../skills/file-output/SKILL.md");
const REMINDERS: &str = include_str!("../../../skills/reminders/SKILL.md");
const MEMORY: &str = include_str!("../../../skills/memory/SKILL.md");
const AUTOMATION: &str = include_str!("../../../skills/automation/SKILL.md");
const DELEGATION: &str = include_str!("../../../skills/delegation/SKILL.md");
const TRANSLATE: &str = include_str!("../../../skills/translate/SKILL.md");
const PLACES_MAP: &str = include_str!("../../../skills/places-map/SKILL.md");
const DATA_ANALYSIS: &str = include_str!("../../../skills/data-analysis/SKILL.md");
const MEETING_NOTES: &str = include_str!("../../../skills/meeting-notes/SKILL.md");
const MINI_APP: &str = include_str!("../../../skills/mini-app/SKILL.md");
const MINI_APP_DASHBOARD: &str = include_str!("../../../skills/mini-app/apps/dashboard.html");
const MINI_APP_GAME: &str = include_str!("../../../skills/mini-app/apps/reaction-game.html");
const MINI_APP_CARE: &str = include_str!("../../../skills/mini-app/apps/big-button-care.html");
const PERSONAL_BILLING_AUDIT: &str =
    include_str!("../../../skills/personal-billing-audit/SKILL.md");
const BILLING_SAMPLE_JSON: &str =
    include_str!("../../../skills/personal-billing-audit/examples/sample-billing.json");
const BILLING_SAMPLE_CSV: &str =
    include_str!("../../../skills/personal-billing-audit/examples/sample-billing.csv");
const PRICE_COMPARE_LOOP: &str = include_str!("../../../skills/price-compare-loop/SKILL.md");
const N8N_MIGRATION: &str = include_str!("../../../skills/n8n-migration/SKILL.md");
const ENTERPRISE_SUPPLIER_RELEASE: &str =
    include_str!("../../../skills/enterprise-supplier-release/SKILL.md");

/// Supporting files shipped with a built-in skill, loadable as
/// `load_skill` name "<skill>/<file>" exactly like workspace skills.
const BUILT_IN_FILES: &[(&str, &str, &str)] = &[
    ("mini-app", "apps/dashboard.html", MINI_APP_DASHBOARD),
    ("mini-app", "apps/reaction-game.html", MINI_APP_GAME),
    ("mini-app", "apps/big-button-care.html", MINI_APP_CARE),
    (
        "personal-billing-audit",
        "examples/sample-billing.json",
        BILLING_SAMPLE_JSON,
    ),
    (
        "personal-billing-audit",
        "examples/sample-billing.csv",
        BILLING_SAMPLE_CSV,
    ),
];

/// Skills compiled into the agent. Workspace skills with these names are
/// shadowed so load_skill always resolves to the built-in text.
const BUILT_INS: &[(&str, &str)] = &[
    ("browser-tab", BROWSER_TAB),
    ("price-compare", PRICE_COMPARE),
    ("restaurant-booking", RESTAURANT_BOOKING),
    ("goals-tracker", GOALS_TRACKER),
    ("travel-search", TRAVEL_SEARCH),
    ("shopping-search", SHOPPING_SEARCH),
    ("mail-calendar", MAIL_CALENDAR),
    ("file-output", FILE_OUTPUT),
    ("reminders", REMINDERS),
    ("memory", MEMORY),
    ("automation", AUTOMATION),
    ("delegation", DELEGATION),
    ("canvas-plugin", CANVAS_PLUGIN),
    ("goose-settings", GOOSE_SETTINGS),
    ("wasm-plugin", WASM_PLUGIN),
    ("translate", TRANSLATE),
    ("places-map", PLACES_MAP),
    ("data-analysis", DATA_ANALYSIS),
    ("meeting-notes", MEETING_NOTES),
    ("document-qa", include_str!("../../../skills/document-qa/SKILL.md")),
    ("numeric-report", include_str!("../../../skills/numeric-report/SKILL.md")),
    ("campaign-role", include_str!("../../../skills/campaign-role/SKILL.md")),
    ("mini-app", MINI_APP),
    ("personal-billing-audit", PERSONAL_BILLING_AUDIT),
    ("price-compare-loop", PRICE_COMPARE_LOOP),
    ("n8n-migration", N8N_MIGRATION),
    ("enterprise-supplier-release", ENTERPRISE_SUPPLIER_RELEASE),
];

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

/// Compiled-in skills are part of the agent itself (trusted instructions);
/// workspace skills are file content and treated as untrusted data.
pub fn is_built_in(name: &str) -> bool {
    BUILT_INS.iter().any(|(n, _)| *n == name)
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
    for (name, _) in BUILT_INS {
        skills.remove(*name);
    }
    Ok(skills)
}

pub async fn load(fs: &dyn Fs, request: &str, args: Option<&str>) -> Result<String, String> {
    load_with_pin(fs, request, args, None).await
}

/// Explicit content assertion for a host-approved skill command. This
/// neither grants any tools nor changes their ordinary approval policy.
pub async fn prepare_command(fs: &dyn Fs, rest: &str) -> Result<String, String> {
    let (name, args) = rest.split_once(char::is_whitespace)
        .map_or((rest, None), |(name, args)| (name, Some(args.trim())));
    let Some(args) = args else { return load(fs, name, None).await };
    match args.split_once(char::is_whitespace) {
        Some(("--sha256", after)) => {
            let after = after.trim_start();
            let (digest, args) = after.split_once(char::is_whitespace).unwrap_or((after, ""));
            if digest.len() != 64 || !digest.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b)) {
                return Err("Invalid skill SHA-256 pin".into());
            }
            load_with_pin(fs, name, Some(args.trim()), Some(digest)).await
        }
        _ if args == "--sha256" => Err("Missing skill SHA-256 pin".into()),
        _ => load(fs, name, Some(args)).await,
    }
}

async fn load_with_pin(fs: &dyn Fs, request: &str, args: Option<&str>, expected_digest: Option<&str>) -> Result<String, String> {
    let (name, file) = request
        .split_once('/')
        .map_or((request, None), |(n, f)| (n, Some(f)));
    let (plugin, short) = name
        .split_once(':')
        .map_or((None, name), |(p, n)| (Some(p), n));
    if !valid_name(short) || plugin.is_some_and(|p| !valid_name(p)) {
        return Err("skill 名稱無效".into());
    }
    if expected_digest.is_some() && file.is_some() {
        return Err("A pinned skill command must name the skill, not a supporting file".into());
    }
    if let Some(file) = file {
        if is_built_in(name) {
            // Exact-match only: no path traversal into other built-ins.
            return BUILT_IN_FILES
                .iter()
                .find(|(n, f, _)| *n == name && *f == file)
                .map(|(_, _, text)| format!("Supporting file from built-in/{name}/{file}:\n\n{text}"))
                .ok_or_else(|| format!("找不到 built-in/{name}/{file}"));
        }
    }
    let built_in = if file.is_none() {
        BUILT_INS.iter().find(|(n, _)| *n == name)
    } else {
        None
    };
    let (path, text) = if let Some((name, text)) = built_in {
        (format!("built-in/{name}"), (*text).to_owned())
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
    // Same content that we render, not a separate read susceptible to
    // an edit between approval and execution.
    if expected_digest.is_some_and(|digest| format!("{:x}", Sha256::digest(text.as_bytes())) != digest) {
        return Err("Skill content changed; review the new version before running it.".into());
    }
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

pub(crate) fn metadata(name: &str, path: &str, text: &str) -> Result<serde_json::Value, String> {
    let (header, _) = parse_header(text)?;
    if header.name != name.rsplit(':').next().unwrap_or_default() {
        return Err("skill frontmatter 名稱與目錄不符".into());
    }
    Ok(serde_json::json!({"kind":"skill","name":name,"path":path,
        "builtin":is_built_in(name),"description":header.description.chars().take(512).collect::<String>()}))
}

pub(crate) fn builtins() -> Vec<serde_json::Value> {
    BUILT_INS
        .iter()
        .filter_map(|(name, text)| metadata(name, &format!("built-in/{name}"), text).ok())
        .collect()
}

pub async fn catalog(fs: &dyn Fs) -> Result<String, String> {
    let mut names = entries(fs).await?.into_keys().collect::<Vec<_>>();
    names.truncate(96);
    for (name, _) in BUILT_INS.iter().rev() {
        names.insert(0, (*name).to_owned());
    }
    Ok(names.join(", "))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn pinned_workspace_skill_checks_rendered_source() {
        let fs = crate::MemFs::default();
        let path = ".agents/skills/demo/SKILL.md";
        let content = "---\nname: demo\ndescription: demo\n---\nfirst version\n";
        fs.write(path, content).await.unwrap();
        let digest = format!("{:x}", Sha256::digest(content.as_bytes()));
        let command = format!("demo --sha256 {digest}\nhello");
        assert!(prepare_command(&fs, &command).await.unwrap().contains("first version"));
        assert!(prepare_command(&fs, "demo --sha256 bad").await.is_err());
        fs.write(path, &content.replace("first version", "second version")).await.unwrap();
        assert!(prepare_command(&fs, &command).await.is_err());
        assert!(prepare_command(&fs, "demo hello").await.unwrap().contains("second version"));
    }
    #[tokio::test]
    async fn task_skills_keep_input_verbatim() {
        let fs = crate::MemFs::default();
        let payload = "O'Reilly $1\n{\"sample\":\"42 kg\"}";
        for name in ["document-qa", "numeric-report", "campaign-role"] {
            let rendered = load(&fs, name, Some(payload)).await.unwrap();
            assert!(rendered.contains(payload));
            assert!(rendered.contains("Do not call tools"));
        }
    }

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
            "browser-tab, price-compare, restaurant-booking, goals-tracker, travel-search, shopping-search, mail-calendar, file-output, reminders, memory, automation, delegation, canvas-plugin, goose-settings, wasm-plugin, translate, places-map, data-analysis, meeting-notes, document-qa, numeric-report, campaign-role, mini-app, personal-billing-audit, price-compare-loop, n8n-migration, enterprise-supplier-release, check"
        );
        assert!(
            load(&fs, "browser-tab", None)
                .await
                .unwrap()
                .contains("browser_snapshot")
        );
        assert!(
            load(&fs, "mini-app", None)
                .await
                .unwrap()
                .contains("apps/<slug>.html")
        );
        assert!(
            load(&fs, "mini-app/apps/dashboard.html", None)
                .await
                .unwrap()
                .contains("app-data")
        );
        assert!(load(&fs, "mini-app/apps/nope.html", None).await.is_err());
        assert!(load(&fs, "mini-app/../secret", None).await.is_err());
        assert!(
            load(&fs, "mini-app/apps/big-button-care.html", None)
                .await
                .unwrap()
                .contains("吃藥喝水大按鈕")
        );
        assert!(
            load(&fs, "personal-billing-audit", None)
                .await
                .unwrap()
                .contains("翻舊帳")
        );
        assert!(
            load(
                &fs,
                "personal-billing-audit/examples/sample-billing.json",
                None
            )
            .await
            .unwrap()
            .contains("as_of")
        );
        assert!(
            load(&fs, "enterprise-supplier-release", None)
                .await
                .unwrap()
                .contains("required_verdict_roles")
        );
        assert!(
            load(&fs, "price-compare-loop", None)
                .await
                .unwrap()
                .contains("review card")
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
