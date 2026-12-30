#!/usr/bin/env python3
"""Validate wasm-agent skills + recipes (v2 correction).
- Every skills/*/SKILL.md: YAML frontmatter parses, name == dir name,
  description non-empty, body has numbered steps.
- Every backticked tool name in a skill body exists in tools.rs definitions().
- Every .goose/recipes/*.yaml: parses, uses only allowed top-level keys
  (title/description/prompt/instructions/parameters/settings/extensions),
  no sub_recipes/response/retry, parameters well-formed,
  extensions (if any) only the 5 allowed names with no available_tools.
"""
import re, sys
from pathlib import Path
import yaml

ROOT = Path(__file__).resolve().parents[2]
errors, notes = [], []

tools_rs = (ROOT / "crates/agent/src/tools.rs").read_text()
tool_names = set(re.findall(r'tool\(\s*"([a-z_0-9]+)"', tools_rs))
notes.append(f"tools.rs defines {len(tool_names)} tools")

ALLOWED_TOP = {"title", "description", "prompt", "instructions",
               "parameters", "settings", "extensions"}
ALLOWED_EXT = {"developer-web", "todo", "memory", "chatrecall", "skills"}
ALLOWED_PARAM_KEYS = {"key", "input_type", "requirement", "description",
                      "default", "options"}
# Skills added or rewritten by the v2 correction; only these get the
# numbered-steps rule and the no-plugin-tool rule.
SCOPE = {"price-compare", "restaurant-booking", "goals-tracker",
         "travel-search", "shopping-search", "mail-calendar", "file-output",
         "reminders", "memory", "automation", "delegation", "translate",
         "places-map", "data-analysis", "meeting-notes", "mini-app",
         "personal-billing-audit", "price-compare-loop"}
# Backticked words that are field names, JSON keys, parameter names or
# skill names — not tool references.
NON_TOOLS = {"goals", "json", "md", "csv", "yaml", "content", "description",
             "input", "name", "task", "server", "origins", "submit", "needs_attention", "title", "prompt", "instructions", "parameters",
             "id", "key", "kind", "message", "start_at", "repeat_minutes",
             "notify_only", "previous", "servers", "list", "model", "done",
             "due", "progress", "currency", "extensions", "response", "retry",
             "settings", "goose_provider", "goose_model", "temperature", "max_turns", "none", "sub_recipes", "memory", "todo", "skills",
             "preference", "workflow", "source", "run", "stdin", "argv",
             "_start", "reminders", "file-output", "goals_file", "days_ahead",
             "input_file", "output_file", "rows", "label", "value", "total",
             "sheets", "slides", "sections", "chart", "headers", "bullets",
             "paragraphs", "heading", "labels", "series", "values", "glossary",
             "translate", "places-map", "data-analysis", "meeting-notes", "mini-app",
             "needs_attention", "origins", "submit",
             # personal-billing-audit record fields and enum values
             "amount", "as_of", "charge", "counterparty", "due_date",
             "kind", "merchant", "order_id", "paid", "payable", "pending",
             "receivable", "refund_pending", "settled", "status", "unpaid"}

skill_dirs = sorted(p for p in (ROOT / "skills").iterdir() if p.is_dir())
notes.append(f"{len(skill_dirs)} skill dirs")
for d in skill_dirs:
    f = d / "SKILL.md"
    if not f.exists():
        errors.append(f"{d.name}: missing SKILL.md"); continue
    text = f.read_text()
    m = re.match(r"^---\n(.*?)\n---\n(.*)$", text, re.S)
    if not m:
        errors.append(f"{d.name}: frontmatter not parseable"); continue
    try:
        head = yaml.safe_load(m.group(1))
    except Exception as e:
        errors.append(f"{d.name}: frontmatter YAML: {e}"); continue
    if head.get("name") != d.name:
        errors.append(f"{d.name}: frontmatter name={head.get('name')!r} != dir")
    if not head.get("description"):
        errors.append(f"{d.name}: empty description")
    body = m.group(2)
    if d.name in SCOPE and not re.search(r"(?m)^\d+\. ", body):
        errors.append(f"{d.name}: no numbered steps")
    if len(text) > 128 * 1024:
        errors.append(f"{d.name}: over 128 KiB skill limit")
    for tok in sorted(set(re.findall(r"`([a-z_]+)`", body))):
        # Only tool-looking tokens are checked: a token is a tool
        # reference if it is a defined tool, a wasm_ui_* plugin tool
        # (pre-existing skills only), or an unknown name. Field names,
        # JSON keys, parameter names and skill names in backticks are
        # not tools and are skipped via NON_TOOLS.
        if tok in tool_names:
            continue
        if tok.startswith("wasm_ui_"):
            if tok == "wasm_ui_bgcalc__add":
                continue  # worked example of scope.tools naming, not a dependency
            if d.name in SCOPE:
                errors.append(f"{d.name}: references plugin tool `{tok}`")
            continue
        if tok in NON_TOOLS:
            continue
        # Unknown backticked names are a hard error only in the v2-scope
        # skills; pre-existing skills may name tools defined outside
        # tools.rs (e.g. canvas_*), which this check does not cover.
        if d.name in SCOPE:
            errors.append(f"{d.name}: unknown tool `{tok}` in body")

