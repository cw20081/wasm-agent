//! Compiled-knowledge layer, reimplemented from the concepts of
//! GoogleCloudPlatform/knowledge-compiler (Apache-2.0): OKF-style notes
//! with sources/verification/lifecycle, multi-field Okapi BM25
//! (k1=1.5, b=0.75; title 3.0, aliases 2.5, tags 2.0, headings 1.5,
//! body 1.0; concept/pattern 1.2x; deprecated 0.4x), 1-hop typed
//! epistemic graph expansion, duplicate guard, three-state correction,
//! and a capped progressive-disclosure index.
//!
//! Differences that matter here: notes live inside the same encrypted
//! memory blob as preferences (no plaintext vault downgrade), and this
//! layer never writes preferences, recipes, or standing rules — it only
//! supplies sourced facts to ordinary conversation and retrieval.

use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet, HashMap};

#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq)]
pub struct Relation {
    pub kind: String, // supersedes|contradicts|corroborates|extends|complements
    pub target: String,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq)]
pub struct KnowledgeNote {
    pub id: String,
    pub title: String,
    #[serde(default)]
    pub content: String,
    #[serde(default)]
    pub kind: String, // entity|concept|pattern|synthesis|decision|fact|source
    #[serde(default)]
    pub aliases: Vec<String>,
    #[serde(default)]
    pub tags: Vec<String>,
    #[serde(default)]
    pub sources: Vec<String>,
    #[serde(default)]
    pub verified: bool,
    /// active|stable|deprecated|retracted|historical
    #[serde(default = "active")]
    pub status: String,
    #[serde(default)]
    pub superseded_by: Option<String>,
    #[serde(default)]
    pub relations: Vec<Relation>,
    #[serde(default)]
    pub effective_from: Option<String>,
    #[serde(default)]
    pub stale_after: Option<String>,
    #[serde(default)]
    pub revision: u64,
}
fn active() -> String {
    "active".into()
}
impl KnowledgeNote {
    pub fn demoted(&self) -> bool {
        matches!(
            self.status.as_str(),
            "deprecated" | "archived" | "superseded" | "retracted"
        )
    }
    pub fn has_source(&self) -> bool {
        self.sources.iter().any(|source| !source.trim().is_empty())
    }
    pub fn validate(&self) -> Result<(), String> {
        if self.verified && !self.has_source() {
            return Err("Verified knowledge requires a non-empty source".into());
        }
        if self.id.trim().is_empty() || self.id.len() > 512 || self.id.chars().any(char::is_control)
        {
            return Err("Knowledge id must contain 1-512 bytes without controls".into());
        }
        if self.title.trim().is_empty() || self.title.len() > 512 {
            return Err("Knowledge title must contain 1-512 bytes".into());
        }
        if self.content.len() > 64 * 1024 {
            return Err("Knowledge content exceeds 64 KiB".into());
        }
        if !matches!(
            self.status.as_str(),
            "active"
                | "stable"
                | "deprecated"
                | "archived"
                | "superseded"
                | "retracted"
                | "historical"
        ) {
            return Err(format!("Unknown knowledge status {}", self.status));
        }
        for rel in &self.relations {
            if !matches!(
                rel.kind.as_str(),
                "supersedes" | "contradicts" | "corroborates" | "extends" | "complements"
            ) {
                return Err(format!("Unknown relation kind {}", rel.kind));
            }
        }
        Ok(())
    }
}

