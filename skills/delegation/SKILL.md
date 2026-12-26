---
name: delegation
description: Split work across sub-agents with delegate, within the depth, per-turn and request budgets.
---

## Local delegation

Use this skill whenever a task splits into independent pieces that can be done in parallel, or a piece deserves its own session (for example one sub-agent per merchant, per file, or per research question).

1. Split the work into independent tasks with no shared writable state. Give each sub-agent one task as plain text: the exact goal, the files it may read or write, the tools it should use, and what a finished result looks like. A sub-agent shares the workspace and inherits the approval/read-only policy, so never put credentials or secrets in the task text.
2. Call `delegate` once per sub-task, with an optional `model` override. Each call returns a job id; the result is delivered before the next inference. Do not proceed as if a sub-agent finished until its result arrives.
3. Hard budgets — state them when planning a split:
   - Depth: sub-agents nest at most 2 deep. A sub-agent at depth 2 cannot delegate further (`已達子代理深度上限 2`).
   - Per turn: each agent may create at most 4 sub-tasks per turn (`每個代理每回合最多建立 4 個子任務`).
   - Requests: the main agent and all sub-agents together share at most 80 model requests per turn. A wide fan-out can exhaust the budget before the last result arrives — prefer fewer, larger sub-tasks over many small ones.
   - Task text: each delegated task must be 1–32 KiB.
4. After results arrive, verify them before reporting: check that files the sub-agent claims to have written actually exist (`read_file` / `list_dir`), and re-run any calculation it reports through `run_javascript` if the number matters. Merge the verified results into one answer and say which part came from which sub-agent when it matters.
5. Stop points: if a sub-agent reports a blocker (login, CAPTCHA, missing file, budget hit), do not silently redo its work or delegate the same task again in a loop. Report the blocker, what was already done, and what would unblock it.