recipe_dir = ROOT / ".goose" / "recipes"
recipes = sorted(recipe_dir.glob("*.yaml")) if recipe_dir.exists() else []
notes.append(f"{len(recipes)} recipes")
for f in recipes:
    try:
        r = yaml.safe_load(f.read_text())
    except Exception as e:
        errors.append(f"{f.name}: YAML: {e}"); continue
    bad = set(r) - ALLOWED_TOP
    if bad:
        errors.append(f"{f.name}: disallowed top-level keys {sorted(bad)}")
    settings = r.get("settings")
    if settings is not None:
        if not isinstance(settings, dict):
            errors.append(f"{f.name}: settings must be an object")
        else:
            allowed = {"goose_provider", "goose_model", "temperature", "max_turns"}
            if set(settings) - allowed:
                errors.append(f"{f.name}: unrecognized recipe settings")
            for key in ("goose_provider", "goose_model"):
                v = settings.get(key)
                if v is not None and (not isinstance(v, str) or len(v.strip().encode()) > 256
                        or any(ord(c) < 32 or 127 <= ord(c) <= 159 for c in v.strip())):
                    errors.append(f"{f.name}: invalid {key}")
            t = settings.get("temperature")
            if t is not None and not (type(t) in (int, float) and 0 <= t <= 2):
                errors.append(f"{f.name}: temperature must be between 0 and 2")
            n = settings.get("max_turns")
            if n is not None and not (type(n) is int and 1 <= n <= 200):
                errors.append(f"{f.name}: max_turns must be an integer between 1 and 200")
    for banned in ("sub_recipes", "response", "retry"):
        if banned in r:
            errors.append(f"{f.name}: contains rejected {banned}")
    if not r.get("title") or not r.get("prompt"):
        errors.append(f"{f.name}: missing title/prompt")
    for p in r.get("parameters") or []:
        if set(p) - ALLOWED_PARAM_KEYS:
            errors.append(f"{f.name}: bad parameter keys {sorted(set(p)-ALLOWED_PARAM_KEYS)}")
        if p.get("requirement") not in ("required", "optional"):
            errors.append(f"{f.name}: param {p.get('key')} bad requirement")
    for e in r.get("extensions") or []:
        if isinstance(e, dict):
            name = e.get("name")
            if name not in ALLOWED_EXT or e.get("available_tools") is not None:
                errors.append(f"{f.name}: extension {e} not allowed")

# Cross-check: built-in skills registered in skills.rs must exist on disk.
# Strip the #[cfg(test)] module: it mentions a fake "check" skill.
skills_rs = (ROOT / "crates/agent/src/skills.rs").read_text()
skills_rs = skills_rs.split("#[cfg(test)]")[0]
for name in sorted(set(re.findall(r'skills/([a-z-]+)/SKILL\.md', skills_rs))):
    if not (ROOT / "skills" / name / "SKILL.md").exists():
        errors.append(f"skills.rs registers {name} but file missing")
    else:
        notes.append(f"built-in registered: {name}")
# No dangling references to removed example plugins in skills. An
# "examples/<path>" mention is only legitimate as the skill's own
# supporting file (loadable as "<skill>/examples/<path>"), so it must
# exist inside the skill dir; a reference to the repo-level examples/
# plugins (or a missing file) is still an error.
for d in skill_dirs:
    t = (d / "SKILL.md").read_text()
    for ref in re.findall(r"examples/[A-Za-z0-9_./-]+", t):
        ref = ref.rstrip(".")
        if not (d / ref).is_file():
            errors.append(f"{d.name}: references {ref} which is not a "
                          f"supporting file in the skill dir")
    if "wasm_ui_price_compare" in t or \
       "wasm_ui_restaurant_booking" in t or "wasm_ui_goals_tracker" in t:
        errors.append(f"{d.name}: still references removed JS plugin")

print("\n".join(notes))
if errors:
    print(f"\nFAIL ({len(errors)}):")
    print("\n".join(f"  - {e}" for e in errors))
    sys.exit(1)
print("\nPASS: all skills + recipes valid")
