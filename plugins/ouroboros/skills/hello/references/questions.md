# The question templates

Every line and question the sitting shows the engineer in round one, with its fixed words, then the rules
for writing a round-two question, the status table and the close. Round one's templates were written to
ob's writing standard and passed the outside reader when the skill was built, so at run time fill in the
`<placeholders>` and change nothing else.

A template is a fenced block. `header:` is the menu's header, `question:` its question, `multiSelect: true`
a menu that takes several picks, and each `- <label>: <description>` line one option. A `text:` template is
a line of chat, not a menu.

Claude Code adds its own typed answer to every menu, which takes anything the options leave out, such as a
tracker not listed or the engineer's own way to run a unit. It adds its own "Chat about this" too. Never
add either as an option, and never add a `preview`.

**Every question follows the same rules**, the templates' fixed words included:

- It opens with why ob needs the answer, then asks, in one or two sentences.
- It never says what you read, ran, checked or found while setting up.
- It never names a system internal to ob, such as its environment tool (envd), its lanes or its prover.
  A command the engineer runs, such as `! pixie-env login`, is the step itself and names its program.
- It has two to four options. Each label is short, the recommended one comes first when there is one,
  and each description says what happens on that pick and what it needs.
- A setting only a person knows gets no recommended option.
- An answer that needs explaining is left to the typed answer, never offered as "No", "Other",
  "Something else", "Not sure" or "Partly".

## Round one

### The opening

One of these two lines starts the sitting: fresh when the repo had no profile at the start, an update
otherwise.

```template opening-fresh
text: Hi! I'm setting ob up for <project> for the first time. I'll ask a few quick questions about what to set up, then work on my own and come back when it's done.
```

```template opening-update
text: Hi! ob is already set up for <project>, so this time I'll check what's there and fill in what's missing. I'll ask a few quick questions first.
```

### What's there, and the scope (an update only)

Right after the update's opening, the scope question, whose question text starts with one markdown table
of every item the check covered, one row an item, then a blank line and the template's two sentences. A
status is Working, Missing, Not tried here or Not set up; a Missing row says what is missing, by name,
never by value. A unit's row lists its activities by status.

| Item | Status |
| --- | --- |
| Source control | Working: GitHub |
| Work tracking | Missing: needs the GitHub sign-in |
| Document sharing | Not set up |
| Slack | Working: direct messages with the bot |
| Updates | Automatic, Updated, Skipped or Current |
| `<unit>` | Working: checks, deploy, observe. Not tried here: run |
| Sign-ins | Missing: `gh`, `pixie-env` |
| Credentials | Missing: `<unit>`'s `<NAME>` |
| Your settings here | Working |
| Installs | Working |

```template scope
header: Scope
question: So I change only what you want changed, I need the scope of this setup. What should I set up this time?
- Only what's missing (Recommended): I set up the items marked Missing and leave everything else as it is.
- Everything: I go through the whole setup again, check each item and ask about each choice.
```

With nothing Missing, the first option's description is "Nothing is missing, so I keep everything as it
is and stop here." A custom scope, such as only the credentials or one unit's deploy, is Claude Code's own
typed answer, so the menu offers no third option for it.

### A credential this machine lacks (an update only)

Asked in round one for each credential in scope, right after the scope answer. `<step>` is the store's own
command, run in the engineer's own terminal, which asks for the value without showing it, such as
`pixie-env secret set STRIPE_KEY`. `<what it reaches>` says what the credential lets the unit do, such as
"Stripe test payments".

```template credential
header: <unit> key
question: So I can run <unit> with its real <what it reaches>, I need <NAME> stored on this machine. Run `<step>` in your own terminal and paste it when it asks, then pick Done.
- Done: I check that it is stored, then carry on.
- Skip: I leave it out, and the close lists it as still needed.
```

When a file the engineer already has holds it, the question offers that file first, never its value.

```template credential-found
header: <unit> key
question: So I can run <unit> with its real <what it reaches>, I need <NAME> stored on this machine. Which one should I store?
- Use the one in <file> (Recommended): I store <NAME> from that file, without showing it.
- I'll set my own: Run `<step>` in your own terminal and paste it when it asks, then pick this.
- Skip: I leave it out, and the close lists it as still needed.
```

