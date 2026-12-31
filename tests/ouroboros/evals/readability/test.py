# /// script
# requires-python = ">=3.12"
# dependencies = ["scipy==1.18.1", "scikit-learn==1.9.1", "markdown-it-py==4.4.0"]
# ///
"""Tests of the published counts and of the comparison, on small made-up inputs: uv run --script test.py"""
import unittest
from types import SimpleNamespace

import compare
import counts


def parsed(*words):
    """A stand-in for a spaCy sentence: (text, part of speech, relation, index of the head) for each word."""
    tokens = [SimpleNamespace(text=w, pos_=pos, dep_=dep, i=i, children=[]) for i, (w, pos, dep, _) in enumerate(words)]
    for t, (*_, head) in zip(tokens, words):
        t.head = tokens[head]
        if t.head is not t:
            t.head.children.append(t)
    return tokens


class Text(unittest.TestCase):
    def test_a_message_is_split_at_headings_items_and_cells(self):
        text = "# Title\n\nOne line\nof prose.\n\n- item\n\n| a | b |\n|---|---|\n| c | d |\n\n```\ncode\n```\n"
        self.assertEqual([(b["text"], b["heading"]) for b in counts.blocks(text)],
                         [("Title", True), ("One line of prose.", False), ("item", False), ("a", False), ("b", False), ("c", False), ("d", False)])

    def test_code_paths_and_addresses_become_one_word_and_come_back(self):
        [b] = counts.blocks("Run `a b` in src/x/y.ts, see https://e.com/a and [the *docs*](https://e.com).")
        self.assertEqual(b["text"], "Run Codespan in Codespan, see Codespan and the docs.")
        self.assertEqual(counts.restore(b["text"], b["code"]), "Run a b in src/x/y.ts, see https://e.com/a and the docs.")

    def test_an_arrow_ends_the_stretch_and_each_side_keeps_its_code(self):
        a, b = counts.blocks("from `x` → to `y`")
        self.assertEqual((a["code"], b["code"]), (["x"], ["y"]))


class NounRuns(unittest.TestCase):
    def test_three_nouns_count_once_and_two_do_not(self):
        three = parsed(("design", "NOUN", "compound", 2), ("revision", "NOUN", "compound", 2), ("review", "NOUN", "ROOT", 2))
        self.assertEqual(counts.noun_runs(three), ["design revision review"])
        self.assertEqual(counts.noun_runs(parsed(("coffee", "NOUN", "compound", 1), ("shop", "NOUN", "ROOT", 1))), [])

    def test_an_adjective_or_a_code_name_is_no_noun(self):
        self.assertEqual(counts.noun_runs(parsed(("new", "ADJ", "amod", 2), ("coffee", "NOUN", "compound", 2), ("shop", "NOUN", "ROOT", 2))), [])
        self.assertEqual(counts.noun_runs(parsed(("Codespan", "PROPN", "compound", 2), ("coffee", "NOUN", "compound", 2), ("shop", "NOUN", "ROOT", 2))), [])


class WordPairs(unittest.TestCase):
    def test_pairs_stop_at_marks_numbers_and_code(self):
        self.assertEqual(counts.word_pairs("The check record, 3 new Codespan rows"), [("the", "check"), ("check", "record")])

    def test_a_possessive_is_its_noun_and_a_mark(self):
        self.assertEqual(counts.word_pairs("the skill's order, step 9's order"), [("the", "skill"), ("skill", "'s"), ("'s", "order")])

    def test_a_comment_that_wraps_still_gives_its_pair(self):
        self.assertIn(("check", "record"), counts.reference_pairs("a.ts", "// the check\n// record"))
        self.assertIn(("check", "record"), counts.reference_pairs("a.md", "the **check** record"))


class Centering(unittest.TestCase):
    """Table F.5 of arXiv 2602.24188."""

    def test_each_transition(self):
        s = lambda subject, *objects: ([subject], list(objects), [])
        self.assertEqual(counts.centering([s("a", "b"), s("a", "b"), s("a", "c")]), ["smooth shift", "continue"])
        self.assertEqual(counts.centering([s("a"), s("a"), s("x", "a")])[1], "retain")
        self.assertEqual(counts.centering([s("a"), s("x", "a")]), ["rough shift"])
        self.assertEqual(counts.centering([s("a"), s("z")]), ["rough shift"])


class Names(unittest.TestCase):
    def test_pronouns_and_articles_make_no_new_name(self):
        self.assertEqual(counts.names(["The new step", "it", "the new step's", "this skill"]), ["new step", "skill"])


class Compare(unittest.TestCase):
    def test_too_few_messages_get_no_line_even_when_perfectly_apart(self):
        [r] = compare.main({"judged": [{"name": "runs", "accepted": [0, 0.1, 0.2, 0.3], "rejected": [5, 7]}]})["judged"]
        self.assertEqual((r["auc"], r["pass_line"]), (1, None))

    def test_only_the_score_that_tells_the_groups_apart_gets_a_line(self):
        good, bad = list(range(12)), list(range(20, 32))
        rows = compare.main({"judged": [
            {"name": "higher is worse", "accepted": good, "rejected": bad},
            {"name": "lower is worse", "accepted": bad, "rejected": good},
            {"name": "tells nothing", "accepted": good, "rejected": good},
        ]})["judged"]
        self.assertEqual([r["pass_line"] for r in rows], [20, 11, None])

    def test_the_same_messages_twice_are_compared_in_pairs(self):
        a = [10, 20, 30, 40, 50, 60, 70, 80]
        paired, apart = (compare.main({"against": [{"name": "x", "a": a, "b": [v - i - 1 for i, v in enumerate(a)], "paired": p}]})["against"][0] for p in (True, False))
        self.assertEqual(paired["difference"], -4.5)
        self.assertLess(paired["p"], 0.05)
        self.assertGreater(apart["p"], 0.05)


unittest.main()
