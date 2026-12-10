#!/usr/bin/env python3
"""Splits the Engine catalog (catalog.full.json, kept in the private repo: it carries test results and
notes that must not be public) in two:
  ../static/engine-catalog.json   how every algorithm works, no figures from the wearer's data; served as is
  ../../learn/engine-notes.json   test results and notes per algorithm; sealed into the nightly Engine
                                  report, so the server never holds them readable
Run after editing catalog.full.json, then deploy the dashboard and the fitting scripts."""
import json, pathlib, re
HERE = pathlib.Path(__file__).parent
full = json.loads((HERE / "catalog.full.json").read_text())
public, notes = [], {}
for a in full:
    a = json.loads(json.dumps(a))
    notes[a["id"]] = {"tests": a.pop("tests", []),
                      "quotes": {str(h.get("patch")): h.pop("quote") for h in a.get("history", []) if "quote" in h}}
    public.append(a)
# A tripwire, not a proof: the public part must not carry his figures. Flag numbers next to personal units.
bad = re.compile(r"\b\d[\d,.]*\s*(kcal/day|steps a day|steps/day|ml/kg/min)\b", re.I)
for a in public:
    for m in bad.finditer(json.dumps(a, ensure_ascii=False)):
        print(f"check {a['id']}: {m.group(0)}")
(HERE.parent / "static/engine-catalog.json").write_text(json.dumps(public, ensure_ascii=False, separators=(",", ":")))
(HERE.parent.parent / "learn/engine-notes.json").write_text(json.dumps(notes, ensure_ascii=False, indent=1))
print(f"{len(public)} algorithms, public {len(json.dumps(public))} bytes")