### Project-wide setup

```template project-wide
header: Project-wide
multiSelect: true
question: To work alongside you, I need the tools your team shares: your GitHub issues, where you share documents, and your chat app. Which should I set up?
- Work tracking: Read, create and update this repo's GitHub issues with your GitHub sign-in.
- Document sharing: Read your docs, and share my designs and reports for your review.
- Slack: Talk to ob through Slack direct messages with its bot.
- Discord: Talk to ob in a private channel of your Discord server, with its bot.
```

A machine's command center uses one chat app. When the engineer picks both Slack and Discord, ask the
`chat app` question next, in the same prompt:

```template chat-app
header: Chat app
question: The command center on this machine talks in one chat app. Which one?
- Slack: Direct messages with its bot in your Slack workspace.
- Discord: A private channel in your Discord server.
```

Work tracking is left out when the repo's remote is not on GitHub. With Node.js below 24 on this machine,
Slack's description is "Talk to ob through Slack messages. Needs Node.js 24, which you install with one
step.", and Discord's says the same with Discord. After the pick, that step is `! nvm install 24`, as the
sign-in step below.

The documents question follows its pick in the same prompt.

```template documents
header: Documents
question: So I can read your docs and share write-ups for review, I need your document tool. Where do you share documents?
- Claude artifact pages: Private claude.ai pages that you share when you choose. Needs Claude Code signed in with a claude.ai account.
- Notion: Needs a Notion sign-in, which you finish in your browser right after.
- Google Docs: Needs a Google sign-in, and a Google OAuth client of your own that you create once.
```

The tool the repo points to moves to the top and takes "(Recommended)" after its label. With no such
tool, no option is recommended. A tool already working from an earlier sitting takes "Working: `<tool>`"
as its description.

### An out-of-date ob

Asked in the same prompt as the project-wide menu, only when `ob services status` says ob is out of date on
this machine and automatic updates are not on.

```template updates
header: Update ob
question: A newer ob is out, and this machine runs an older one. How should I update it?
- Turn on auto-update (Recommended): Update now, then keep ob, its environments tool and its Slack command center current by themselves, never while an environment is changing or a Slack session is mid-turn.
- Update once right now: Update all three now, and ask again the next time ob is out of date.
- Skip update: Keep the current version for now.
```

### The units

Asked only when the repo has two or more units, four units a question.

```template units
header: Units
multiSelect: true
question: To work well in this repo, I need to set up how each part of it is checked, run, shipped and watched. Which parts should I set up?
- <unit>: <its folders>
- <unit>: <its folders>
```

Each option is one unit: its name as the label, and its folders as the description, so the engineer knows
which code it means, such as `api` with `services/api/` or `web` with `apps/web/ and packages/ui/`. A
unit's description never explains what the unit does.

### What to set up for a unit

One question for each picked unit, offering only the activities that apply to it. In a repo of one unit,
`<unit>` is the project's name. Each option is named after the skill it gives.

```template activities
header: <unit>
multiSelect: true
question: So I can work on <unit> the way you do, I need to know which of its work to set up. What should I set up for <unit>?
- Checks: Its lint, type checks, tests and anything else that finds a problem without running it.
- Run: Start a running copy of <unit> and use it, to try each change before it merges.
- Deploy: Ship a merged change, and read which version each environment runs.
- Observe: Read its logs, traces, metrics and feature flags where it runs.
```

A header holds at most 12 characters, so a longer unit name is cut to fit, such as `payments-api` for
`payments-api-gateway`.

### Where heavy work happens

One question for the whole project, asked when any unit picked Checks or Run. The answer holds for every
unit, and for build, run and check alike.

```template heavy-work
header: Heavy work
question: Building, running and checking <project> can use a lot of CPU, memory and disk. Where should I do that work?
- On this machine: Good for a light project with one session at a time.
- In the cloud, on Pixie: The hosted service built by ob's creator. Good for a heavy project, or many agents working at once.
```

