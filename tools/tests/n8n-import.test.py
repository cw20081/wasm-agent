#!/usr/bin/env python3
"""n8n-import converter: mapping, unsupported reporting, no credential leak."""
import json, subprocess, sys, tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
wf = {"name": "Daily price digest", "nodes": [
    {"name": "Every morning", "type": "n8n-nodes-base.scheduleTrigger", "parameters": {}},
    {"name": "Fetch", "type": "n8n-nodes-base.httpRequest",
     "parameters": {"method": "GET", "url": "https://example.com/p.json"},
     "credentials": {"httpHeaderAuth": {"id": "1", "name": "Shop API"}}},
    {"name": "Compute", "type": "n8n-nodes-base.code", "parameters": {}},
    {"name": "Slack", "type": "n8n-nodes-base.slack", "parameters": {}},
    {"name": "Hook", "type": "n8n-nodes-base.webhook", "parameters": {}}],
  "connections": {"Every morning": {"main": [[{"node": "Fetch"}]]},
                  "Fetch": {"main": [[{"node": "Compute"}]]},
                  "Compute": {"main": [[{"node": "Slack"}]]}}}
with tempfile.TemporaryDirectory() as d:
    src = Path(d) / "wf.json"; src.write_text(json.dumps(wf))
    out, rep = Path(d) / "r.yaml", Path(d) / "r.md"
    r = subprocess.run([sys.executable, str(ROOT / "tools/n8n-import.py"), str(src),
                        "--out", str(out), "--report", str(rep)],
                       capture_output=True, text=True)
    assert r.returncode == 0, r.stderr
    recipe, report = out.read_text(), rep.read_text()
    assert "manage_schedule" in recipe and "run_javascript" in recipe
    assert recipe.count("UNSUPPORTED") == 2, recipe          # slack + webhook
    assert "2 direct" in report or "1 direct" in report
    assert "Shop API" not in recipe and "httpHeaderAuth" in report  # name only, no values
    # order: trigger before fetch before compute
    assert recipe.index("Every morning") < recipe.index("Fetch") < recipe.index("Compute")
print("n8n-import test PASS")