/// Identifier-aware tokenizer: splits CamelCase/acronyms and -/_/.,
/// keeps the compound token, CJK runs become bigrams. Repeats kept
/// (term frequency matters for BM25).
pub fn bm25_tokens(text: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut word = String::new();
    let mut cjk: Vec<char> = Vec::new();
    let flush_cjk = |cjk: &mut Vec<char>, out: &mut Vec<String>| {
        if cjk.len() == 1 {
            out.push(cjk[0].to_string());
        } else {
            for pair in cjk.windows(2) {
                out.push(pair.iter().collect());
            }
        }
        cjk.clear();
    };
    let flush_word = |word: &mut String, out: &mut Vec<String>| {
        if word.is_empty() {
            return;
        }
        let raw = std::mem::take(word);
        let lower = raw.to_lowercase();
        if matches!(
            lower.as_str(),
            "and"
                | "or"
                | "not"
                | "near"
                | "how"
                | "what"
                | "why"
                | "when"
                | "where"
                | "which"
                | "who"
                | "should"
                | "we"
                | "the"
                | "a"
                | "an"
                | "for"
                | "of"
                | "to"
                | "in"
                | "on"
                | "versus"
                | "vs"
                | "between"
                | "are"
                | "is"
                | "do"
                | "does"
                | "can"
                | "i"
                | "my"
                | "me"
                | "with"
                | "without"
                | "into"
                | "from"
                | "by"
                | "at"
                | "as"
                | "it"
                | "its"
                | "this"
                | "that"
                | "there"
                | "their"
        ) {
            return;
        }
        out.push(lower.clone());
        // CamelCase / acronym sub-parts, e.g. BigQuery -> big, query;
        // HTTPServer -> http, server.
        let chars: Vec<char> = raw.chars().collect();
        let mut parts: Vec<String> = Vec::new();
        let mut cur = String::new();
        for i in 0..chars.len() {
            let c = chars[i];
            let boundary = i > 0
                && c.is_uppercase()
                && (chars[i - 1].is_lowercase()
                    || chars[i - 1].is_ascii_digit()
                    || (chars[i - 1].is_uppercase()
                        && chars.get(i + 1).is_some_and(|n| n.is_lowercase())));
            if boundary && !cur.is_empty() {
                parts.push(std::mem::take(&mut cur));
            }
            cur.push(c);
        }
        if !cur.is_empty() {
            parts.push(cur);
        }
        if parts.len() > 1 {
            for part in parts {
                let p = part.to_lowercase();
                if p.len() >= 2 && p != lower {
                    out.push(p);
                }
            }
        }
    };
    for c in text.chars() {
        if ('\u{4e00}'..='\u{9fff}').contains(&c)
            || ('\u{3040}'..='\u{30ff}').contains(&c)
            || ('\u{ac00}'..='\u{d7af}').contains(&c)
        {
            flush_word(&mut word, &mut out);
            cjk.push(c);
        } else if c.is_alphanumeric() {
            flush_cjk(&mut cjk, &mut out);
            word.push(c);
        } else {
            flush_word(&mut word, &mut out);
            flush_cjk(&mut cjk, &mut out);
        }
    }
    flush_word(&mut word, &mut out);
    flush_cjk(&mut cjk, &mut out);
    out
}

fn headings(content: &str) -> String {
    content
        .lines()
        .filter_map(|l| {
            l.trim_start()
                .strip_prefix('#')
                .map(|h| h.trim_start_matches('#').trim())
        })
        .collect::<Vec<_>>()
        .join(" ")
}

#[derive(Clone, Debug, Serialize)]
pub struct KnowledgeHit {
    pub id: String,
    pub title: String,
    pub kind: String,
    pub status: String,
    pub verified: bool,
    pub stale: bool,
    pub score: f64,
    pub excerpt: String,
    pub sources: Vec<String>,
    pub superseded_by: Option<String>,
    pub alerts: Vec<String>,
    pub via: Option<String>,
}

impl KnowledgeHit {
    pub fn demoted_status(&self) -> bool {
        matches!(
            self.status.as_str(),
            "deprecated" | "archived" | "superseded" | "retracted"
        )
    }
}
const K1: f64 = 1.5;
const B: f64 = 0.75;

fn edge_weight(kind: &str) -> f64 {
    match kind {
        "supersedes" => 0.85,
        "contradicts" => 0.48,
        "corroborates" => 0.42,
        "extends" => 0.38,
        "complements" => 0.28,
        _ => 0.10,
    }
}

