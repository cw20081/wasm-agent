#!/usr/bin/env python3
"""Convert an exported n8n workflow JSON into a wasm-agent recipe + report.

Usage: python3 tools/n8n-import.py workflow.json [--out recipe.yaml] [--report report.md]

Mapping is deliberately conservative: nodes with a real equivalent become
numbered recipe steps; nodes without one are listed in the report as
unsupported with the reason. Nothing is silently dropped, and credentials
from the export are never copied (only their names are reported).
"""
import argparse, json, re, sys
from pathlib import Path

# node type suffix -> (status, step template)
# status: ok = direct equivalent, partial = agent does it differently,
#         unsupported = no equivalent (ceiling or missing connector)
RULES = [
    ("manualTrigger", "ok", "Manual start: run this recipe on demand."),
    ("scheduleTrigger", "ok", "Schedule: create with manage_schedule (repeat_minutes from the trigger interval); runs on the browser's next wake, tab may be closed."),
    ("cron", "ok", "Schedule: create with manage_schedule; convert the cron expression to start_at + repeat_minutes (sub-minute and calendar-complex crons need manual review)."),
    ("webhook", "unsupported", "Webhook trigger: wasm-agent has no external listening endpoint (pure static, no backend). Use a schedule/poll instead, or keep this workflow on n8n/a relay."),
    ("respondToWebhook", "unsupported", "Respond to webhook: no inbound endpoint to respond on."),
    ("httpRequest", "partial", "HTTP request {method} {url}: fetch via the agent's network tools; a stranger origin pauses for the user's authorization card. Credentials are not imported — re-enter secrets in the Vault, never in the recipe."),
    ("code", "ok", "Code node: run the deterministic part with run_javascript (JSON in/out, no network/filesystem); pass data in explicitly."),
    ("function", "ok", "Function node: same as Code — run_javascript with explicit JSON input."),
    ("set", "ok", "Set/Edit Fields: transform the JSON with run_javascript and verify the output."),
    ("editFields", "ok", "Set/Edit Fields: transform the JSON with run_javascript and verify the output."),
    ("if", "partial", "IF branch: the agent evaluates the condition on the actual data and takes the matching branch; both branches are described in the recipe, not wired as separate paths."),
    ("switch", "partial", "Switch: agent picks the matching case from the data; cases described in the recipe."),
    ("filter", "ok", "Filter: run_javascript keeps only matching items."),
    ("merge", "ok", "Merge: combine the branch outputs as JSON before the next step."),
    ("splitInBatches", "partial", "Loop over items: process items one by one in the same turn; very large batches are bounded by the turn/tool budget."),
    ("wait", "partial", "Wait: short waits stay in-turn; long waits become a scheduled recipe run (manage_schedule), not a sleeping workflow."),
    ("readWriteFile", "ok", "File read/write: workspace files via read_file/write_file, scoped to approved paths."),
    ("spreadsheetFile", "ok", "Spreadsheet: read/write via export_document and workspace files."),
    ("markdown", "ok", "Markdown: produce the text directly / write_file."),
    ("html", "ok", "HTML: produce the markup directly; preview as a mini-app if interactive."),
    ("rssFeedRead", "partial", "RSS read: fetch the feed URL (stranger origin card applies) and parse with run_javascript."),
    ("noOp", "ok", "No-op: dropped, it did nothing."),
    ("stickyNote", "ok", "Sticky note: kept as a comment in the report only."),
]
CONNECTOR_HINT = ("No built-in connector for this service in wasm-agent. Options: "
                  "operate the service's website with the browser controller (login stays "
                  "yours; stranger-domain cards apply, and risk-filter cards apply to "
                  "browser-controller actions only), call its HTTP API "
                  "with a Vault secret, or keep this step on n8n.")


