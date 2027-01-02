//! Shared UI catalogs keyed by stable ASCII message IDs, never source-language text.
use serde::{Deserialize, Serialize};
use std::{cell::Cell, collections::BTreeMap, sync::OnceLock};
#[derive(Clone, Copy, Debug, Default, Eq, PartialEq, Serialize, Deserialize)]
pub enum Locale {
    #[default]
    #[serde(rename = "zh-Hant", alias = "zh-TW")]
    TraditionalChinese,
    #[serde(rename = "en")]
    English,
}
impl Locale {
    /// UI auto-detection is deliberately Taiwan-only, not a generic Chinese match.
    pub fn from_browser_language(language: Option<&str>) -> Self {
        match language {
            Some(code) if code.eq_ignore_ascii_case("zh-TW") => Self::TraditionalChinese,
            _ => Self::English,
        }
    }

    pub fn code(self) -> &'static str {
        match self {
            Self::TraditionalChinese => "zh-Hant",
            Self::English => "en",
        }
    }
    pub fn next(self) -> Self {
        match self {
            Self::TraditionalChinese => Self::English,
            Self::English => Self::TraditionalChinese,
        }
    }
    pub fn name(self) -> &'static str {
        match self {
            Self::TraditionalChinese => "正體中文",
            Self::English => "English",
        }
    }
}
thread_local! {static LOCALE:Cell<Locale>=const{Cell::new(Locale::TraditionalChinese)};}
pub fn current() -> Locale {
    LOCALE.with(Cell::get)
}
pub fn set(locale: Locale) {
    LOCALE.with(|l| l.set(locale));
}
static ZH: OnceLock<BTreeMap<String, String>> = OnceLock::new();
static EN: OnceLock<BTreeMap<String, String>> = OnceLock::new();
pub fn catalog(locale: Locale) -> &'static BTreeMap<String, String> {
    match locale {
        Locale::TraditionalChinese => ZH.get_or_init(|| {
            serde_json::from_str(include_str!("../locales/zh-Hant.json"))
                .expect("valid zh-Hant catalog")
        }),
        Locale::English => EN.get_or_init(|| {
            serde_json::from_str(include_str!("../locales/en.json")).expect("valid en catalog")
        }),
    }
}
pub fn text(locale: Locale, source: &str) -> &str {
    catalog(locale)
        .get(source)
        .map(String::as_str)
        .unwrap_or(source)
}
pub fn t(source: &str) -> &str {
    text(current(), source)
}
/// Interpolate once: user values containing braces are never interpreted as templates.
pub fn format(locale: Locale, source: &str, args: &[(&str, String)]) -> String {
    let template = text(locale, source);
    let mut rest = template;
    let mut out = String::new();
    let mut position = 0;
    while let Some(start) = rest.find('{') {
        out.push_str(&rest[..start]);
        rest = &rest[start + 1..];
        if rest.starts_with('{') {
            out.push('{');
            rest = &rest[1..];
            continue;
        }
        let Some(end) = rest.find('}') else {
            out.push('{');
            out.push_str(rest);
            return out;
        };
        let key = &rest[..end];
        let index = position.to_string();
        let key = if key.is_empty() {
            position += 1;
            &index
        } else {
            key
        };
        if let Some((_, value)) = args.iter().find(|(k, _)| *k == key) {
            out.push_str(value);
        } else {
            out.push('{');
            out.push_str(&rest[..end]);
            out.push('}');
        }
        rest = &rest[end + 1..];
    }
    out.push_str(rest);
    out
}
pub fn f(source: &str, args: &[(&str, String)]) -> String {
    format(current(), source, args)
}
#[cfg(test)]
mod tests {
    use super::*;
    fn tokens(value: &str) -> Vec<String> {
        let mut result = Vec::new();
        let mut rest = value;
        while let Some(start) = rest.find('{') {
            rest = &rest[start + 1..];
            let end = rest.find('}').expect("closed placeholder");
            result.push(rest[..end].to_owned());
            rest = &rest[end + 1..];
        }
        result.sort();
        result
    }
    #[test]
    fn catalogs_are_complete_and_preserve_placeholders() {
        let zh = catalog(Locale::TraditionalChinese);
        let en = catalog(Locale::English);
        assert_eq!(zh.keys().collect::<Vec<_>>(), en.keys().collect::<Vec<_>>());
        for key in zh.keys() {
            assert!(
                key.is_ascii()
                    && key
                        .chars()
                        .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_')),
                "invalid message ID: {key}"
            );
        }
        for (key, value) in en {
            assert!(!value.trim().is_empty(), "{key}");
            assert_eq!(tokens(&zh[key]), tokens(value), "{key}");
            if !key.starts_with("ui.") && !key.starts_with("auth.") {
                assert_eq!(tokens(key), tokens(value), "{key}");
            }
        }
    }
    #[test]
    fn values_are_not_recursively_interpolated() {
        assert_eq!(
            format(
                Locale::English,
                "ui.workspace_local_folder.348f04d6",
                &[("n", "{model} <script>".into())]
            ),
            "Workspace: local folder \"{model} <script>\""
        );
        assert_eq!(
            format(
                Locale::English,
                "ui.copy_code.4244da4e",
                &[("0", "2".into())]
            ),
            "Copy code 2"
        );
    }
    #[test]
    fn browser_locale_is_taiwan_only() {
        for code in ["zh-TW", "ZH-tw"] {
            assert_eq!(Locale::from_browser_language(Some(code)), Locale::TraditionalChinese);
        }
        for code in [None, Some(""), Some("zh"), Some("zh-Hant"), Some("zh-HK"),
                     Some("zh-CN"), Some("en-US"), Some("ja-JP"), Some("zh-TW-x-custom")] {
            assert_eq!(Locale::from_browser_language(code), Locale::English);
        }
    }
    #[test]
    fn locales_reject_unknown_codes_and_default_for_legacy_preferences() {
        assert_eq!(serde_json::to_string(&Locale::English).unwrap(), "\"en\"");
        assert!(serde_json::from_str::<Locale>("\"fr\"").is_err());
        assert_eq!(text(Locale::English, "user text {n}"), "user text {n}");
        assert_eq!(Locale::default().code(), "zh-Hant");
    }
}