/// Multi-field BM25 + 1-hop typed graph expansion. `today` (YYYY-MM-DD)
/// marks stale notes; pass "" to skip staleness. Out-of-scope queries
/// abstain: a hit must match at least two distinct query terms (or one
/// term in the title/aliases) — one incidental body word is not evidence.
pub fn search(
    notes: &BTreeMap<String, KnowledgeNote>,
    query: &str,
    limit: usize,
    today: &str,
) -> Vec<KnowledgeHit> {
    let q_tokens = bm25_tokens(query);
    let mut uniq: Vec<String> = Vec::new();
    for t in q_tokens {
        if !uniq.contains(&t) {
            uniq.push(t);
        }
    }
    if uniq.is_empty() || notes.is_empty() {
        return Vec::new();
    }
    let qset: BTreeSet<&str> = uniq.iter().map(String::as_str).collect();
    struct Doc<'a> {
        note: &'a KnowledgeNote,
        fields: [(f64, HashMap<String, usize>); 5],
        len: usize,
        matched: BTreeSet<String>,
        title_matched: bool,
    }
    let mut docs = Vec::new();
    let mut df: HashMap<String, usize> = HashMap::new();
    let mut total_len = 0usize;
    for note in notes.values() {
        let texts = [
            (
                3.0,
                format!(
                    "{} {}",
                    note.title,
                    note.id.rsplit('/').next().unwrap_or("")
                ),
            ),
            (2.5, note.aliases.join(" ")),
            (2.0, note.tags.join(" ")),
            (1.5, headings(&note.content)),
            (1.0, note.content.clone()),
        ];
        let mut len = 0usize;
        let mut matched = BTreeSet::new();
        let mut title_matched = false;
        let fields: [(f64, HashMap<String, usize>); 5] = texts.map(|(weight, text)| {
            let toks = bm25_tokens(&text);
            len += toks.len();
            let mut tf: HashMap<String, usize> = HashMap::new();
            for t in toks {
                if qset.contains(t.as_str()) {
                    *tf.entry(t.clone()).or_default() += 1;
                    matched.insert(t);
                }
            }
            (weight, tf)
        });
        if !fields[0].1.is_empty() || !fields[1].1.is_empty() {
            title_matched = true;
        }
        for t in &matched {
            *df.entry(t.clone()).or_default() += 1;
        }
        total_len += len.max(1);
        docs.push(Doc {
            note,
            fields,
            len: len.max(1),
            matched,
            title_matched,
        });
    }
    // Abstention: if most distinctive query terms appear nowhere in
    // the corpus, this is out of scope — graph expansion must not
    // resurrect incidental matches into an answer.
    // CJK bigrams inflate the term count, so coverage abstention only
    // applies to queries with enough Latin distinctive terms.
    let latin_terms = uniq.iter().filter(|t| t.is_ascii()).count();
    if latin_terms >= 4 {
        let present = uniq
            .iter()
            .filter(|t| t.is_ascii() && df.contains_key(*t))
            .count();
        let exact_title = docs.iter().any(|d| {
            d.fields[0]
                .1
                .keys()
                .any(|t| t.len() >= 4 && t.chars().any(|c| c.is_ascii_digit()))
        });
        if !exact_title && present as f64 <= latin_terms as f64 * 0.5 {
            return Vec::new();
        }
    }
    let n = docs.len() as f64;
    let avgdl = (total_len as f64 / n).max(1.0);
    let idf = |t: &str| -> f64 {
        let d = *df.get(t).unwrap_or(&0) as f64;
        if d == 0.0 {
            0.0
        } else {
            (1.0 + (n - d + 0.5) / (d + 0.5)).ln()
        }
    };
    let mut scores: BTreeMap<String, f64> = BTreeMap::new();
    for doc in &docs {
        if doc.matched.is_empty() || (doc.matched.len() < 2 && !doc.title_matched) {
            continue;
        }
        // Coverage gate: matching a small fraction of a specific query
        // is an out-of-scope abstention, not a weak hit.
        let exact_title = doc.fields[0]
            .1
            .keys()
            .any(|t| t.len() >= 4 && t.chars().any(|c| c.is_ascii_digit()));
        if uniq.len() >= 4
            && !exact_title
            && (doc.matched.len() as f64) < (uniq.len() as f64) * 0.34
        {
            continue;
        }
        let norm = K1 * (1.0 - B + B * doc.len as f64 / avgdl);
        let mut raw = 0.0;
        for t in &uniq {
            let mut field_sum = 0.0;
            for (weight, tf) in &doc.fields {
                if let Some(&count) = tf.get(t) {
                    let tf = count as f64;
                    field_sum += weight * (tf * (K1 + 1.0)) / (tf + norm);
                }
            }
            raw += idf(t) * field_sum;
        }
        if raw <= 0.0 {
            continue;
        }
        let mut mult = 1.0;
        if matches!(doc.note.kind.as_str(), "concept" | "pattern") {
            mult *= 1.2;
        }
        if doc.note.demoted() {
            mult *= 0.4;
        }
        if doc.note.verified {
            mult *= 1.15;
        }
        scores.insert(doc.note.id.clone(), raw * mult);
    }
    // 1-hop expansion over typed edges (both directions). A deprecated
    // seed promotes its active replacement; a deprecated neighbour never
    // receives an upward boost from an active seed.
    let seeds: Vec<(String, f64)> = scores.iter().map(|(k, v)| (k.clone(), *v)).collect();
    let mut via: BTreeMap<String, String> = BTreeMap::new();
    let mut alerts: BTreeMap<String, Vec<String>> = BTreeMap::new();
    let add_alert = |alerts: &mut BTreeMap<String, Vec<String>>, id: &str, msg: String| {
        let list = alerts.entry(id.to_string()).or_default();
        if !list.contains(&msg) {
            list.push(msg);
        }
    };
    for (seed_id, seed_score) in &seeds {
        let Some(seed) = notes.get(seed_id) else {
            continue;
        };
        let mut edges: Vec<(String, String)> = seed
            .relations
            .iter()
            .map(|r| (r.kind.clone(), r.target.clone()))
            .collect();
        if let Some(by) = &seed.superseded_by {
            edges.push(("supersedes".into(), by.clone()));
        }
        for note in notes.values() {
            for rel in &note.relations {
                if &rel.target == seed_id {
                    edges.push((rel.kind.clone(), note.id.clone()));
                }
            }
            if note.superseded_by.as_deref() == Some(seed_id.as_str()) {
                edges.push(("supersedes".into(), note.id.clone()));
            }
        }
        for (kind, target) in edges {
            let Some(neighbour) = notes.get(&target) else {
                continue;
            };
            {
                // All traversed typed edges are reported; supersedes /
                // contradicts are the ones a reader must not miss.
                add_alert(
                    &mut alerts,
                    seed_id,
                    format!(
                        "{} {} ({})",
                        kind.to_uppercase(),
                        neighbour.title,
                        neighbour.status
                    ),
                );
                add_alert(
                    &mut alerts,
                    &target,
                    format!("{} {} ({})", kind.to_uppercase(), seed.title, seed.status),
                );
            }
            if neighbour.demoted() && !seed.demoted() {
                continue; // never boost a deprecated trap upward
            }
            // A deprecated seed's score was demoted 0.4x; its active
            // replacement inherits the undemoted relevance, so the
            // replacement wins over the trap it supersedes.
            let base = if seed.demoted() && !neighbour.demoted() {
                seed_score / 0.4
            } else {
                *seed_score
            };
            let boost = base * edge_weight(&kind);
            let entry = scores.entry(target.clone()).or_insert(0.0);
            if boost > *entry {
                *entry = boost;
                via.insert(target.clone(), format!("{kind} from {}", seed.title));
            } else if *entry > 0.0 {
                // Edge was traversed even though the neighbour already
                // ranked on its own score; record the provenance.
                via.entry(target)
                    .or_insert_with(|| format!("{kind} from {}", seed.title));
            }
        }
    }
    let mut hits: Vec<KnowledgeHit> = scores
        .into_iter()
        .filter(|(_, s)| *s > 0.0)
        .filter_map(|(id, score)| {
            let note = notes.get(&id)?;
            let stale = !today.is_empty() && note.stale_after.as_deref().is_some_and(|d| d < today);
            Some(KnowledgeHit {
                id: note.id.clone(),
                title: note.title.clone(),
                kind: note.kind.clone(),
                status: note.status.clone(),
                verified: note.verified,
                stale,
                score: (score * 10_000.0).round() / 10_000.0,
                excerpt: note.content.chars().take(240).collect(),
                sources: note.sources.clone(),
                superseded_by: note.superseded_by.clone(),
                alerts: alerts.remove(&id).unwrap_or_default(),
                via: via.remove(&id),
            })
        })
        .collect();
    hits.sort_by(|a, b| {
        b.score
            .partial_cmp(&a.score)
            .unwrap_or(std::cmp::Ordering::Equal)
            .then_with(|| a.id.cmp(&b.id))
    });
    hits.truncate(limit.max(1));
    hits
}

