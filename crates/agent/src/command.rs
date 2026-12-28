//! Parse commands before any user input reaches inference. `//` escapes a literal slash.
use crate::GooseMode;

#[derive(Debug, PartialEq)]
pub enum Command<'a> {
    Message(&'a str),
    Help,
    Clear,
    Compact,
    Context(Option<usize>),
    ContextSummary,
    Checkpoint,
    PinRequest { index: Option<usize>, pinned: bool },
    Mode(Option<GooseMode>),
    ReviewMode,
    Model {
        name: Option<&'a str>,
        effort: Option<&'a str>,
    },
    Worker {
        name: Option<&'a str>,
        effort: Option<&'a str>,
    },
    Export,
    Import(&'a str),
    Plan(&'a str),
    Recipe(&'a str),
    Skill(&'a str),
    Skills(&'a str),
    Prompts(&'a str),
    Prompt(&'a str),
    Optimize(&'a str),
}

pub const BUILTINS: &[(&str, &str)] = &[
    ("/help", ""),
    ("/?", ""),
    ("/clear", ""),
    ("/compact", ""),
    ("/context", ""),
    ("/checkpoint", ""),
    ("/pin", ""),
    ("/unpin", ""),
    ("/mode", " "),
    ("/model", " "),
    ("/worker", " "),
    ("/plan", " "),
    ("/recipe", " "),
    ("/skill", " "),
    ("/skills", ""),
    ("/prompts", ""),
    ("/prompt", " "),
    ("/export", ""),
    ("/import", " "),
    ("/optimize", " "),
];
pub const SHORTCUTS_FILE: &str = ".goose/slash-commands.yaml";

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
struct ShortcutConfig {
    slash_commands: Vec<Shortcut>,
}
#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Shortcut {
    pub command: String,
    pub recipe_path: String,
}

pub fn shortcuts(content: &str) -> Result<Vec<Shortcut>, String> {
    if content.len() > 32 * 1024 {
        return Err("Slash configuration exceeds 32 KiB".into());
    }
    let mut config: ShortcutConfig = serde_yaml::from_str(content).map_err(|e| e.to_string())?;
    let mut seen = std::collections::HashSet::new();
    for entry in &mut config.slash_commands {
        entry.command.make_ascii_lowercase();
        let command = format!("/{}", entry.command);
        if !crate::skills::valid_name(&entry.command)
            || BUILTINS.iter().any(|(name, _)| *name == command)
            || [
                "builtin",
                "extension",
                "prompt",
                "prompts",
                "exit",
                "quit",
                "r",
                "t",
            ]
            .contains(&entry.command.as_str())
            || !seen.insert(entry.command.clone())
        {
            return Err(format!("Invalid or duplicate slash command: {command}"));
        }
        if crate::clean_path(&entry.recipe_path)? != entry.recipe_path
            || entry.recipe_path.is_empty()
        {
            return Err("A workspace-relative recipe_path is required".into());
        }
    }
    Ok(config.slash_commands)
}

pub async fn workspace_shortcuts(fs: &dyn crate::Fs) -> Result<Vec<Shortcut>, String> {
    fs.read(SHORTCUTS_FILE)
        .await?
        .map(|s| shortcuts(&s))
        .transpose()
        .map(Option::unwrap_or_default)
}

/// Plain-language description key per builtin command; the UI renders
/// it in the current locale next to the command name.
pub fn description_key(name: &str) -> &'static str {
    match name {
        "/help" | "/?" => "ui.command.help",
        "/clear" => "ui.command.clear",
        "/compact" => "ui.command.compact",
        "/context" => "ui.command.context",
        "/checkpoint" => "ui.command.checkpoint",
        "/pin" => "ui.command.pin",
        "/unpin" => "ui.command.unpin",
        "/mode" => "ui.command.mode",
        "/model" => "ui.command.model",
        "/worker" => "ui.command.worker",
        "/plan" => "ui.command.plan",
        "/recipe" => "ui.command.recipe",
        "/skill" => "ui.command.skill",
        "/skills" => "ui.command.skills",
        "/prompts" => "ui.command.prompts",
        "/prompt" => "ui.command.prompt",
        "/export" => "ui.command.export",
        "/import" => "ui.command.import",
        "/optimize" => "ui.command.optimize",
        _ => "",
    }
}

pub fn help_text() -> String {
    let mut lines: Vec<String> = BUILTINS
        .iter()
        .map(|(name, _)| format!("{name} {}", ui_i18n::t(description_key(name))))
        .collect();
    lines.push(format!("// {}", ui_i18n::t("ui.command.slash_escape")));
    lines.join("
")
}

pub fn parse(text: &str) -> Result<Command<'_>, String> {
    let text = text.trim();
    if text.starts_with("//") {
        return Ok(Command::Message(&text[1..]));
    }
    if !text.starts_with('/') {
        return Ok(Command::Message(text));
    }
    let (name, rest) = text.split_once(char::is_whitespace).unwrap_or((text, ""));
    let rest = rest.trim();
    let empty = || {
        if rest.is_empty() {
            Ok(())
        } else {
            Err(ui_i18n::f("ui.command.no_args", &[("name", name.into())]))
        }
    };
    Ok(match name {
        "/export" => {
            empty()?;
            Command::Export
        }
        "/import" if !rest.is_empty() => Command::Import(rest),
        "/help" | "/?" => {
            empty()?;
            Command::Help
        }
        "/clear" => {
            empty()?;
            Command::Clear
        }
        "/compact" => {
            empty()?;
            Command::Compact
        }
        "/context" if rest == "summary" => Command::ContextSummary,
        "/context" => {
            Command::Context(if rest.is_empty(){None}else{
                Some(rest.parse::<usize>().ok().filter(|p|(40..=95).contains(p))
                    .ok_or_else(|| ui_i18n::t("ui.command.usage_context").to_owned())?)
            })
        }
        "/checkpoint" => {
            empty()?;
            Command::Checkpoint
        }
        "/pin" | "/unpin" => {
            let index = if rest.is_empty() { None } else {
                Some(rest.parse::<usize>().ok().filter(|index| *index > 0)
                    .ok_or_else(|| ui_i18n::t("ui.command.usage_pin").to_owned())?)
            };
            Command::PinRequest { index, pinned: name == "/pin" }
        }
        "/mode" if rest=="review" => Command::ReviewMode,
        "/mode" => Command::Mode(match rest {
            "" => None,
            "auto" => Some(GooseMode::Auto),
            "approve" => Some(GooseMode::Approve),
            "smart" | "smart_approve" => Some(GooseMode::SmartApprove),
            "chat" => Some(GooseMode::Chat),
            _ => return Err(ui_i18n::t("ui.command.usage_mode").into()),
        }),
        "/model" | "/worker" => {
            let mut words = rest.split_whitespace();
            let name = words.next();
            let effort = words.next();
            if words.next().is_some()
                || effort.is_some_and(|e| {
                    !["none", "minimal", "low", "medium", "high", "xhigh"].contains(&e)
                })
            {
                return Err(ui_i18n::t("ui.command.usage_model").into());
            }
            if text.starts_with("/worker") {
                Command::Worker { name, effort }
            } else {
                Command::Model { name, effort }
            }
        }
        "/plan" | "/recipe" | "/skill" | "/prompt" if rest.is_empty() => {
            return Err(ui_i18n::f("ui.command.needs_args", &[("name", name.into())]));
        }
        "/plan" => Command::Plan(rest),
        "/recipe" => Command::Recipe(rest),
        "/skill" => Command::Skill(rest),
        "/skills" => Command::Skills(rest),
        "/prompts" => Command::Prompts(rest),
        "/prompt" => Command::Prompt(rest),
        "/optimize" => Command::Optimize(rest),
        _ => {
            return Err(ui_i18n::f("ui.command.unknown", &[("name", name.into())]));
        }
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn commands_are_explicit_and_escape_preserves_unicode() {
        assert_eq!(parse("//中文 /x").unwrap(), Command::Message("/中文 /x"));
        assert_eq!(
            parse(" /plan\n中文計畫 ").unwrap(),
            Command::Plan("中文計畫")
        );
        assert_eq!(
            parse("/mode smart").unwrap(),
            Command::Mode(Some(GooseMode::SmartApprove))
        );
        for s in [
            "/unknown",
            "/clear now",
            "/mode bogus",
            "/model m bogus",
            "/plan",
        ] {
            assert!(parse(s).is_err(), "{s}");
        }
    }
}
