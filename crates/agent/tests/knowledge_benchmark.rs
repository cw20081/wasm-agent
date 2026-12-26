//! Regression benchmark using knowledge-compiler's own starter vault
//! and evaluation cases (Apache-2.0, GoogleCloudPlatform/
//! knowledge-compiler, examples/starter-vault +
//! benchmarks/starter_vault_eval.json; see fixtures README).
//! Baseline = previous flat lexical memory search over the same notes;
//! after = compiled-knowledge BM25 + 1-hop graph expansion.
use agent::knowledge::{KnowledgeNote, duplicate_candidates, search};
use std::collections::BTreeMap;

fn load() -> (BTreeMap<String, KnowledgeNote>, serde_json::Value) {
    let notes: Vec<KnowledgeNote> = serde_json::from_str(include_str!(
        "fixtures/knowledge-compiler/starter-notes.json"
    ))
    .unwrap();
    let eval: serde_json::Value = serde_json::from_str(include_str!(
        "fixtures/knowledge-compiler/starter-eval.json"
    ))
    .unwrap();
    // raw/ evidence is excluded by default, matching upstream.
    let map = notes
        .into_iter()
        .filter(|n| !n.id.starts_with("raw/"))
        .map(|n| (n.id.clone(), n))
        .collect();
    (map, eval)
}

fn baseline_rank(notes: &BTreeMap<String, KnowledgeNote>, query: &str) -> Vec<String> {
    let mut ranked: Vec<(u32, String)> = notes
        .values()
        .map(|n| {
            (
                agent::services::search_score(query, &n.title, &n.content),
                n.id.clone(),
            )
        })
        .filter(|(s, _)| *s > 0)
        .collect();
    ranked.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| a.1.cmp(&b.1)));
    ranked.into_iter().map(|(_, id)| id).collect()
}

#[test]
fn starter_vault_benchmark_before_after() {
    let (notes, eval) = load();
    let cases = eval["retrieval_cases"].as_array().unwrap();
    let (mut base_r1, mut new_r1, mut scored) = (0usize, 0usize, 0usize);
    let (mut base_mrr, mut new_mrr) = (0.0f64, 0.0f64);
    let (mut mh_total, mut mh_pass) = (0usize, 0usize);
    let (mut dep_total, mut dep_win) = (0usize, 0usize);
    let (mut oos_total, mut oos_pass) = (0usize, 0usize);
    for case in cases {
        let query = case["query"].as_str().unwrap();
        let expected_any: Vec<&str> = case["expected_any"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|v| v.as_str())
            .collect();
        let hits = search(&notes, query, 10, "2026-12-27");
        let ranked: Vec<String> = hits.iter().map(|h| h.id.clone()).collect();
        if case["category"] == "out_of_scope" {
            oos_total += 1;
            if ranked.is_empty() {
                oos_pass += 1;
            } else {
                println!("OOS {} not abstained: {:?}", case["id"], ranked);
            }
            continue;
        }
        scored += 1;
        let base = baseline_rank(&notes, query);
        if base
            .first()
            .is_some_and(|id| expected_any.contains(&id.as_str()))
        {
            base_r1 += 1;
        }
        if ranked
            .first()
            .is_some_and(|id| expected_any.contains(&id.as_str()))
        {
            new_r1 += 1;
        } else {
            println!(
                "MISS {} {:?} top={:?} expected_any={expected_any:?}",
                case["id"],
                query,
                ranked.first()
            );
        }
        let rr = |list: &[String]| {
            list.iter()
                .position(|id| expected_any.contains(&id.as_str()))
                .map_or(0.0, |i| 1.0 / (i + 1) as f64)
        };
        base_mrr += rr(&base);
        new_mrr += rr(&ranked);
        if case["category"] == "multi_hop" {
            mh_total += 1;
            let expected_all: Vec<&str> = case["expected_all"]
                .as_array()
                .unwrap()
                .iter()
                .filter_map(|v| v.as_str())
                .collect();
            if expected_all
                .iter()
                .all(|id| ranked.iter().take(5).any(|r| r == id))
            {
                mh_pass += 1;
            } else {
                println!(
                    "MH {} top5={:?} expected_all={expected_all:?}",
                    case["id"],
                    &ranked[..ranked.len().min(5)]
                );
            }
        }
        for trap in case["deprecated_traps"].as_array().unwrap() {
            dep_total += 1;
            let trap = trap.as_str().unwrap();
            let trap_pos = ranked.iter().position(|id| id == trap);
            let best_expected = expected_any
                .iter()
                .filter_map(|id| ranked.iter().position(|r| r == id))
                .min();
            if trap_pos.is_none() || best_expected.is_some_and(|pos| trap_pos.unwrap() > pos) {
                dep_win += 1;
            }
        }
        // Epistemic alerts for expected edges.
        for edge in case["expected_epistemic_edges"].as_array().unwrap() {
            let edge = edge.as_str().unwrap();
            assert!(
                hits.iter().any(|h| {
                    h.alerts.iter().any(|a| a.starts_with(edge))
                        || h.via
                            .as_deref()
                            .is_some_and(|v| v.starts_with(&edge.to_lowercase()))
                }),
                "{} missing {edge} alert: {hits:?}",
                case["id"]
            );
        }
    }
    // Duplicate guard.
    let (mut tp, mut fp, mut fn_) = (0usize, 0usize, 0usize);
    for case in eval["duplicate_cases"].as_array().unwrap() {
        let candidate = case["candidate"].as_str().unwrap();
        let dups = duplicate_candidates(&notes, candidate, "");
        let predicted = !dups.is_empty();
        let expected = case["expected_duplicate"].as_bool().unwrap();
        match (predicted, expected) {
            (true, true) => {
                tp += 1;
                if let Some(target) = case["expected_target"].as_str() {
                    assert_eq!(dups[0].0, target, "dup {} target", case["id"]);
                }
            }
            (true, false) => {
                fp += 1;
                println!("DUP FP {} {candidate:?} -> {dups:?}", case["id"]);
            }
            (false, true) => {
                fn_ += 1;
                println!("DUP FN {} {candidate:?}", case["id"]);
            }
            (false, false) => {}
        }
    }
    println!(
        "starter-vault benchmark: cases={scored} baseline Recall@1={:.1}% MRR={:.3} | knowledge Recall@1={:.1}% MRR={:.3} | multi-hop@5={mh_pass}/{mh_total} deprecation-win={dep_win}/{dep_total} oos-abstain={oos_pass}/{oos_total} duplicate tp={tp} fp={fp} fn={fn_}",
        base_r1 as f64 * 100.0 / scored as f64,
        base_mrr / scored as f64,
        new_r1 as f64 * 100.0 / scored as f64,
        new_mrr / scored as f64,
    );
    assert!(new_r1 > base_r1, "knowledge layer must beat flat baseline");
    assert!(
        new_r1 as f64 / scored as f64 >= 0.85,
        "Recall@1 {new_r1}/{scored} below 85%"
    );
    // Upstream reports 20% lexical abstention (LLM layer does the rest);
    // our corpus-coverage gate must at least beat that.
    assert!(
        oos_pass * 5 >= oos_total * 3,
        "oos abstain {oos_pass}/{oos_total}"
    );
    assert!(
        mh_pass * 5 >= mh_total * 4,
        "multi-hop {mh_pass}/{mh_total}"
    );
    assert_eq!(dep_win, dep_total, "deprecated traps must never win");
    assert_eq!((fp, fn_), (0, 0), "duplicate guard precision/recall");
}