/// Duplicate guard: normalised title/alias token overlap. Generic
/// suffix words (guide/overview/pattern/…) do not make a new note.
pub fn duplicate_candidates(
    notes: &BTreeMap<String, KnowledgeNote>,
    candidate_title: &str,
    candidate_content: &str,
) -> Vec<(String, f64)> {
    const GENERIC: &[&str] = &[
        "guide",
        "overview",
        "pattern",
        "patterns",
        "rules",
        "rule",
        "mode",
        "architecture",
        "playbook",
        "policy",
        "tuning",
        "sizing",
        "security",
        "the",
        "a",
        "an",
        "and",
        "vs",
    ];
    let norm = |text: &str| -> BTreeSet<String> {
        bm25_tokens(text)
            .into_iter()
            .filter(|t| !GENERIC.contains(&t.as_str()))
            .collect()
    };
    let cand = norm(candidate_title);
    if cand.is_empty() {
        return Vec::new();
    }
    let cand_content = norm(candidate_content);
    let mut out = Vec::new();
    for note in notes.values() {
        if note.demoted() {
            continue;
        }
        let mut titles = vec![norm(&note.title)];
        titles.extend(note.aliases.iter().map(|a| norm(a)));
        let title_sim = titles
            .iter()
            .map(|t| {
                let inter = cand.intersection(t).count() as f64;
                let union = cand.union(t).count().max(1) as f64;
                // Containment counts: "GKE Autopilot Mode" vs the note
                // "GKE Autopilot" is the same subject with a suffix.
                let containment = inter / (cand.len().min(t.len()).max(1) as f64);
                (inter / union).max(containment * 0.9)
            })
            .fold(0.0f64, f64::max);
        let content_sim = if cand_content.is_empty() {
            0.0
        } else {
            let body = norm(&note.content);
            let inter = cand_content.intersection(&body).count() as f64;
            inter / (cand_content.len().max(1) as f64)
        };
        let sim = title_sim.max(content_sim * 0.8);
        // Distinct identifiers (INV-001 vs INV-002) are different
        // subjects however similar the rest reads.
        let cand_ids: BTreeSet<&String> = cand
            .iter()
            .filter(|t| t.chars().any(|c| c.is_ascii_digit()))
            .collect();
        let note_ids: BTreeSet<String> = titles
            .iter()
            .flatten()
            .filter(|t| t.chars().any(|c| c.is_ascii_digit()))
            .cloned()
            .collect();
        let id_conflict = !cand_ids.is_empty()
            && !note_ids.is_empty()
            && cand_ids.iter().any(|t| !note_ids.contains(*t));
        if sim >= 0.62 && !id_conflict {
            out.push((note.id.clone(), (sim * 1000.0).round() / 1000.0));
        }
    }
    out.sort_by(|a, b| b.1.partial_cmp(&a.1).unwrap_or(std::cmp::Ordering::Equal));
    out
}

