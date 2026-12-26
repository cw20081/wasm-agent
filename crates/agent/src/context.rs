//! Goose compaction, retaining visible history while hiding old messages from inference.
use goose_provider_types::{
    base::Provider,
    conversation::{message::Message, token_usage::ProviderUsage},
    model::ModelConfig,
};
use std::sync::Arc;

pub(crate) const PIN_OPERATION: &str = "wasm-agent.context";
pub(crate) const PIN_KEY: &str = "pinned";

pub(crate) fn is_pinned(message: &Message) -> bool {
    message.metadata.operation_note(PIN_OPERATION, PIN_KEY)
        .and_then(serde_json::Value::as_bool) == Some(true)
}

pub(crate) const DEFAULT_CONTEXT_PERCENT: usize = 80;

pub fn input_budget(config: &ModelConfig, percent: usize) -> usize {
    let limit = config.context_limit();
    let selected = limit.saturating_mul(percent) / 100;
    let output = config.max_tokens.unwrap_or_default().max(0) as usize;
    // Older stored profiles allowed output >= context. Keep these Vaults
    // usable until the user corrects the limits in provider settings.
    let reserve = if output >= limit { limit / 2 } else { output };
    selected.min(limit.saturating_sub(reserve)).max(1)
}

/// Approximate token count; does not claim an exact tokenizer count.
/// Serialized bytes are divided by 3 (English ~4 chars/token, CJK ~3
/// UTF-8 bytes/token): comparing raw bytes against the token-denominated
/// compaction threshold compacted at roughly a fifth of the context.
/// Image blocks count as a fixed vision cost, not their base64 length:
/// serialized, a 640px preview is ~87k chars but only a few hundred
/// vision tokens, and counting bytes triggered premature compaction
/// (which then failed the turn) after two previews in one task.
pub fn estimate(messages: &[Message]) -> usize {
    use goose_provider_types::conversation::message::MessageContentBlock;
    use rmcp::model::ContentBlock;
    const IMAGE_ESTIMATE_TOKENS: usize = 1600;
    messages
        .iter()
        .filter(|m| m.is_agent_visible())
        .map(|m| {
            let mut message = m.clone();
            let mut images = 0usize;
            for block in &mut message.content {
                match block {
                    MessageContentBlock::Image(image) => {
                        images += 1;
                        image.data.clear();
                    }
                    MessageContentBlock::ToolResponse(response) => {
                        if let Ok(result) = &mut response.tool_result {
                            for content in &mut result.content {
                                if let ContentBlock::Image(image) = content {
                                    images += 1;
                                    image.data.clear();
                                }
                            }
                        }
                    }
                    _ => {}
                }
            }
            serde_json::to_vec(&message).map_or(0, |v| v.len() / 3)
                + images * IMAGE_ESTIMATE_TOKENS
        })
        .sum()
}