Neither option is recommended, since only the engineer knows what this machine should carry. When a unit
has no launch command of its own and Docker is missing here, the first description ends "Needs Docker,
which you install with one step."; when Docker is there but needs a group change, it ends "Needs one step
with sudo to let you run Docker." When the environment tool is missing or older than the plugin's, the
second description ends "Needs the environment tool, which I install." No question asks which cloud,
which machines or whose account Pixie uses: those are set on the Pixie platform.

Right after a pick of Pixie, unless this machine is already signed in:

```template pixie-sign-in
header: Pixie sign-in
question: So I can do the heavy work on Pixie, I need this machine signed in to it. Run `! pixie-env login`, approve the sign-in in your browser, then pick Done.
- Done: I check the sign-in, then carry on.
- Use this machine instead: I do the heavy work here.
```

On a machine with no local browser the step is `! pixie-env login --no-browser`. After Done, one line
gives the result: "Signed in to Pixie."

### A step only the engineer can do

A sign-in, or an install that needs root, asked right where it is needed. `<step>` is the exact command,
which the engineer types into Claude Code's prompt, such as `! gh auth login` or `! pixie-env login`. For
an install, "I need you signed in" becomes "I need `<tool>` installed".

```template sign-in
header: <tool>
question: So I can <what the tool lets ob do>, I need you signed in. Run `<step>`, then pick Done.
- Done: I check that it works, then carry on.
- Skip: I set up everything else, and the close lists <tool> as still needed.
```

For example: "So I can run `api` on Pixie's hosted service, I need you signed in. Run
`! pixie-env login`, then pick Done."

After a tool's proof, one line gives the result, such as "GitHub issues works: I read one of this repo's
issues." or "GitHub works: you can push to this repo."

### Homework

The last line of round one, once every pick is made. `<units>` names every picked unit, or the project in
a repo of one unit.

```template homework
text: Starting now on <units>. You can step away: I'll ask nothing more until I've set up all I can without you.
```

## Round two

Round two opens with the status table below, then asks one question at a time, the most consequential
first. Each question is alone in its prompt. After each answer comes one line on what it changed, such as
"The control plane now starts on Pixie, and I signed in to it as a test user.", and then the next
question. With a setup work record, each question is recorded as a blocker right before its prompt, with
the same text and option labels (`command-center.md` §7), so the engineer can answer it in Slack too.

**A round-two question is a problem ob could not settle by itself**: a choice only a person can make, such
as which of two documented deploy routes the team uses, or a step only a person can do, such as storing a
secret or an install that needs sudo. It is never a question about where something runs, which checks to
set up, or anything the repo or a run can answer.

**Write each question from its parked item.** The item's `why` is the opening clause, its `need` is the
ask, and each option's `leadsTo` is that option's description. The header names the unit and the subject
in 12 characters or fewer, such as `api deploy`.

```text
So /ob:build can ship a merged change to web, I need its deploy route. Which one does your
team use?

  1. The deploy workflow
     The GitHub Actions job that deploys each merge to main.
  2. kamal deploy by hand
     The command you run from your machine, with your own server keys.
```

**A credential the lane found** offers to use it, naming where it is and never its value, then the
engineer's own, then Skip.

```text
So I can try web's signed-in pages, I need a Stripe test key in web's environment. Which key should it
use?

  1. Use the one in ~/.acme-e2e/stripe.env (Recommended)
     I store STRIPE_SECRET_KEY from that file for web's environment, without showing it.
  2. I'll set my own
     Run `pixie-env secret set STRIPE_KEY` in your own terminal and paste the key when it asks, then
     pick this.
  3. Skip
     web runs signed out only, and the close lists the key as still needed.
```

**A credential nobody has yet** gives the command that stores it, with Done and Skip. The command is
always the store's own, run in the engineer's own terminal, which asks for the value without showing it:
`pixie-env secret set <NAME>` on Pixie's service, or the place's own store elsewhere. It is never a `!`
command in Claude Code's prompt, which has no terminal to ask in. A Claude Code token is always
`CLAUDE_CODE_OAUTH_TOKEN`, made with `claude setup-token`, never an API key.

