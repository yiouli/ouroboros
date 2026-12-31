# /// script
# requires-python = ">=3.12"
# dependencies = ["scipy==1.18.1", "scikit-learn==1.9.1"]
# ///
"""Compares sets of scored messages: compare.py <job.json>, printing JSON.

job.against: [{name, a: [values], b: [values], paired}] gives each score's two means, their difference and whether
it could be chance (Wilcoxon's signed-rank test for the same messages twice, else Mann-Whitney's).
job.judged: [{name, accepted: [values], rejected: [values]}] gives how well each score tells the two groups apart:
the area under the ROC curve (0.5 is a coin toss, 1 is every rejected message on one side of every accepted one)
and Mann-Whitney's test. Each list of tests is corrected for its length (Benjamini-Hochberg). A score gets a pass
line only when its corrected p is below 0.05, at the value where Youden's J is highest.
"""
import json
import sys

from scipy.stats import false_discovery_control, mannwhitneyu, wilcoxon
from sklearn.metrics import roc_auc_score, roc_curve

SURE = 0.05


def corrected(rows):
    if rows:
        for row, p in zip(rows, false_discovery_control([r["p"] for r in rows])):
            row["p_corrected"] = float(p)
    return rows


def against(name, a, b, paired):
    if paired:
        p = wilcoxon(a, b).pvalue if any(x != y for x, y in zip(a, b)) else 1.0
    else:
        p = mannwhitneyu(a, b).pvalue
    mean_a, mean_b = sum(a) / len(a), sum(b) / len(b)
    return {"name": name, "a": mean_a, "b": mean_b, "difference": mean_b - mean_a, "p": float(p)}


def judged(name, accepted, rejected):
    values, labels = accepted + rejected, [0] * len(accepted) + [1] * len(rejected)
    auc = roc_auc_score(labels, values)
    side = "higher" if auc >= 0.5 else "lower"
    return {"name": name, "rejected_are": side, "auc": float(max(auc, 1 - auc)), "p": float(mannwhitneyu(accepted, rejected).pvalue)}


def pass_line(accepted, rejected, side):
    """The rejected messages' value that Youden's J picks: a message at it or past it fails."""
    sign = 1 if side == "higher" else -1
    values, labels = [sign * v for v in accepted + rejected], [0] * len(accepted) + [1] * len(rejected)
    false_alarms, caught, lines = roc_curve(labels, values)
    return float(sign * lines[(caught - false_alarms).argmax()])


def main(job):
    out = {"against": corrected([against(**r) for r in job.get("against", [])])}
    out["judged"] = corrected([judged(**r) for r in job.get("judged", [])])
    for row, r in zip(out["judged"], job.get("judged", [])):
        row["pass_line"] = pass_line(r["accepted"], r["rejected"], row["rejected_are"]) if row["p_corrected"] < SURE else None
    return out


if __name__ == "__main__":
    print(json.dumps(main(json.load(open(sys.argv[1])))))
