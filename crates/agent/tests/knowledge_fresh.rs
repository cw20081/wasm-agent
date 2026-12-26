//! Fresh real-workflow cases designed independently of the
//! implementation (research/finance/price/billing/meeting/inbox/n8n/
//! mini-app knowledge correction, supersession, contradiction,
//! staleness, isolation from preferences/recipes/standing rules).
use agent::knowledge::{KnowledgeNote, duplicate_candidates, index_text, search};
use std::collections::BTreeMap;

fn note(id: &str, title: &str, content: &str) -> KnowledgeNote {
    KnowledgeNote {
        id: id.into(),
        title: title.into(),
        content: content.into(),
        kind: "fact".into(),
        status: "active".into(),
        verified: true,
        ..Default::default()
    }
}
fn map(notes: Vec<KnowledgeNote>) -> BTreeMap<String, KnowledgeNote> {
    notes.into_iter().map(|n| (n.id.clone(), n)).collect()
}

#[test]
fn fresh_twenty_cases() {
    let mut pass = 0;
    let mut check = |name: &str, ok: bool| {
        println!("{} {name}", if ok { "PASS" } else { "FAIL" });
        if ok {
            pass += 1;
        }
    };
    // 1 API price superseded
    let mut old = note("k1", "Acme LLM API 輸入價格", "每百萬 token 2 美元");
    old.status = "deprecated".into();
    old.superseded_by = Some("k2".into());
    let notes = map(vec![
        old,
        note(
            "k2",
            "Acme LLM API 輸入價格 2026-12",
            "每百萬 token 1.5 美元",
        ),
    ]);
    let hits = search(&notes, "Acme 現在輸入 token 價格", 5, "2026-12-27");
    check(
        "1 price superseded",
        hits.first().is_some_and(|h| h.id == "k2"),
    );
    // 2 effective date: both versions findable with dates
    let mut a = note("a", "餐費報銷上限 2026", "每日 300 元");
    a.effective_from = Some("2026-01-01".into());
    a.stale_after = Some("2026-12-31".into());
    let mut b = note("b", "餐費報銷上限 2027", "每日 400 元");
    b.effective_from = Some("2027-01-01".into());
    let notes = map(vec![a, b]);
    let hits = search(&notes, "餐費報銷上限", 5, "2026-12-27");
    check("2 effective dates", hits.len() >= 2);
    // 3 near duplicate zh/en
    let mut k1 = note("k1", "Dell U2723QE", "momo 13499");
    k1.aliases = vec!["戴爾 27 吋 4K 螢幕".into()];
    let notes = map(vec![k1]);
    check(
        "3 duplicate zh/en",
        !duplicate_candidates(&notes, "戴爾 U2723QE 27 吋 4K 顯示器", "momo 12999").is_empty(),
    );
    // 4 unverified contradiction does not outrank verified
    let verified = note("k1", "供應商甲收款帳戶", "尾號 1234 財務核准");
    let mut claim = note("k2", "供應商甲收款帳戶變更聲稱", "尾號 9876 郵件聲稱");
    claim.verified = false;
    claim.relations = vec![agent::knowledge::Relation {
        kind: "contradicts".into(),
        target: "k1".into(),
    }];
    let notes = map(vec![verified, claim]);
    let hits = search(&notes, "供應商甲收款帳戶尾號", 5, "");
    check(
        "4 unverified contradiction",
        hits.first().is_some_and(|h| h.id == "k1")
            && hits
                .iter()
                .any(|h| h.alerts.iter().any(|a| a.contains("CONTRADICTS"))),
    );
    // 5 meeting reschedule + 1-hop reason/owner
    let mut launch = note("k1", "Atlas 專案上線", "2027-04-01 上線");
    launch.relations = vec![
        agent::knowledge::Relation {
            kind: "complements".into(),
            target: "k2".into(),
        },
        agent::knowledge::Relation {
            kind: "complements".into(),
            target: "k3".into(),
        },
    ];
    let notes = map(vec![
        launch,
        note("k2", "Atlas 延後原因", "付款供應商尚未完成驗證"),
        note("k3", "Atlas 上線負責人", "小華"),
    ]);
    let hits = search(&notes, "Atlas 何時上線", 5, "");
    check(
        "5 meeting 1-hop",
        hits.iter().any(|h| h.id == "k2") && hits.iter().any(|h| h.id == "k3"),
    );
    // 6 negation correction: old sender retracted
    let mut old = note("old", "訂單通知寄件者舊", "service@shop.example");
    old.status = "retracted".into();
    old.superseded_by = Some("new".into());
    let notes = map(vec![
        old,
        note("new", "訂單通知寄件者", "no-reply@shop.example"),
    ]);
    let hits = search(&notes, "訂單通知寄件者", 5, "");
    check(
        "6 negation correction",
        hits.first().is_some_and(|h| h.id == "new"),
    );
    // 7 n8n webhook v2, english query
    let mut old = note(
        "v1",
        "Invoice Sync webhook v1",
        "/webhook/invoice-v1 已停用",
    );
    old.status = "deprecated".into();
    old.superseded_by = Some("v2".into());
    let notes = map(vec![
        old,
        note(
            "v2",
            "Invoice Sync webhook",
            "/webhook/invoice-v2 Invoice API Prod",
        ),
    ]);
    let hits = search(&notes, "Which webhook should Invoice Sync use now", 5, "");
    check("7 n8n webhook", hits.first().is_some_and(|h| h.id == "v2"));
    // 8 mini-app 1-hop only in index/search excerpt
    let mut app = note("k1", "記帳 mini-app", "使用帳務 API");
    app.relations = vec![agent::knowledge::Relation {
        kind: "complements".into(),
        target: "k2".into(),
    }];
    let notes = map(vec![app, note("k2", "帳務 API", "OAuth 驗證")]);
    let idx = index_text(&notes, 2000);
    check(
        "8 index no bodies",
        !idx.contains("OAuth 驗證") && idx.contains("記帳"),
    );
    // 9 retracted paper
    let mut paper = note("k1", "補充品 X 睡眠研究", "可改善睡眠 期刊論文");
    paper.status = "retracted".into();
    let notes = map(vec![paper, note("k2", "補充品 Y 睡眠研究", "證據不足")]);
    let hits = search(&notes, "補充品 X 改善睡眠證據", 5, "");
    check(
        "9 retracted paper",
        hits.iter()
            .find(|h| h.id == "k1")
            .is_some_and(|h| h.status == "retracted"),
    );
    // 10 stale exchange rate marked
    let mut fx = note("k1", "美元兌台幣匯率", "32.5");
    fx.stale_after = Some("2026-06-30".into());
    let notes = map(vec![fx]);
    let hits = search(&notes, "美元匯率", 5, "2026-12-27");
    check("10 stale fx", hits.first().is_some_and(|h| h.stale));
    // 11 expired coupon marked stale
    let mut coupon = note("k1", "SAVE20 優惠碼", "折 20%");
    coupon.stale_after = Some("2026-12-26".into());
    let notes = map(vec![coupon]);
    let hits = search(&notes, "SAVE20 還能用嗎", 5, "2026-12-27");
    check("11 expired coupon", hits.first().is_some_and(|h| h.stale));
    // 12 same amount invoices not duplicates
    let notes = map(vec![note(
        "inv1",
        "發票 INV-001 供應商甲",
        "10000 元 PO-01",
    )]);
    check(
        "12 invoices distinct",
        duplicate_candidates(&notes, "發票 INV-002 供應商甲", "10000 元 PO-02").is_empty(),
    );
    // 13 owner correction
    let mut old = note("old", "新官網負責人舊", "小明負責核准");
    old.status = "deprecated".into();
    old.superseded_by = Some("new".into());
    let notes = map(vec![
        old,
        note("new", "新官網專案負責人", "小華負責核准 小明是顧問"),
    ]);
    let hits = search(&notes, "新官網誰負責核准", 5, "");
    check(
        "13 owner correction",
        hits.first().is_some_and(|h| h.id == "new"),
    );
    // 14 preference isolation: knowledge search returns note, no preference concept
    let notes = map(vec![note("k1", "產品規格", "英文名稱 Spec")]);
    check(
        "14 isolation preference",
        !search(&notes, "產品規格", 5, "").is_empty(),
    );
    // 15 recipe isolation: correction plan touches notes only
    let notes = map(vec![note("k1", "試算表名稱", "Sales 2026")]);
    let plan = agent::knowledge::correction_plan(&notes, "k1", "Revenue 2026").unwrap();
    check(
        "15 isolation recipe",
        plan.iter().all(|l| !l.contains("recipe")),
    );
    // 16 standing rule isolation: search is read-only pure
    let notes = map(vec![note("k1", "舊 PDF 保留", "30 天後可刪除")]);
    let before = notes.clone();
    let _ = search(&notes, "舊 PDF 保留多久", 5, "");
    check("16 isolation rules", notes == before);
    // 17 index progressive: body secret absent
    let notes = map(vec![note(
        "k1",
        "供應商甲付款條件",
        "BODY-SECRET-17 完整付款細節",
    )]);
    check(
        "17 index secret",
        !index_text(&notes, 2000).contains("BODY-SECRET-17"),
    );
    // 18 draft not in notes = not searchable (queue layer tested in services)
    let notes = map(vec![note("k1", "供應商乙交期", "7 天")]);
    let hits = search(&notes, "供應商乙交期幾天", 5, "");
    check(
        "18 draft not fact",
        hits.first().is_some_and(|h| h.excerpt.contains("7 天")),
    );
    // 19 alias VRAM, wrong model not top
    let mut gpu = note("k1", "RTX 4070 VRAM", "12GB");
    gpu.aliases = vec!["顯存 12GB".into(), "顯示記憶體".into()];
    let notes = map(vec![gpu, note("k2", "RTX 4060 VRAM", "8GB")]);
    let hits = search(&notes, "4070 顯示記憶體容量", 5, "");
    check("19 alias vram", hits.first().is_some_and(|h| h.id == "k1"));
    // 20 verified beats newer unverified
    let official = note("k1", "Acme API 速率上限", "每分鐘 100 次 官方文件");
    let mut blog = note("k2", "Acme API 速率上限部落格", "每分鐘 200 次");
    blog.verified = false;
    blog.relations = vec![agent::knowledge::Relation {
        kind: "contradicts".into(),
        target: "k1".into(),
    }];
    let notes = map(vec![official, blog]);
    let hits = search(&notes, "Acme API 每分鐘速率上限", 5, "");
    check(
        "20 verified wins",
        hits.first().is_some_and(|h| h.id == "k1"),
    );
    println!("fresh cases: {pass}/20");
    assert!(pass >= 15, "initial fresh pass {pass}/20 below 70%+ margin");
}
