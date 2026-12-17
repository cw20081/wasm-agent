//! Structured, encrypted plan state. A worker result is evidence for review, not completion.
use std::collections::HashSet;

use serde::{Deserialize, Serialize};

const MAX_ITEMS: usize = 12;

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Objective {
    id: String,
    goal: String,
    accept: String,
    #[serde(default)]
    depends_on: Vec<String>,
    execution: Execution,
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "snake_case")]
enum Execution {
    Research,
    Lead,
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "snake_case")]
pub(crate) enum Status {
    Pending,
    Queued,
    Running,
    Review,
    Completed,
    Failed,
    Cancelled,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
struct Item {
    #[serde(flatten)]
    objective: Objective,
    status: Status,
    child_session: Option<String>,
    #[serde(default)]
    remote_server: Option<String>,
    outcome: Option<String>,
    evidence: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct TaskPlan {
    title: String,
    items: Vec<Item>,
}

impl TaskPlan {
    pub(crate) fn new(title: &str, objectives: Vec<Objective>) -> Result<Self, String> {
        if title.trim().is_empty()
            || title.len() > 256
            || !(1..=MAX_ITEMS).contains(&objectives.len())
        {
            return Err("Provide a title and between 1 and 12 objectives.".into());
        }
        let mut seen = HashSet::new();
        for item in &objectives {
            if item.id.is_empty()
                || item.id.len() > 36
                || !item
                    .id
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b == b'-')
                || item.goal.trim().is_empty()
                || item.goal.len() > 1536
                || item.accept.trim().is_empty()
                || item.accept.len() > 768
                || item.depends_on.iter().any(|id| !seen.contains(id))
                || !seen.insert(item.id.clone())
            {
                return Err("Use unique objective IDs, bounded goals and acceptance criteria, and list dependencies before their consumers.".into());
            }
        }
        Ok(Self {
            title: title.into(),
            items: objectives
                .into_iter()
                .map(|objective| Item {
                    objective,
                    status: Status::Pending,
                    child_session: None,
                    remote_server: None,
                    outcome: None,
                    evidence: None,
                })
                .collect(),
        })
    }

    pub(crate) fn active(&self) -> bool {
        self.items.iter().any(|item| {
            matches!(
                item.status,
                Status::Pending | Status::Queued | Status::Running | Status::Review
            )
        })
    }

    fn dependencies_met(&self, item: &Item) -> bool {
        item.objective.depends_on.iter().all(|id| {
            self.items
                .iter()
                .any(|dep| &dep.objective.id == id && dep.status == Status::Completed)
        })
    }

    fn lead_work_active(&self) -> bool {
        self.items.iter().any(|item| {
            item.objective.execution == Execution::Lead && item.status == Status::Running
        })
    }

    pub(crate) fn ready_research(&self, count: usize) -> Vec<(String, String)> {
        if self.lead_work_active() {
            return Vec::new();
        }
        self.items.iter()
            .filter(|item| item.objective.execution == Execution::Research && item.status == Status::Pending && self.dependencies_met(item))
            .take(count).map(|item| (item.objective.id.clone(), format!(
                "Research this objective using read-only workspace tools. Goal: {}\nAcceptance criteria: {}\nReturn findings with specific evidence and limitations.",
                item.objective.goal, item.objective.accept,
            ))).collect()
    }

    pub(crate) fn queue(&mut self, id: &str, child: String) {
        if let Some(item) = self.items.iter_mut().find(|item| item.objective.id == id) {
            item.status = Status::Queued;
            item.child_session = Some(child);
        }
    }

    pub(crate) fn update_child(
        &mut self,
        child: &str,
        status: Status,
        outcome: Option<&str>,
    ) -> bool {
        let Some(item) = self
            .items
            .iter_mut()
            .find(|item| item.child_session.as_deref() == Some(child))
        else {
            return false;
        };
        item.status = status;
        item.outcome = outcome.map(|text| text.chars().take(2048).collect());
        true
    }

    pub(crate) fn complete_remote(
        &mut self,
        id: &str,
        server: &str,
        receipt: Result<&serde_json::Value, &str>,
    ) {
        let Some(item) = self
            .items
            .iter_mut()
            .find(|item| item.objective.id == id && item.status == Status::Running)
        else {
            return;
        };
        item.remote_server = Some(server.into());
        match receipt {
            Ok(receipt) => {
                item.child_session = receipt["sessionId"].as_str().map(str::to_owned);
                item.outcome = receipt["text"]
                    .as_str()
                    .map(|text| text.chars().take(2048).collect());
                item.status = Status::Review;
            }
            Err(error) => {
                item.outcome = Some(error.chars().take(2048).collect());
                item.status = Status::Failed;
            }
        }
    }

