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

pub const HELP: &str = "/export 匯出目前對話為加密檔（同一 vault 才能開啟）\n/import 工作區路徑：匯入加密檔或 Goose JSON 為新對話（純文字紀錄）\n/clear 清除目前對話\n/context 查看上下文預算估算\n/compact 摘要上下文（會呼叫模型）\n/mode [auto|approve|smart|review|chat] 查看或切換權限\n/worker [模型|inherit] [none|minimal|low|medium|high|xhigh] 查看或切換子代理模型\n/model [模型] [none|minimal|low|medium|high|xhigh] 查看或切換模型與推理強度\n/plan 需求：只產生計畫\n/recipe 路徑 [參數 JSON]\n/skill 名稱 [需求]\n/skills [名稱…] 列出或載入技能\n/prompts [--extension server] 列出 MCP prompts\n/prompt server/name [--info | key=value ... | JSON] 執行 MCP prompt\n/optimize [list | enable 草稿名] 復盤過去對話，歸類重複流程並產生待審 recipe 草稿；enable 核准啟用\n// 送出以 / 開頭的普通訊息";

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
            Err(format!("{name} 不接受參數"))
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
                    .ok_or("用法：/context [40–95|summary]")?)
            })
        }
        "/checkpoint" => {
            empty()?;
            Command::Checkpoint
        }
        "/pin" | "/unpin" => {
            let index = if rest.is_empty() { None } else {
                Some(rest.parse::<usize>().ok().filter(|index| *index > 0)
                    .ok_or("用法：/pin [使用者訊息編號] 或 /unpin [使用者訊息編號]")?)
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
            _ => return Err("用法：/mode [auto|approve|smart|review|chat]".into()),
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
                return Err("用法：/worker [模型|inherit] [none|minimal|low|medium|high|xhigh] 查看或切換子代理模型\n/model [模型] [none|minimal|low|medium|high|xhigh]".into());
            }
            if text.starts_with("/worker") {
                Command::Worker { name, effort }
            } else {
                Command::Model { name, effort }
            }
        }
        "/plan" | "/recipe" | "/skill" | "/prompt" if rest.is_empty() => {
            return Err(format!("{name} 需要參數；輸入 /help 查看用法"));
        }
        "/plan" => Command::Plan(rest),
        "/recipe" => Command::Recipe(rest),
        "/skill" => Command::Skill(rest),
        "/skills" => Command::Skills(rest),
        "/prompts" => Command::Prompts(rest),
        "/prompt" => Command::Prompt(rest),
        "/optimize" => Command::Optimize(rest),
        _ => {
            return Err(format!(
                "未知指令 {name}；輸入 /help 查看指令，或以 // 傳送普通訊息"
            ));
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