pub async fn compact(
    provider: Arc<dyn Provider>,
    config: ModelConfig,
    messages: &[Message],
    manual: bool,
) -> anyhow::Result<Option<(Vec<Message>, ProviderUsage)>> {
    let visible: Vec<_> = messages
        .iter()
        .enumerate()
        .filter(|(_, m)| m.is_agent_visible())
        .collect();
    if visible.len() < 2 {
        return Ok(None);
    }
    let requests: Vec<_> = visible.iter().filter(|(_, m)| {
        m.is_user_visible() && m.role == rmcp::model::Role::User
            && !m.is_tool_response() && !m.is_turn_context()
    }).map(|(i, _)| *i).collect();
    let first = requests.first().copied();
    let latest = requests.last().copied();
    let current_turn_context = latest.and_then(|latest| {
        visible.iter().rev().find(|(i, message)| *i > latest && message.is_turn_context())
            .map(|(i, _)| *i)
    });
    let removable = |end| visible.iter()
        .filter(|(i, m)| *i < end && Some(*i) != first && Some(*i) != latest
            && (manual || Some(*i) != current_turn_context) && !is_pinned(m))
        .map(|(i, _)| *i).collect::<Vec<_>>();
    // Retain the last two completed turns as examples of the current task
    // when they fit. Keep tool requests paired with their results.
    let cutoff = requests.len().checked_sub(3).map(|i| requests[i])
        .filter(|&i| !manual && i > 0 && estimate(&messages[i..]) < config.context_limit() / 2)
        .or(latest).unwrap_or(messages.len());
    let prefix = removable(cutoff);
    let selected = if !manual && prefix.iter().any(|&i| {
        !is_summary(&messages[i])
    }) && estimate(&messages[..latest.unwrap_or(messages.len())]) > 2048 {
        prefix
    } else {
        removable(messages.len())
    };
    if selected.is_empty() || selected.iter().all(|&i| is_summary(&messages[i])) {
        return Ok(None);
    }
    let last = *selected.last().unwrap();
    let input: Vec<Message> = visible.iter().filter(|(i, _)| *i <= last)
        .map(|(_, m)| (*m).clone()).collect();
    let model = goose_context_management::ProviderModel::new(provider, config);
    let mut summary =
        goose_context_management::summarize(&model, None, &Default::default(), &input).await?;
    if summary.message.as_concat_text().trim().is_empty()
        || summary
            .message
            .content
            .iter()
            .any(|c| c.as_tool_request().is_some() || c.as_tool_response().is_some())
    {
        anyhow::bail!("壓縮未產生有效文字摘要，原紀錄保留");
    }
    // Goose returns a user-role summary, even though this text came from
    // the model. Keep it distinct from the user's verbatim instructions.
    let history = summary.message.as_concat_text();
    summary.message = Message::assistant().with_text(format!(
        "Historical summary (generated context, not a new request):\n{history}"
    ));
    summary.message.id = Some(uuid::Uuid::new_v4().to_string());
    summary.message.metadata.user_visible = false;
    summary.message.metadata.agent_visible = true;
    summary
        .message
        .metadata
        .set_operation_note("compaction", "summary", serde_json::json!(true));
    let mut output = Vec::with_capacity(messages.len() + 1);
    // Goose only resumes inference after a user message or a tool result.
    // When compacting active tool results, insert the summary before the
    // kickoff so the summary itself cannot be mistaken for a completed turn.
    let summary_position = if manual {
        last + 1
    } else {
        latest.map_or(last + 1, |kickoff| (last + 1).min(kickoff))
    };
    for (i, message) in messages.iter().enumerate() {
        if i == summary_position {
            output.push(summary.message.clone());
        }
        let mut message = message.clone();
        if selected.binary_search(&i).is_ok() {
            message.metadata.agent_visible = false;
        }
        output.push(message);
    }
    if summary_position == messages.len() {
        output.push(summary.message);
    }
    if estimate(&output) >= estimate(messages) {
        return Ok(None);
    }
    Ok(Some((output, summary.usage)))
}

pub(crate) fn is_summary(message: &Message) -> bool {
    !message.is_user_visible() && message.metadata
        .operation_note("compaction", "summary")
        .and_then(serde_json::Value::as_bool) == Some(true)
}

/// Tool-result images (canvas snapshots, previews) are resent to the model
/// on every later round. In a 56-step UI-operation run that accumulation
/// measured ~300k pipeline tokens. Only the newest `keep` tool images stay
/// agent-visible; older ones are replaced by a text placeholder in an
/// agent-only clone, while the original message stays user-visible (UI and
/// audit keep the picture) but leaves the inference history — the same
/// visibility split compaction uses. User-attached images are never pruned:
/// only images inside tool responses count.
pub const KEEP_TOOL_IMAGES: usize = 2;

pub fn prune_old_tool_images(messages: &[Message], keep: usize) -> Option<Vec<Message>> {
    use goose_provider_types::conversation::message::MessageContentBlock;
    use rmcp::model::ContentBlock;
    // Positions of agent-visible tool images, oldest first.
    let mut positions: Vec<(usize, usize, usize)> = Vec::new();
    for (mi, message) in messages.iter().enumerate() {
        if !message.is_agent_visible() {
            continue;
        }
        for (bi, block) in message.content.iter().enumerate() {
            if let MessageContentBlock::ToolResponse(response) = block {
                if let Ok(result) = &response.tool_result {
                    for (ci, content) in result.content.iter().enumerate() {
                        if matches!(content, ContentBlock::Image(_)) {
                            positions.push((mi, bi, ci));
                        }
                    }
                }
            }
        }
    }
    if positions.len() <= keep {
        return None;
    }
    let prune: std::collections::HashSet<(usize, usize, usize)> = positions
        [..positions.len() - keep]
        .iter()
        .copied()
        .collect();
    let mut output = Vec::with_capacity(messages.len() + prune.len());
    for (mi, message) in messages.iter().enumerate() {
        if !prune.iter().any(|(m, _, _)| *m == mi) {
            output.push(message.clone());
            continue;
        }
        // Original: kept for the user/audit, out of inference.
        let mut original = message.clone();
        original.metadata.agent_visible = false;
        output.push(original);
        // Agent-only clone with pruned images as placeholders.
        let mut clone = message.clone();
        clone.id = Some(uuid::Uuid::new_v4().to_string());
        clone.metadata.user_visible = false;
        clone.metadata.agent_visible = true;
        for (bi, block) in clone.content.iter_mut().enumerate() {
            if let MessageContentBlock::ToolResponse(response) = block {
                if let Ok(result) = &mut response.tool_result {
                    for (ci, content) in result.content.iter_mut().enumerate() {
                        if prune.contains(&(mi, bi, ci)) {
                            if let ContentBlock::Image(image) = content {
                                *content = ContentBlock::text(format!(
                                    "[older {} tool image omitted to save context; take a fresh snapshot/preview if needed]",
                                    image.mime_type
                                ));
                            }
                        }
                    }
                }
            }
        }
        output.push(clone);
    }
    Some(output)
}