/// Capped index for progressive disclosure: titles/kind/status/aliases
/// only, never bodies. ~500 tokens at the default cap.
pub fn index_text(notes: &BTreeMap<String, KnowledgeNote>, cap_chars: usize) -> String {
    let mut lines = Vec::new();
    let mut used = 0usize;
    for note in notes.values() {
        let line = format!(
            "- {} [{}|{}{}]{}",
            note.title,
            if note.kind.is_empty() {
                "note"
            } else {
                &note.kind
            },
            note.status,
            if note.verified { "|verified" } else { "" },
            if note.aliases.is_empty() {
                String::new()
            } else {
                format!(" aliases: {}", note.aliases.join(", "))
            }
        );
        if used + line.len() > cap_chars {
            lines.push(format!(
                "… ({} more notes; search to narrow)",
                notes.len() - lines.len()
            ));
            break;
        }
        used += line.len() + 1;
        lines.push(line);
    }
    lines.join("\n")
}

pub(crate) fn restates(other: &KnowledgeNote, original: &KnowledgeNote) -> bool {
    other.id != original.id
        && !other.id.starts_with(&format!("{}#v", original.id))
        && other.status != "historical"
        && other.kind != "source"
        && !other.demoted()
        && !original.content.is_empty()
        && other.content.contains(&original.content)
}

