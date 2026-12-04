//! Goose compaction, retaining visible history while hiding old messages from inference.
use goose_provider_types::{
    base::Provider,
    conversation::{message::Message, token_usage::ProviderUsage},
    model::ModelConfig,
};
use std::sync::Arc;

/// Conservative byte upper bound; does not claim an exact tokenizer count.
pub fn estimate(messages: &[Message]) -> usize {
    messages
        .iter()
        .filter(|m| m.is_agent_visible())
        .map(|m| serde_json::to_vec(m).map_or(0, |v| v.len()))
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
    let kickoff = messages
        .iter()
        .rposition(|m| {
            m.is_agent_visible()
                && m.role == rmcp::model::Role::User
                && !m.is_tool_response()
                && !m.is_turn_context()
        })
        .unwrap_or(messages.len());
    let prefix: Vec<_> = visible
        .iter()
        .filter(|(i, _)| *i < kickoff)
        .map(|(i, _)| *i)
        .collect();
    let selected: Vec<usize> = if !manual && prefix.len() >= 2 {
        prefix
    } else {
        visible.iter().map(|(i, _)| *i).collect()
    };
    let input: Vec<Message> = selected.iter().map(|i| messages[*i].clone()).collect();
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
    summary.message.id = Some(uuid::Uuid::new_v4().to_string());
    summary.message.metadata.user_visible = false;
    summary.message.metadata.agent_visible = true;
    summary
        .message
        .metadata
        .set_operation_note("compaction", "summary", serde_json::json!(true));
    let last = *selected.last().unwrap();
    let mut output = Vec::with_capacity(messages.len() + 1);
    for (i, message) in messages.iter().enumerate() {
        let mut message = message.clone();
        if selected.binary_search(&i).is_ok() {
            message.metadata.agent_visible = false;
        }
        output.push(message);
        if i == last {
            output.push(summary.message.clone());
        }
    }
    if estimate(&output) >= estimate(messages) {
        anyhow::bail!("摘要未縮小上下文，原紀錄保留");
    }
    Ok(Some((output, summary.usage)))
}