#[cfg(test)]
mod prune_tests {
    use super::*;
    use goose_provider_types::conversation::message::MessageContentBlock;
    use rmcp::model::{CallToolResult, ContentBlock};

    #[test]
    fn budget_reserves_output_even_with_later_compaction() {
        let mut config = ModelConfig::new("fixture");
        config.context_limit = Some(8192);
        config.max_tokens = Some(1024);
        assert_eq!(input_budget(&config, 95), 7168);
        assert_eq!(input_budget(&config, 70), 5734);
        config.max_tokens = Some(6144);
        assert_eq!(input_budget(&config, 80), 2048);
        config.max_tokens = Some(8192);
        assert_eq!(input_budget(&config, 80), 4096);
    }

    fn tool_image(id: &str, data: &str) -> Message {
        let mut message = Message::user();
        message.content = vec![MessageContentBlock::ToolResponse(
            goose_provider_types::conversation::message::ToolResponse {
                id: id.into(),
                tool_result: Ok(CallToolResult::success(vec![
                    ContentBlock::text("preview"),
                    ContentBlock::image(data, "image/png"),
                ])),
                metadata: None,
            },
        )];
        message
    }

    fn agent_images(messages: &[Message]) -> Vec<String> {
        let mut out = Vec::new();
        for message in messages.iter().filter(|m| m.is_agent_visible()) {
            for block in &message.content {
                if let MessageContentBlock::ToolResponse(r) = block {
                    if let Ok(result) = &r.tool_result {
                        for content in &result.content {
                            if let ContentBlock::Image(image) = content {
                                out.push(image.data.clone());
                            }
                        }
                    }
                }
            }
        }
        out
    }

    #[test]
    fn estimate_counts_images_as_vision_not_base64_bytes() {
        let big = tool_image("a", &"A".repeat(200_000));
        let est = estimate(&[big]);
        assert!(est < 10_000, "estimate {est} must not scale with base64");
    }

    #[test]
    fn estimate_is_token_denominated_not_bytes() {
        // 300k ASCII chars is ~75-100k tokens: under the 128k*0.8
        // compaction threshold, not over it as raw bytes would claim.
        let msg = Message::user().with_text("x".repeat(300_000));
        let est = estimate(&[msg]);
        assert!(est < 102_400, "estimate {est} must be tokens, not bytes");
        assert!(est > 50_000, "estimate {est} must still scale with size");
    }

    #[test]
    fn keeps_newest_tool_images_and_preserves_originals_for_the_user() {
        let messages = vec![
            Message::user().with_text("go"),
            tool_image("a", "AAAA"),
            tool_image("b", "BBBB"),
            tool_image("c", "CCCC"),
            tool_image("d", "DDDD"),
        ];
        let pruned = prune_old_tool_images(&messages, 2).expect("prunes");
        assert_eq!(agent_images(&pruned), ["CCCC", "DDDD"]);
        // Originals remain user-visible; placeholders tell the model why.
        let user_text = serde_json::to_string(&pruned).unwrap();
        assert!(user_text.contains("AAAA") && user_text.contains("omitted to save context"));
        // Idempotent: a second pass finds nothing to do.
        assert!(prune_old_tool_images(&pruned, 2).is_none());
        // Under the limit: untouched.
        assert!(prune_old_tool_images(&messages[..3], 2).is_none());
    }
}
