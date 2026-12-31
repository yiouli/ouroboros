# /// script
# requires-python = "==3.12.*"
# dependencies = [
#   "textdescriptives==2.8.4",
#   "fastcoref==2.1.6",
#   "transformers==4.45.2",
#   "pyarrow==18.1.0",  # the last releases for the NumPy 1 that TextDescriptives needs
#   "stanza==1.15.1",
#   "spacy-curated-transformers<1",
#   "syntok==1.4.4",
#   "markdown-it-py==4.4.0",
#   "torch==2.6.0",  # spacy-curated-transformers needs torch.jit.script
#   "en-core-web-trf @ https://github.com/explosion/spacy-models/releases/download/en_core_web_trf-3.8.0/en_core_web_trf-3.8.0-py3-none-any.whl",
#   "en-core-web-lg @ https://github.com/explosion/spacy-models/releases/download/en_core_web_lg-3.8.0/en_core_web_lg-3.8.0-py3-none-any.whl",
#   "en-core-web-sm @ https://github.com/explosion/spacy-models/releases/download/en_core_web_sm-3.8.0/en_core_web_sm-3.8.0-py3-none-any.whl",  # fastcoref splits words with it
# ]
# [tool.uv.sources]
# torch = { index = "pytorch-cpu" }
# [[tool.uv.index]]
# name = "pytorch-cpu"
# url = "https://download.pytorch.org/whl/cpu"
# explicit = true
# ///
"""Scores messages with TextDescriptives, fastcoref and the published counts, and parses them for Coh-Metrix.

  scores.py <job.json> <out.json>
job: {repo, exclude: [file or folder], messages: [{id, path, request?, reader}]}
out: {<id>: {scores: [...], document: <ttlab-coh-metrix input>}}
"""
import json
import logging
import subprocess
import sys
from pathlib import Path

import spacy
import stanza
import textdescriptives  # noqa: F401  registers its spaCy parts
from fastcoref import FCoref
from spacy.language import Language
from spacy.tokens import Doc
from syntok import segmenter

import counts

STUDY = "arXiv 2610.29162, on spaCy en_core_web_trf"
CENTERING = "arXiv 2602.24188, on spaCy en_core_web_trf"
TD_PARTS = ["descriptive_stats", "readability", "dependency_distance"]


@Language.component("one_sentence")
def one_sentence(doc):
    for t in doc:
        t.is_sent_start = t.i == 0
    return doc


def sentences(block):
    """The block's sentences as (text, code), split by syntok as the study did."""
    out, code = [], block["code"]
    for paragraph in segmenter.process(block["text"]):
        for sentence in paragraph:
            text = "".join(t.spacing + t.value for t in sentence).strip()
            n = text.count(counts.CODE)
            out.append((text, code[:n]))
            code = code[n:]
    return out


def repo_pairs(repo, exclude):
    """Every word pair in the repository's own text, leaving out built files and the excluded files and folders."""
    skip = tuple(f"{folder}/" for folder in exclude) + ("plugins/ouroboros/bin/", "pnpm-lock.yaml")
    pairs = set()
    files = subprocess.run(["git", "-c", f"safe.directory={repo}", "-C", repo, "ls-files", "-z"], capture_output=True, text=True, check=True).stdout
    for name in filter(None, files.split("\0")):
        path = Path(repo, name)
        if name.startswith(skip) or name in exclude or not path.is_file() or path.stat().st_size > 1_000_000:
            continue
        try:
            pairs |= counts.reference_pairs(name, path.read_text())
        except UnicodeDecodeError:
            pass  # an image or another binary file
    return pairs


def score(name, problem, source, value, evidence=None):
    return {"name": name, "problem": problem, "source": source, "value": value, **({"evidence": evidence} if evidence is not None else {})}


def coh_metrix_document(parsed, code, paragraph_sizes, vocab):
    """ttlab-coh-metrix's input, from Stanza's parse and the word vectors of spaCy's en_core_web_lg."""
    code = iter(code)
    ready = []
    for s in parsed.sentences:
        tokens = []
        for token in s.tokens:
            for w in token.words:
                feats = dict(f.split("=") for f in (w.feats or "").split("|") if f)
                vector = vocab[w.text]
                # The stand-in word keeps what it stands for as its lemma, so two code names are two things.
                lemma = counts.restore(w.text, code) if counts.CODE in w.text else w.lemma
                tokens.append(
                    {
                        "begin": token.start_char, "end": token.end_char, "text": w.text, "lemma": lemma or w.text,
                        "pos_value": w.xpos, "pos_coarse": w.upos, "dep_type": w.deprel,
                        "head_index": w.head - 1 if w.head else w.id - 1,
                        "morph_person": feats.get("Person"), "morph_number": feats.get("Number"),
                        "morph_tense": feats.get("Tense"), "morph_verbform": feats.get("VerbForm"),
                        "morph_mood": feats.get("Mood"), "morph_number_psor": feats.get("Number[psor]"),
                        "has_vector": bool(vector.has_vector), "vector": vector.vector.tolist() if vector.has_vector else None,
                    }
                )
        ready.append({"begin": tokens[0]["begin"], "end": tokens[-1]["end"], "tokens": tokens})
    for s in ready:
        s["text"] = parsed.text[s["begin"] : s["end"]]
    paragraphs, at = [], 0
    for size in paragraph_sizes:
        own = ready[at : at + size]
        at += size
        begin, end = own[0]["begin"], own[-1]["end"]
        paragraphs.append({"begin": begin, "end": end, "text": parsed.text[begin:end], "sentences": own})
    return {"language": "en", "text": parsed.text, "paragraphs": paragraphs, "vectors_source": "WordEmbedding", "vectors": "SPACYlg", "vectors_available": "SPACYlg"}