/// Three-state correction plan: authoritative note updated, live
/// restatements become links, historical/raw records untouched.
/// Returns (plan lines, restatement ids). Pure; caller applies.
pub fn correction_plan(
    notes: &BTreeMap<String, KnowledgeNote>,
    id: &str,
    new_content: &str,
) -> Result<Vec<String>, String> {
    let note = notes
        .get(id)
        .ok_or_else(|| format!("Unknown knowledge note {id}"))?;
    let mut plan = vec![format!(
        "update authoritative note '{}' (old version kept as deprecated, superseded_by this note)",
        note.title
    )];
    for other in notes.values() {
        if restates(other, note) {
            plan.push(format!(
                "restatement '{}' becomes a link to '{}' (matching passage replaced by reference)",
                other.title, note.title
            ));
        }
    }
    let _ = new_content;
    plan.push("historical/source records unchanged".into());
    Ok(plan)
}

#[cfg(test)]
mod tests {
    use super::*;
    fn note(id: &str, title: &str, content: &str) -> KnowledgeNote {
        KnowledgeNote {
            id: id.into(),
            title: title.into(),
            content: content.into(),
            kind: "concept".into(),
            status: "active".into(),
            ..Default::default()
        }
    }
    #[test]
    fn tokenizer_splits_camel_and_cjk() {
        let t = bm25_tokens("BigQuery require_partition_filter 顯示記憶體");
        assert!(t.contains(&"bigquery".to_string()));
        assert!(t.contains(&"big".to_string()));
        assert!(t.contains(&"require".to_string()));
        assert!(t.contains(&"顯示".to_string()));
    }
    #[test]
    fn deprecated_trap_loses_to_replacement() {
        let mut notes = BTreeMap::new();
        let mut old = note("old", "Legacy Batch Table", "append daily export full scan");
        old.status = "deprecated".into();
        old.superseded_by = Some("new".into());
        notes.insert("old".into(), old);
        notes.insert(
            "new".into(),
            note("new", "Partitioned Table", "partition filter prune scans"),
        );
        let hits = search(&notes, "legacy batch table full scan", 5, "");
        assert_eq!(hits[0].id, "new", "{hits:?}");
        assert!(
            hits.iter()
                .any(|h| h.alerts.iter().any(|a| a.contains("SUPERSEDES")))
        );
    }
    #[test]
    fn out_of_scope_abstains() {
        let mut notes = BTreeMap::new();
        notes.insert(
            "a".into(),
            note("a", "Cloud Run", "serverless containers scaling"),
        );
        assert!(search(&notes, "quantum error correction qubits", 5, "").is_empty());
    }
}
