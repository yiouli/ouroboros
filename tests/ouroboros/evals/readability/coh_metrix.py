# /// script
# requires-python = ">=3.14"
# dependencies = ["ttlab-coh-metrix==0.8.3"]
# ///
"""Adds every Coh-Metrix value to the scores scores.py wrote: coh_metrix.py <scores.json> <word list folder>"""
import json
import subprocess
import sys
from pathlib import Path

from ttlab_coh_metrix import CohMetrix, Settings

file, data = Path(sys.argv[1]), Path(sys.argv[2])
subprocess.run([Path(sys.executable).parent / "ttlab-coh-metrix", "download", data], check=True, stdout=sys.stderr)
metrix = CohMetrix(Settings(data_dir=data))
# The groups of values that say whether sentences connect; the rest describe words, sentences and readability formulas.
CONNECT = {"Text Easability Principal Component Scores", "Referential Cohesion", "LSA", "Connectives", "Situation Model"}
messages = json.loads(file.read_text())
for message in messages.values():
    for r in metrix.analyze(message.pop("document")):
        row = {"name": f"{r.label_ttlab}: {r.description}", "problem": "sentences that don't connect" if r.type_name in CONNECT else f"Coh-Metrix's other values: {r.type_name}", "source": "ttlab-coh-metrix 0.8.3", "value": r.value}
        message["scores"].append(row if r.value is not None else {**row, "missing": r.error})
file.write_text(json.dumps(messages))
