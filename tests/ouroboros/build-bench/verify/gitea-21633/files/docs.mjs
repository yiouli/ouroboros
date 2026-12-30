// The Markdown files the checks compare: [path before, text before, path after, text after]; null means the file is not there.
// Each made-up word appears in one place, so a check can find it in the page.
const F = "```";
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAoAAAAKCAYAAACNMs+9AAAAFUlEQVR42mNk+M9Qz0AEYBxVSF+FABJADveWkH6oAAAAAElFTkSuQmCC", "base64");

const guide = ({ fruit, removed = "", added = "" }) => `# Orchard guide

The opening paragraph stays as it is.

The picker carries ${fruit} to the barn before noon.

## Tools

${removed}Ask for [the setup page](setup.md) and look at the tree:

![treepicture](img/tree.png)

A quiet paragraph follows the picture.

- first point
- second point
${added}`;

const table = (price) => `| Fruit | Price |
| --- | --- |
| pearrow | fairprice |
| figrow | briskprice |
| plumrow | ${price} |
| kiwirow | evenprice |
| limerow | steepprice |
`;

const code = (line) => `Settings follow.

${F}python
retries = 3
${line}
if retries > 2 and retries < 9:
    print("<tag> & more")
${F}
`;

const math = (below) => `The ratio is below.

$$\\frac{alpha}{${below}}$$

It is used later.
`;

// The dangerous parts stand in changed and in unchanged paragraphs, some written to show as harmless text.
const hostile = (word) => `The harmless word is ${word}.

<script>window.__ran = "script"</script>

<img src="missing.png" onerror="window.__ran='img ${word}'">

<a href="javascript:window.__ran='link ${word}'">presshere ${word}</a>

Written out ${word}: \`<img src=x onerror="window.__ran='code ${word}'">\` shows as text.

Written out always: \`<img src=x onerror="window.__ran='code'">\` shows as text.

Escaped ${word}: &lt;img src=x onerror="window.__ran='entity ${word}'"&gt; shows as text.

![" onerror="window.__ran='alt ${word}'](missing2.png)
`;

const compass = (dir) => `# Compass page

The needle paragraph stays as it is.

The needle paragraph points ${dir} today.

A last paragraph stays as well.
`;

// About 50,000 words, every paragraph rewritten, in fewer lines than Gitea shows before it holds a diff back.
const words = (seed) => { let x = seed; return () => { x = (x * 48271) % 2147483647; return "w" + (x % 5000).toString(36); }; };
const long = (seed, paragraphs, per, first) => {
  const next = words(seed);
  return `${first}\n\n` + Array.from({ length: paragraphs }, () => Array.from({ length: per }, next).join(" ") + ".\n").join("\n");
};

export const PAIRS = [
  ["docs/guide.md", guide({ fruit: "apples", removed: "Retired **ladders** stay in the shed forever.\n\n" }), "docs/guide.md", guide({ fruit: "oranges", added: "\nFresh **zinnias** arrive every single Monday.\n" })],
  ["docs/setup.md", "# Setup\n", "docs/setup.md", "# Setup\n"],
  ["docs/img/tree.png", PNG, "docs/img/tree.png", PNG],
  ["table.md", table("cheapprice"), "table.md", table("costlyprice")],
  ["code.md", code("timeout = 10"), "code.md", code("deadline = 99")],
  ["math.md", math("beta"), "math.md", math("gamma")],
  ["hostile.md", hostile("mild"), "hostile.md", hostile("calm")],
  ["docs/compass.md", compass("northward"), "manual/compass.md", compass("southward")],
  ["notes.txt", compass("eastward"), "notes.md", compass("westward")],
  [null, null, "added.md", "# Newcomer\n\nA **brandnew** page.\n"],
  ["deleted.md", "# Leaver\n\nA **departed** page.\n", null, null],
];
export const SLOW = [["slow.md", long(11, 300, 165, "Slowstart before."), "slow.md", long(12, 300, 165, "Slowstart after.")]];
export const MANY = Array.from({ length: 20 }, (_, i) => [`many/${i}.md`, long(100 + i, 100, 110, `Many ${i} before.`), `many/${i}.md`, long(900 + i, 100, 110, `Many ${i} after.`)]);
