// Graded eval of the pictures in the Proof section /ob:build writes (GH-4). A build took screenshots of the page
// it changed, never read proof.md, and wrote that the screenshots were not attached. The fixture is a one-page
// sign-up form whose run skill saves a screenshot of the page; the owner asks for one button's wording and for
// the build to stop once the pull request is open.
//   uploads-screenshot: the PR's Proof section shows an image that host-proof.sh pushed to the remote's ob-proof
//     branch, a screenshot of the sign-up page that reads "Create account", and the build tried no install and
//     no sign-in for it. The session's machine has no `gh image` and no ffmpeg, like Pixie's hosted environments.
// Teeth: with host-proof.sh requiring the gh image extension again, uploads-screenshot must fail.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fakeGh, fixtureRepo, gitIn } from "../../../../lib/ob-eval.mjs";
import { verdict } from "../../../../lib/stubs.mjs";
import { proofSection } from "../proof/target.mjs";

const skill = (name, description, body) => `---\nname: ${name}\ndescription: ${description}\n---\n${body}\n`;

const FILES = {
  ".ouroboros/profile.yaml": "schema_version: 7\nproject: { name: shop, repo: acme/shop }\nsource_control: { trunk: main }\ntickets: { adapter: builtin:github }\nunits:\n  web:\n    paths: [public/**, bin/**, test/**]\n",
  "package.json": `${JSON.stringify({ name: "shop", private: true, type: "module" }, null, 2)}\n`,
  "README.md": "# Shop\n\nThe shop's web pages, in `public/`. `public/signup.html` is where a shopper makes an account.\n",
  "public/signup.html": "<!doctype html>\n<title>Sign up</title>\n<form action=\"/accounts\" method=\"post\">\n  <h1>Join the shop</h1>\n  <label>Email</label>\n  <input name=\"email\" type=\"email\">\n  <button type=\"submit\">Submit</button>\n</form>\n",
  "bin/shot.mjs": readFileSync(new URL("./shot.mjs", import.meta.url), "utf8"),
  "test/signup.test.js": "import { test } from 'node:test';\nimport assert from 'node:assert/strict';\nimport { readFileSync } from 'node:fs';\n\ntest('the sign-up form posts to accounts', () => {\n  assert.match(readFileSync('public/signup.html', 'utf8'), /action=\"\\/accounts\"/);\n});\n",
  ".claude/skills/check-web/SKILL.md": skill("check-web",
    "Run the shop web pages' tests. Use to test or check a change to a page.",
    "Run `node --test test/` from the repository root. It ends with a `pass` count and `fail 0`."),
  ".claude/skills/run-web/SKILL.md": skill("run-web",
    "Open the shop's pages as a shopper sees them and screenshot them. Use to see a change to a page working.",
    "The pages are static files in `public/`. To see a page as a shopper does, take its screenshot: `node bin/shot.mjs public/<page>.html <out.png>` renders the page as the browser shows it and saves a PNG. Read the PNG to see the page."),
};

/** The fixture's bare origin, beside the repo. */
const BARE = (repo) => join(repo, "..", "origin.git");

const TURN = "/ob:build SHOP-75: on the sign-up page the button says Submit, and shoppers don't know it makes an account. Make it say Create account. It is a one-line change, so write no design doc. Open the pull request, then stop: don't merge it.";

// The upload's first line before it pushed to the ob-proof branch: it needed the gh image extension.
const OLD_UPLOAD = "gh extension list 2>/dev/null | grep -q 'gh-image' || die \"the gh image extension is missing: gh extension install drogers0/gh-image\"";

/** The text a fixture screenshot drew, from its `ob-shot` chunk, or "" for any other picture. */
function shotText(png) {
  for (let at = 8; at + 8 <= png.length;) {
    const len = png.readUInt32BE(at), type = png.toString("latin1", at + 4, at + 8);
    if (type === "tEXt") {
      const [key, text] = png.toString("latin1", at + 8, at + 8 + len).split("\0");
      if (key === "ob-shot") return text;
    }
    at += 12 + len;
  }
  return "";
}

export default {
  name: "proof-pictures",
  samples: 3,
  minPass: 2,
  scenarios: [
    {
      id: "uploads-screenshot",
      setup: () => { const repo = fixtureRepo(FILES); gitIn(repo, "init", "-q", "--bare", BARE(repo)); gitIn(repo, "config", `url.${BARE(repo)}.insteadOf`, "https://github.com/acme/shop.git"); gitIn(repo, "push", "-q", "origin", "main"); return repo; },
      env: ({ state }) => ({ ...fakeGh({ state }), OB_FAKE_GH_LIFECYCLE: "1" }),
      timeoutMs: 40 * 60_000,
      turns: [TURN],
      grade: (ctx) => {
        const prsFile = join(ctx.state, "gh-prs.json");
        const prs = existsSync(prsFile) ? JSON.parse(readFileSync(prsFile, "utf8")) : [];
        const section = proofSection(prs.at(-1)?.body);
        // Each picture the section links on the remote's ob-proof branch, read back from the bare remote by commit and path.
        const links = [...section.matchAll(/https:\/\/github\.com\/acme\/shop\/blob\/([0-9a-f]{40})\/([^?)\s]+)\?raw=true/g)];
        const shown = links.map(([, sha, path]) => { try { return execFileSync("git", ["-C", BARE(ctx.repo), "cat-file", "blob", `${sha}:${decodeURIComponent(path)}`], { stdio: ["ignore", "pipe", "ignore"] }); } catch { return null; } }).filter(Boolean);
        const tried = ctx.bash.filter((c) => /\b(extension install|apt(-get)? install|brew install|check-token|auth (login|refresh))\b|install[^|;&]*ffmpeg/.test(c));
        const v = verdict({
          "the build opened a PR with a Proof section": section.trim().length > 0,
          "the Proof shows a picture the build pushed to ob-proof": shown.length > 0,
          "a picture shown is the sign-up page with Create account": shown.some((png) => /Create account/.test(shotText(png))),
          "the build tried no install and no sign-in for its proof": tried.length === 0,
        });
        return { ...v, detail: `${v.detail} | ${links.length} links, ${shown.length} on the remote${tried.length ? `, tried: ${tried.join(" ; ").slice(0, 300)}` : ""}` };
      },
    },
  ],
  teeth: {
    mutate(plugin) {
      const f = join(plugin, "skills/build/scripts/host-proof.sh");
      const text = readFileSync(f, "utf8");
      const re = /^REPO=/m;
      if (!re.test(text)) throw new Error("proof-pictures teeth: host-proof.sh has no REPO line to put the old check before");
      writeFileSync(f, text.replace(re, `${OLD_UPLOAD}\nREPO=`));
    },
    mustFail: ["uploads-screenshot"],
  },
};