    pub(crate) fn interrupt(&mut self) -> bool {
        let mut changed = false;
        for item in &mut self.items {
            if matches!(item.status, Status::Queued | Status::Running) {
                item.status = Status::Cancelled;
                changed = true;
            }
        }
        changed
    }

    pub(crate) fn edit(
        &mut self,
        action: &str,
        id: &str,
        evidence: Option<&str>,
    ) -> Result<(), String> {
        let index = self
            .items
            .iter()
            .position(|item| item.objective.id == id)
            .ok_or("Unknown objective.")?;
        let item = &self.items[index];
        let require_evidence = || {
            evidence
                .map(str::trim)
                .filter(|s| !s.is_empty() && s.len() <= 4096)
                .ok_or_else(|| "Record evidence or explain what prevented completion.".to_owned())
        };
        let update = match action {
            "start" if item.status == Status::Pending && item.objective.execution == Execution::Lead
                && self.dependencies_met(item) && !self.lead_work_active()
                && !self.items.iter().any(|item| matches!(item.status, Status::Queued | Status::Running)) => (Status::Running, None),
            "verify" if matches!(item.status, Status::Review | Status::Running) =>
                (Status::Completed, Some(require_evidence()?.into())),
            "fail" if matches!(item.status, Status::Pending | Status::Review | Status::Running) =>
                (Status::Failed, Some(require_evidence()?.into())),
            "retry" if matches!(item.status, Status::Failed | Status::Cancelled) => {
                self.items[index].child_session = None;
                self.items[index].remote_server = None;
                self.items[index].outcome = None;
                (Status::Pending, None)
            }
            _ => return Err("This transition is unavailable. Inspect the plan and finish its dependencies first.".into()),
        };
        self.items[index].status = update.0;
        self.items[index].evidence = update.1;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn child_output_requires_verification_before_dependants_can_start() {
        let objectives = serde_json::from_value(json!([
            {"id":"inventory","goal":"Inventory files","accept":"Paths listed","execution":"research"},
            {"id":"ship","goal":"Prepare report","accept":"Evidence cited","execution":"lead","depends_on":["inventory"]}
        ])).unwrap();
        let mut plan = TaskPlan::new("Audit files", objectives).unwrap();
        assert!(plan.edit("start", "ship", None).is_err());
        assert_eq!(plan.ready_research(2).len(), 1);
        plan.queue("inventory", "child-1".into());
        assert!(plan.update_child("child-1", Status::Review, Some("found files")));
        assert!(plan.edit("start", "ship", None).is_err());
        assert!(plan.edit("verify", "inventory", None).is_err());
        plan.edit("verify", "inventory", Some("Reviewed child file list."))
            .unwrap();
        plan.edit("start", "ship", None).unwrap();
        assert!(plan.interrupt());
        assert_eq!(plan.items[1].status, Status::Cancelled);
        plan.edit("retry", "ship", None).unwrap();
        assert_eq!(plan.items[1].status, Status::Pending);
    }
    #[test]
    fn a_failed_branch_leaves_independent_work_available_and_acp_requires_review() {
        let objectives = serde_json::from_value(json!([
            {"id":"search","goal":"Locate a file","accept":"Record a source path","execution":"research"},
            {"id":"dependent","goal":"Read it","accept":"Quote a section","execution":"lead","depends_on":["search"]},
            {"id":"remote","goal":"Check an independent remote result","accept":"Verify the report","execution":"lead"}
        ])).unwrap();
        let mut plan = TaskPlan::new("Independence", objectives).unwrap();
        plan.queue("search", "worker-a".into());
        assert!(plan.update_child("worker-a", Status::Failed, Some("missing file")));
        assert!(plan.edit("start", "dependent", None).is_err());
        plan.edit("start", "remote", None).unwrap();
        plan.complete_remote(
            "remote",
            "fixture-acp",
            Ok(&json!({"sessionId":"remote-7","text":"Evidence"})),
        );
        assert_eq!(plan.items[2].status, Status::Review);
        assert_eq!(plan.items[2].child_session.as_deref(), Some("remote-7"));
        plan.edit(
            "verify",
            "remote",
            Some("Confirmed the independent evidence."),
        )
        .unwrap();
        assert_eq!(plan.items[0].status, Status::Failed);
        assert_eq!(plan.items[1].status, Status::Pending);
        assert_eq!(plan.items[2].status, Status::Completed);
    }
}