def classify(node):
    t = node.get("type", "")
    suffix = t.rsplit(".", 1)[-1]
    for key, status, tmpl in RULES:
        if suffix == key:
            return status, tmpl
    if "Trigger" in suffix:
        return "unsupported", f"Trigger '{suffix}': only manual and schedule triggers map; event triggers need an external listener or a connector wasm-agent does not ship. Poll on a schedule instead where possible."
    return "unsupported", CONNECTOR_HINT


def order_nodes(wf):
    nodes = {n["name"]: n for n in wf.get("nodes", [])}
    conns = wf.get("connections", {})
    # Kahn topological order over main connections; leftovers appended.
    indeg = {name: 0 for name in nodes}
    edges = {}
    for src, outs in conns.items():
        targets = []
        for group in (outs.get("main") or []):
            for c in group or []:
                if c.get("node") in nodes:
                    targets.append(c["node"]); indeg[c["node"]] += 1
        edges[src] = targets
    queue = [n for n, d in indeg.items() if d == 0]
    order = []
    while queue:
        n = queue.pop(0); order.append(n)
        for t in edges.get(n, []):
            indeg[t] -= 1
            if indeg[t] == 0:
                queue.append(t)
    order += [n for n in nodes if n not in order]
    return [nodes[n] for n in order]


def convert(wf):
    name = wf.get("name") or "Imported n8n workflow"
    steps, rows = [], []
    for i, node in enumerate(order_nodes(wf), 1):
        status, tmpl = classify(node)
        p = node.get("parameters") or {}
        text = tmpl.format(method=p.get("method", "GET"), url=p.get("url", "(url in parameters)"))
        creds = list((node.get("credentials") or {}).keys())
        rows.append((node.get("name", "?"), node.get("type", "?"), status, text, creds))
        if status != "unsupported":
            steps.append(f"{i}. [{node.get('name','?')}] {text}")
        else:
            steps.append(f"{i}. [{node.get('name','?')}] UNSUPPORTED — stop and tell the user: {text}")
    recipe = {
        "title": f"{name} (from n8n)",
        "description": "Converted from an n8n workflow export by tools/n8n-import.py. Review unsupported steps before scheduling.",
        "instructions": ("Follow the steps in order. Stranger domains pause for the user's "
                         "authorization card even in auto-allow; risk-filter hits pause for "
                         "review only on browser-controller actions, never on HTTP "
                         "requests or response bodies. Never invent data a step could not fetch."),
        "prompt": "Run the converted workflow:\n" + "\n".join(steps),
    }
    return recipe, rows


def dump_yaml(d):
    out = []
    for k, v in d.items():
        out.append(f"{k}: |-")
        out += ["  " + line for line in str(v).splitlines()]
    return "\n".join(out) + "\n"


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("workflow")
    ap.add_argument("--out", default=None)
    ap.add_argument("--report", default=None)
    a = ap.parse_args()
    wf = json.loads(Path(a.workflow).read_text())
    if "nodes" not in wf:
        sys.exit("not an n8n workflow export: no 'nodes'")
    recipe, rows = convert(wf)
    out = a.out or re.sub(r"[^a-z0-9]+", "-", recipe["title"].lower()).strip("-") + ".yaml"
    Path(out).write_text(dump_yaml(recipe))
    lines = [f"# n8n import report: {wf.get('name','?')}", "",
             "| Node | Type | Status | Mapping |", "|---|---|---|---|"]
    for name, t, status, text, creds in rows:
        extra = f" Credentials referenced ({', '.join(creds)}) — values NOT imported; re-enter in Vault." if creds else ""
        lines.append(f"| {name} | {t} | {status} | {text}{extra} |")
    counts = {s: sum(1 for r in rows if r[2] == s) for s in ("ok", "partial", "unsupported")}
    lines += ["", f"Totals: {counts['ok']} direct, {counts['partial']} partial (agent does it differently), "
                  f"{counts['unsupported']} unsupported. Recipe: {out}"]
    report = a.report or (out.rsplit(".", 1)[0] + "-report.md")
    Path(report).write_text("\n".join(lines) + "\n")
    print("\n".join(lines))
    return 0


if __name__ == "__main__":
    sys.exit(main())