```text
So I can try the command center's sessions, I need a Claude Code token in its environment. Run
`claude setup-token`, then `pixie-env secret set CLAUDE_CODE_OAUTH_TOKEN` in your own terminal and
paste the token when it asks, then pick Done.

  1. Done
     I check the token is stored, then try the sessions.
  2. Skip
     The command center runs without sessions, and the close lists the token as still needed.
```

**A missing credential is never folded into another question's option.** An option such as "Add it"
never says the unit runs with an integration off, such as "It has no Slack connection": the credential is
its own question, as above, and only its Skip says what goes untried.

**A unit that can't run where the engineer picked** says what stops it and offers the ways on, never a
place the engineer didn't pick as if it were the same: "So I can try ob's plugin on Pixie's hosted
service, I need a Claude Code session there, which needs a container with Claude Code installed. Should I
add one?"

**A broken build is two questions**, one after the other. The first offers "Fix it now" and Skip: "So I can
check each change to `worker` before it merges, I need its build working. Should I fix the build now?",
with "I open one pull request with the fix and a test for it." for Fix it now. After Fix it now, the second
asks where to check the fix: "So I know the fix works the way you use `worker`, I need a place to check it.
Where should I check it?"

**Never write an account of the work.** A question never says "I read", "I ran", "I found" or "the repo
has". Where the engineer needs a fact to choose, an option's description carries it as what that pick
does, such as "The command the README gives, run from your machine."

**Check each question before you ask it.** Write it to `<run>/questions/<id>.md`, header, question and
options as the engineer will see them, then run `ob prose check` and
`ob prose read <run>/questions/<id>.md --reader owner --job "${CLAUDE_SKILL_DIR}/references/question-job.md"`.
A question that fails is written again, at most twice.

## The status table

Round two opens with it, and the close repeats it. One table holds the project-wide tools, one row a
tool. The other holds the units, one row a unit, with a column for each activity. Each cell is one of
Working, Blocked, Needs you, Not picked or Not needed; in the close, Needs you is gone, Working at the
desk only joins them, and a cell that is not working takes the number of its open issue.

| Project-wide | Status |
| --- | --- |
| Source control | Working: GitHub |
| Work tracking | Working: GitHub issues |
| Document sharing | Working: `<tool>` |
| Slack | Working: direct messages with the bot |

| Unit | Checks | Run | Deploy | Observe |
| --- | --- | --- | --- | --- |
| `<unit>` | Working | Blocked (1) | Working | Not needed |

## The close

One message, in this order, after the machine check and once the setup's pull request is open:

1. **The status table**, as above, with the command center's line right under it when the sitting reached
   its step.
2. **What's still needed**: each open issue as one numbered sentence, naming the work and, when it is the
   engineer's, the exact step. For example: "1. web's signed-in pages need a Stripe test key: run
   `pixie-env secret set STRIPE_KEY` in your own terminal, then `/ob:hello` again."
3. **The setup's pull request**: its link and what it holds. For example: "The setup is in one pull
   request: #214. It holds the project profile, `.ouroboros/profile.yaml`, and 6 skills, as templates
   under `.ouroboros/skills/` and rendered under `.claude/skills/`."

Then the `save` question, alone in its prompt.

```template save
header: Save setup
question: The setup works on this machine, but nobody else's sessions get it until its pull request merges. Should I save it?
- Approve and merge (Recommended): I merge <pull request> into <trunk>.
- Leave it open: You review and merge it yourself.
- Discard: I close it and remove the files.
```

After the answer, one line says what the save did, such as "Merged. ob is set up for `<project>`.", and
the sitting ends on **Try it out**: one real task to try the setup on, with the command to type: a
check's finding, else the newest open ticket labelled as a good first issue, else a small change for
`/ob:build`. For example: "Try it out with a small real task. One lint finding in `web` is a good first
one: `/ob:build fix the unused import lint finding in web/app/models/order.rb`". After Discard there is no
Try it out.
