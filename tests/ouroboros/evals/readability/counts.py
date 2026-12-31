"""The published counts that no package computes, and the text preparation they were published with.

Text preparation, noun runs and unattested word pairs: "Why is AI-generated language so hard to understand?"
(arXiv 2610.29162, sections 3.1 and A.5). Centering score: MT-PingEval (arXiv 2602.24188, sections E.4 and F.4).
"""
import re
import string

from markdown_it import MarkdownIt

# Inline code, addresses, paths and identifiers each become this one word, so their sentence stays one sentence.
CODE = "Codespan"
IDENTIFIER = re.compile(
    r"https?://\S*[\w/]"  # an address
    r"|(?<![\w/])[\w.@~-]*(?:/[\w.@-]+)+\.\w+"  # a path to a file
    r"|\b\w+_\w+\b|\b[a-z]+[A-Z]\w*\b|\b\w+\.(?:md|mjs|js|ts|tsx|py|sh|json|yaml|yml)\b"
)
SYMBOL = re.compile("[\u2190-\u21ff\u2200-\u22ff\u2300-\u27bf\u2b00-\u2bff\U0001f000-\U0001faff\ufe0f]+")
NOUNS = {"NOUN", "PROPN"}
# A word, or the 's after one, which counts as a word of its own as in the usual tokenizers.
WORD = re.compile(r"(?<![\w'’])[A-Za-z]+(?:-[A-Za-z]+|['’](?!s\b)[A-Za-z]+)*(?!\w)|(?<=[A-Za-z])['’]s\b")
# What may lie between the two words of a pair in a source file: space, or a line break and a comment's mark.
FILE_GAP = re.compile(r"\s+|[ \t]*\n[ \t]*(?://+|#+|\*+)[ \t]*")


def blocks(markdown):
    """The message's headings, paragraphs, list items and table cells: {heading, text, code}, where code holds
    what each stand-in word in text replaced, in order. Fenced code, HTML and images are left out."""
    out = []
    heading = False
    for token in MarkdownIt("commonmark").enable("table").parse(markdown):
        if token.type in ("heading_open", "heading_close"):
            heading = token.type == "heading_open"
        if token.type != "inline":
            continue
        text, code = "", []

        def stand_in(match):
            code.append(match[0])
            return CODE

        for child in token.children:
            if child.type == "text":
                text += IDENTIFIER.sub(stand_in, child.content)
            elif child.type == "code_inline":
                code.append(child.content)
                text += CODE
            elif child.type in ("softbreak", "hardbreak"):
                text += " "
        for part in SYMBOL.split(text):
            n = part.count(CODE)
            if part.strip():
                out.append({"heading": heading, "text": part.strip(), "code": code[:n]})
            code = code[n:]
    return out


def restore(text, code):
    """The text with each stand-in word replaced by what it stands for, taken in order from code."""
    left = iter(code)
    return re.sub(CODE, lambda _: next(left), text)


def noun_runs(sentence):
    """The phrases of three or more nouns in a modifier relationship, from a spaCy parse of one sentence."""

    def is_noun(t):
        return t.pos_ in NOUNS and CODE not in t.text

    def modifies(t):
        return is_noun(t) and t.dep_ in ("compound", "nmod")

    def run(t):
        return [t] + [m for child in t.children if modifies(child) for m in run(child)]

    runs = []
    for t in sentence:
        if is_noun(t) and not (modifies(t) and is_noun(t.head)):
            nouns = run(t)
            if len(nouns) >= 3:
                runs.append(" ".join(n.text for n in sorted(nouns, key=lambda n: n.i)))
    return runs


def word_pairs(text, gap=re.compile(r"\s+")):
    """The pairs of neighbouring words in a text, in lower case; a mark, a number or a stand-in word ends the run."""
    words = [w for w in WORD.finditer(text)]
    return [
        (a[0].lower().replace("’", "'"), b[0].lower().replace("’", "'"))
        for a, b in zip(words, words[1:])
        if (b[0][0] in "'’" and a.end() == b.start() or gap.fullmatch(text[a.end() : b.start()])) and CODE not in a[0] and CODE not in b[0]
    ]


def reference_pairs(path, text):
    """Every word pair a reference file holds."""
    if path.endswith(".md"):
        return {p for b in blocks(text) for p in word_pairs(b["text"])}
    return set(word_pairs(text, FILE_GAP))


SUBJECT, OBJECT = {"nsubj", "nsubjpass"}, {"dobj", "iobj", "pobj"}


def centers(sentence, code):
    """The noun phrases of a parsed sentence by role: (subjects, objects, others)."""
    left = iter(code)
    words = [restore(t.text, left) + t.whitespace_ for t in sentence]
    roles = ([], [], [])
    for chunk in sentence.noun_chunks:
        phrase = "".join(words[chunk.start : chunk.end]).lower()
        phrase = " ".join(phrase.translate(str.maketrans("", "", string.punctuation)).split())
        if phrase:
            deps = {t.dep_ for t in chunk}
            roles[0 if deps & SUBJECT else 1 if deps & OBJECT else 2].append(phrase)
    return roles


WEIGHT = {"continue": 3, "retain": 2, "smooth shift": 1, "rough shift": 0}


def centering(sentences):
    """The transition into each sentence after the first, from each sentence's centers()."""
    transitions = []
    back, forward = None, []
    for i, (subjects, objects, others) in enumerate(sentences):
        now = subjects + objects + others
        preferred = next(iter(subjects or objects), None)
        shared = next((e for e in forward if e in now), None)
        if i:
            if shared is None:
                transitions.append("rough shift")
            elif shared == back:
                transitions.append("continue" if shared == preferred else "retain")
            else:
                transitions.append("smooth shift" if shared == preferred else "rough shift")
        back, forward = shared, now
    return transitions


PRONOUNS = set(
    "i me my mine myself you your yours yourself he him his himself she her hers herself it its itself we us our ours "
    "ourselves they them their theirs themselves this that these those who whom whose which what one ones".split()
)
DETERMINER = re.compile(r"^(?:(?:an?|the|this|that|these|those|my|your|his|her|its|our|their|each|every|both|all)\s+)+")


def names(mentions):
    """The different names among the mentions of one thing. Pronouns are no name, and neither a leading article or
    possessive nor a final 's makes a difference."""
    out = []
    for mention in mentions:
        name = " ".join(mention.lower().split()).strip(string.punctuation + " ")
        name = re.sub(r"['’]s$", "", name)
        if name in PRONOUNS:
            continue
        name = DETERMINER.sub("", name)
        if name and name not in out:
            out.append(name)
    return out