def main(job_file, out_file):
    logging.disable(logging.INFO)
    job = json.loads(Path(job_file).read_text())
    nlp = spacy.load("en_core_web_trf", exclude=["ner"])
    nlp.add_pipe("one_sentence", first=True)
    descriptives = spacy.blank("en")
    for part in TD_PARTS:
        descriptives.add_pipe(f"textdescriptives/{part}")
    vocab = spacy.load("en_core_web_lg").vocab
    # Small batches give the same parse in less than half the time on a CPU.
    ud = stanza.Pipeline(
        "en", package="default_accurate", processors="tokenize,mwt,pos,lemma,depparse", tokenize_no_ssplit=True, pos_batch_size=300,
        depparse_batch_size=300, verbose=False, download_method=stanza.DownloadMethod.REUSE_RESOURCES,
    )
    coref = FCoref(device="cpu", enable_progress_bar=False)
    attested_in_repo = repo_pairs(job["repo"], job["exclude"])

    out = {}
    for message in job["messages"]:
        print(f"scoring {message['id']}", file=sys.stderr, flush=True)
        blocks = counts.blocks(Path(message["path"]).read_text())
        # The study leaves headings out of the measures on sentences.
        groups = [g for g in (sentences(b) for b in blocks if not b["heading"]) if g]
        flat = [s for g in groups for s in g]
        if not flat:
            sys.exit(f"{message['path']} holds no sentence to score")
        parses = list(nlp.pipe(text for text, _ in flat))
        original = [counts.restore(*s) for s in flat]
        words = sum(not t.is_punct and not t.is_space for p in parses for t in p)

        whole = Doc.from_docs(parses)
        for _, part in descriptives.pipeline:
            whole = part(whole)
        scores = []
        measured = {
            "Flesch-Kincaid grade": whole._.readability["flesch_kincaid_grade"],
            "words in a sentence (mean)": whole._.sentence_length["sentence_length_mean"],
            "distance between linked words (mean)": whole._.dependency_distance["dependency_distance_mean"],
        }
        for name, value in measured.items():
            scores.append(score(name, "long or tangled sentences", "TextDescriptives 2.8.4", float(value)))

        transitions = counts.centering([counts.centers(p, code) for p, (_, code) in zip(parses, flat)])
        value = sum(counts.WEIGHT[t] for t in transitions) / len(transitions) if transitions else None
        rough = [original[i + 1] for i, t in enumerate(transitions) if t == "rough shift"]
        scores.append(score("centering score (0 to 3, higher keeps its subject)", "a subject that keeps changing", CENTERING, value, rough))

        runs = [(run, original[i]) for i, p in enumerate(parses) for run in counts.noun_runs(p)]
        scores.append(score("runs of three or more nouns, per 1,000 words", "runs of nouns", STUDY, 1000 * len(runs) / words, [f"{run}: {s}" for run, s in runs]))

        known = attested_in_repo | {p for f in filter(None, [message.get("request")]) for p in counts.reference_pairs(f, Path(f).read_text())}
        known |= set(counts.word_pairs(message["reader"]))
        pairs = [(pair, original[i]) for i, (text, _) in enumerate(flat) for pair in counts.word_pairs(text)]
        new = [(" ".join(pair), s) for pair, s in pairs if pair not in known]
        value = 1000 * len(new) / len(pairs) if pairs else None
        scores.append(score("unattested word pairs, per 1,000 pairs", "invented terms", "arXiv 2610.29162, against this repository, the request and what the reader knows", value, [f"{pair}: {s}" for pair, s in new]))

        text = "\n\n".join(counts.restore(b["text"], b["code"]) for b in blocks)
        named = [n for n in (counts.names(c) for c in coref.predict(texts=[text])[0].get_clusters()) if n]
        value = sum(map(len, named)) / len(named) if named else None
        scores.append(score("different names for one thing (mean)", "several names for one thing", "names counted in the groups of fastcoref 2.1.6", value, [" / ".join(n) for n in named if len(n) > 1]))

        parsed = ud("\n\n".join(text for text, _ in flat))
        code = [c for _, cs in flat for c in cs]
        out[message["id"]] = {"scores": scores, "document": coh_metrix_document(parsed, code, [len(g) for g in groups], vocab)}
    Path(out_file).write_text(json.dumps(out))


main(*sys.argv[1:])
