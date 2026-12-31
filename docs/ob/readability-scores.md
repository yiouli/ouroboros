# Readability scores for ob's messages (GH-115)

A development command scores messages with existing readability packages and published counts, so people changing ob can
see whether its messages got easier or harder to follow. The plugin does not ship it, and `ob prose check`,
`ob prose read` and the writing rules stay as they are.

## The command

`node tests/ouroboros/evals/readability/run.mjs <message or folder> [--against <message or folder>] [--work <file or folder>] [--request <file>] [--json <file>]`

- A folder gives every `.md` in it. A folder with a `scenarios.json`, such as `tests/ouroboros/evals/outside-reader/`,
  gives the messages listed there, each with its request and the owner's verdict.
- `--against` compares the two sets, score by score.
- When a set holds both accepted and rejected messages, the command also reports how well each score tells them apart.
- `--work` is what the messages report on, such as a pull request's diff. The questions come from it. A folder holds one
  file for each message, with the message's name. Without `--work` the request stands in for it.

## Where each score comes from

| Problem | Source | What we write |
| --- | --- | --- |
| Sentences that don't connect | ttlab-coh-metrix, on Stanza's parse and spaCy's word vectors, as its authors verified it | The call |
| Long or tangled sentences | TextDescriptives | The call |
| A subject that keeps changing | Centering score of arXiv 2602.24188 (3, 2, 1 and 0 for the four transitions) | The published steps |
| Runs of three or more nouns | arXiv 2610.29162, per 1,000 words | The published count |
| Invented terms | Unattested word pairs of arXiv 2610.29162, per 1,000 pairs. The reference is the repository, the request and what the reader knows | The published count |
| Several names for one thing | fastcoref's groups | The count of different names in each group |
| What the reader understood | QuestEval's recall with equal weights (arXiv 2103.12693): the share of questions about the work that the message answers | The questions, asked through `tests/ouroboros/lib/model.mjs` |

Text is prepared as arXiv 2610.29162 does it: fenced code and links' addresses go, inline code becomes one stand-in word,
and no sentence crosses a heading, list item, table cell or paragraph.

## Pass lines

A score's power to tell the groups apart is the area under the ROC curve, with a Mann-Whitney test. All the scores are
tested at once, so the p-values are corrected (Benjamini-Hochberg). A score gets a pass line only when its corrected
p-value is below 0.05; the line is where Youden's J is highest. With 2 rejected and 4 accepted messages the smallest
possible p-value is 0.13, so no score can get a line until the owner has judged more messages.

## Calls made

- **Packages install on first use, not into the image.** uv reads each script's own list of packages. The alternative,
  building them into the `ob` image, would add several GB to every environment of every branch.
- **Two Python environments.** TextDescriptives needs NumPy 1 and ttlab-coh-metrix needs NumPy 2 and Python 3.14.
- **Each message answers its questions three times, and the scores are averaged.** One round moved a message from 0.54 to
  0.69 between two runs. The paper reads a probability from its own model, which Claude does not give.
- **It runs in the hosted `ob` service**, like the other evals.
- **The private work behind the example pull requests is not committed.** This repository is public.
- **A message being scored never counts as its own reference** for invented terms: its folder and the outside-reader
  eval, which quotes the examples, are left out.
