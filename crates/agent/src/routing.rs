//! Deterministic task category for cross-provider model routing.
//! Attachments are media; plan/research/code/long work is high-end;
//! short simple asks are low-end; everything else is text. The user's
//! route table decides whether a category actually switches provider.

pub fn classify_task(text: &str, plan: bool, attachments: bool) -> &'static str {
    if attachments {
        return "media";
    }
    let lower = text.to_ascii_lowercase();
    let high = plan
        || text.chars().count() > 1500
        || [
            "研究",
            "分析",
            "報告",
            "程式",
            "架構",
            "設計",
            "除錯",
            "規劃",
            "research",
            "analyze",
            "analyse",
            "report",
            "architecture",
            "debug",
            "implement",
        ]
        .iter()
        .any(|word| lower.contains(word));
    if high {
        return "high";
    }
    let low = text.chars().count() <= 60
        || ["翻譯", "摘要", "整理", "改寫", "translate", "summarize", "summarise"]
            .iter()
            .any(|word| lower.contains(word));
    if low {
        return "low";
    }
    "text"
}

#[cfg(test)]
mod tests {
    use super::classify_task;

    #[test]
    fn fresh_case_rounds_classify_as_expected() {
        // Round 1: everyday asks.
        let cases: &[(&str, bool, bool, &str)] = &[
            ("hi", false, false, "low"),
            ("今天天氣如何", false, false, "low"),
            ("幫我翻譯這段英文成繁體中文，謝謝", false, false, "low"),
            ("summarize this meeting note for me please", false, false, "low"),
            ("研究半導體產業鏈的競爭格局並寫一份報告", false, false, "high"),
            ("debug this failing Rust test and explain the root cause", false, false, "high"),
            ("設計一個分散式架構來處理百萬級請求", false, false, "high"),
            ("看看這張照片裡有什麼", false, true, "media"),
            ("transcribe this audio file", false, true, "media"),
            ("我想聊聊最近的工作狀況，順便問問你對遠端工作的看法是什麼樣的呢，因為我們團隊正在考慮要不要全面改成遠端，我想聽聽不同的觀點", false, false, "text"),
            // Round 2: unseen phrasings.
            ("analyse the quarterly churn numbers in depth", false, false, "high"),
            ("implement a retry queue with backoff", false, false, "high"),
            ("把這份文件整理成條列式重點就好", false, false, "low"),
            ("rewrite this email more politely", false, false, "low"),
            ("這支影片的重點是什麼", false, true, "media"),
            ("plan the migration", true, false, "high"),
            ("ok thanks", false, false, "low"),
            ("我們上次聊到哪裡了？我想接著那個話題繼續討論下去，把還沒講完的部分補齊，另外也想知道你對後續安排有什麼建議可以參考，讓我回去跟團隊討論的時候有個依據", false, false, "text"),
            ("寫一支程式把 CSV 轉成 JSON 並處理邊界情況", false, false, "high"),
            ("報告一下進度", false, false, "high"),
        ];
        for (text, plan, attachments, expected) in cases {
            assert_eq!(
                classify_task(text, *plan, *attachments),
                *expected,
                "case: {text}"
            );
        }
        // Long text is high-end even without keywords.
        assert_eq!(classify_task(&"a ".repeat(900), false, false), "high");
    }
}
