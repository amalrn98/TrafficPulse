#!/usr/bin/env python3
"""Writes the current commit sha of each model repo into models.json.

Run it where huggingface.co is reachable (a Hugging Face Job, or your own machine), review the
diff, and commit it. Models are then pinned: run_model.py refuses an entry without a revision.
"""
import json
import sys
from pathlib import Path

from huggingface_hub import HfApi

path = Path(__file__).with_name("models.json")
reg = json.loads(path.read_text())
api = HfApi()
for m in reg["models"]:
    info = api.model_info(m["repo"])
    m["revision"] = info.sha
    print(m["repo"], info.sha, "gated" if info.gated else "public", file=sys.stderr)
path.write_text(json.dumps(reg, indent=2) + "\n")
