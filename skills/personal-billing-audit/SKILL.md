---
name: personal-billing-audit
description: Audit workspace invoices, receipts, orders and refunds (個人主動管家翻舊帳) — separate receivables, payables, pending refunds and duplicate charges, draft follow-ups, and set proactive reminders.
---

Use this skill when the user asks to dig through old bills (翻舊帳): who still owes them money, what they still have to pay, which refunds never arrived, or whether they were charged twice. The output is a separated list plus drafts — never a payment, a sent message, or a submitted dispute.

## Boundaries (state these, do not work around them)

- This skill reads only files already in the workspace (CSV/JSON exports, pasted tables the user provides). There is no Gmail/Stripe/bank/card connector, and under this skill you must not use the browser controller to log in anywhere or fetch statements either — that is a separate task the user must ask for explicitly, outside this audit. Transactions that are not in the files given are invisible to the audit. If no billing files are in the workspace, say so and ask the user to export/upload or paste them; never present a partial scan as a complete account history.
- Drafts only: a collection (催款) or refund-request draft is text for the user to review and send themselves. Do not send email/messages or submit refund/dispute forms under this skill.
- Money is never netted across directions. Receivables, payables, pending refunds and duplicate charges are reported as separate buckets with separate subtotals; do not add or subtract them into one "net" figure, and do not merge currencies (convert only with a rate the user supplies).

## 1. Scan and normalise

1. Find candidate files with `list_dir` (names suggesting invoices/receipts/orders/refunds, `.csv`/`.json`), confirm the set with the user if it is ambiguous, and `read_file` each one. The same record exported twice (for example once as CSV and once as JSON) must be de-duplicated by record id + kind and flagged, not counted twice.
2. Normalise every row to: `id`, `kind` (`receivable` 應收 / `payable` 應付 / `refund_pending` 待退款 / `charge` 扣款紀錄), `status` (`unpaid` / `paid` / `pending` / `settled`), `counterparty`, `amount`, `currency`, `due_date` (for a refund, the date it was promised/expected), and `order_id` + `merchant` for charges.
3. Report rows you cannot classify (missing amount, date, status or direction) as a separate "needs review" list with the reason. Never silently drop a row, guess its direction, or invent a due date.
4. Fix an explicit `as_of` date before judging anything overdue: the date the user names, or today stated out loud in the reply. A record is overdue only when `due_date` is strictly before `as_of`; due exactly on `as_of` is "due today", not overdue.

## 2. Calculate with run_javascript (never mental arithmetic)

Pass the normalised records as explicit JSON input — `{ "as_of": "YYYY-MM-DD", "records": [...] }` — in one `run_javascript` call (the `data-analysis` convention: parse CSV inside the code, handling quoted fields; the model interprets, it does not calculate). Return JSON with, **per bucket and per currency**: count, unpaid/pending total, overdue count and overdue total, and the item list sorted overdue-first then by `due_date`. The buckets are:

- **Receivable （應收）**: `kind: receivable`, `status: unpaid`. Paid receivables are excluded from the open list (report their total separately only as an audit trail, e.g. "already paid, not listed").
- **Payable （應付）**: `kind: payable`, `status: unpaid`.
- **Pending refund （待退款）**: `kind: refund_pending`, `status: pending`; overdue means the promised date passed and the money has not arrived.
- **Duplicate charge （重複扣款）**: two or more settled `charge` records with the same `order_id`, merchant, amount and currency. The overcharged amount is the group sum minus one legitimate charge. Same amount with **different** `order_id`s is not a duplicate — that is the control case, do not flag it. Same `order_id` with different amounts is "needs review", not an automatic duplicate. Charge records are evidence for this check only; do not also add them into the payable bucket, or the same money is counted twice. A duplicate's overcharge stays in its own bucket — do not fold it into pending refunds until a refund is actually promised/recorded.

Spot-check the returned numbers before reporting (for example, sum the overdue receivables by hand from the item list) and say that you did.

## 3. Present the list and drafts

- Present one section per bucket: item, counterparty, amount, due/promised date, days overdue where applicable, then that bucket's subtotal and overdue subtotal. End with the needs-review list and the boundaries above (which files were scanned, the `as_of` date, what cannot be seen).
- Offer drafts, written only when the user wants them (in the reply, or `write_file` if they ask for a file): a polite collection draft per overdue receivable and a refund-chasing draft per overdue refund/duplicate, each naming the invoice/order id, amount, currency, due/promised date and `as_of` date, with placeholders for anything unknown. Mark every draft clearly as unsent and needing the user's review.

## 4. Proactive reminders (manage_schedule, per the reminders skill)

- Lightweight nudge only: `manage_schedule` with `action: "create"`, a stable `id` (for example `billing-audit-weekly`), a future RFC3339 `start_at` with timezone, `notify_only: true`, and a self-contained `message` (for example `"提醒：翻舊帳 — 檢查 billing/ 裡逾期應收與待退款"`). No model turn runs, so the message must carry everything. `repeat_minutes` makes it recurring; delivery is on the browser's next wake, best-effort, never exact-to-the-minute.
- Actual re-scan work (re-read the files, recompute, draft again) is not a notification: write it as a recipe under `.goose/recipes/` using only `title`, `description`, `prompt`, `instructions`, `parameters`, optional `settings` (`goose_provider`/`goose_model` for that turn only, `temperature` 0–2, `max_turns` 1–200) and optional `extensions` naming only `developer-web`, `todo`, `memory`, `chatrecall` or `skills` with no tool restriction; `sub_recipes`, `response` and `retry` are rejected, then `manage_schedule` `action: "create"` with the recipe path. The recipe prompt must restate this skill's boundaries (named workspace paths only, buckets never netted, drafts only, state the run date as `as_of`). Scope the background ticket narrowly (`scope.tools`, `readPaths`/`writePaths`, `origins`, `memory`) and show it in the approval. Omitted tools, file paths, browser actions and plugins grant nothing; memory defaults to `none`, network origins to provider origins. The creation card shows requested scope. For a recipe, the host also checks network and browser grants for literal HTTP(S) URLs in the rendered task before adding their origins to browser scope; this may select the extension executor. Set the tools and actions needed explicitly. The browser must stay open (the app tab may close; nothing runs while the browser is fully closed) and local background execution must be enabled in Settings ("Allow local background execution"; creation fails with `BG_DISABLED` otherwise). Tell the user both facts. Editing the recipe afterwards does not change an existing schedule — remove and re-create it.
- Creating or removing a schedule asks the user for approval; never create one unasked. If creation fails (for example `BG_DISABLED`, background work switched off), say so plainly and ask the user to enable it in Settings — do not claim the reminder exists until `action: "list"` shows it.

## Example and verification

Load the shipped samples with `load_skill` as `personal-billing-audit/examples/sample-billing.json` and `personal-billing-audit/examples/sample-billing.csv` (they are built-in supporting files, not workspace paths). They hold the same clearly-fake records (`as_of` 2026-12-22): overdue and not-yet-due receivables, a paid receivable, overdue and not-yet-due payables, overdue and not-yet-due pending refunds, one duplicate-charge pair, and a same-amount/different-order control pair that must not be flagged. `verify.mjs` is a developer check run with Node outside the agent (`node skills/personal-billing-audit/verify.mjs`): it recomputes both files with the rules above and asserts the expected bucket totals. The agent itself has no shell — in a real run it reproduces the same logic through `run_javascript`.
