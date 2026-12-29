# build-bench: set up each case's ob profile before the run

`/ob:build` is meant to verify its work in an environment of the project's own. In build-bench it never could: no case
repository had been set up with `/ob:hello`, and a session had no way to launch an environment. This design adds a
setup step that runs `/ob:hello` once for each case and saves the result, and gives a session a safe way to launch the
environment that setup describes.

## The three parts

1. **The setup.** `setup-profiles.mjs --case <id>` starts a case the way a run does: a hosted environment holding the
   repository at the base commit behind the filtering proxy. There it types `/ob:hello` and nothing else. The issue's
   text never enters that environment.
2. **The proof.** After `/ob:hello` ends, the same command makes a second, clean checkout at the base commit, applies
   only the saved files, launches the environment with the profile's own command and runs each unit's driver. No model
   takes part. A case is proven only when that passes. A unit `/ob:hello` offers no Run for, such as a library, has
   nothing to run and doesn't count. What Pixie itself breaks off is tried again, and `--prove` proves a saved setup
   again without a session.
   A setup that came out with a unit missing is completed with `--gap`: the saved setup is applied, the session is typed
   `/ob:hello gap <what gaps.json says of the case>`, and the whole setup is proven and saved again.
3. **The use.** `--mode ob` commits the saved files on top of the base commit before the session starts. The session's
   own change is measured from that commit, so the setup never counts as its work.

A saved setup is one patch and one JSON file for each case, in `tests/ouroboros/build-bench/profiles/<id>/`. It is a
patch and not a folder of files so that Claude Code, working in this repository, never loads another project's skills.

## How a session launches an environment

```text
 case's box (hosted environment)          this machine                         hosted service
 pixie-env -> envd.sock  ── tunnel ──►  broker ── limited token ──► envd ──►  the project's environment
 curl, Chrome -> :7480   ── tunnel ──►  broker ── this case only ──► gateway ─►  its web pages
```

The box runs the real `pixie-env` program. Its socket leads through a tunnel to a broker on this machine, which the
bench starts as a process of its own for each running case. The broker:

- calls envd with a token limited to the case's own project, `bbprof-<case id>`, which holds nothing else;
- copies the session's worktree here as a git pack of what differs from the base commit, and launches from that copy,
  so a session can never name a folder of this machine;
- adds the filter below to the copy before it launches;
- forwards web requests only to this case's own environments;
- keeps a case to two environments, and takes them down when the case ends.

### Choices not taken

- **The owner's sign-in in the box.** It has no smaller scope than the whole account, and the session runs with
  permission prompts off.
- **Docker inside the box.** The hosted service refuses privileged containers for every project. Going around that
  over SSH would give the session control of the machine under it.

## The filter in the launched environment

A hosted environment has open internet, where the real fix is one request away. The broker's copy therefore gets
everything below in one folder of its own, `.bench-proxy/`, and the project's own Dockerfiles stay as they were:

- **For running services:** a `bench-proxy` service running the same two proxy rules as the box. Every service built
  from the repository gets the proxy variables and the proxy's certificate.
- **For image builds:** each build step starts the same proxy inside itself and stops it at the end, because a build
  machine cannot reach the box. The step's proxy variables point only at that proxy, so a step that misses it fails
  instead of reaching the open network.

The project's own repository stays blocked, with one exception: the files of a commit that the base itself names by its
full id. Such a commit is older than the base, so it can't hold the fix, and a docs site may need it to build.

An image of the project itself, a build step that fetches its repository, a remote build context or an inline
Dockerfile is refused, with the reason.

The strength is the same as the box's today: programs that ignore the proxy variables are not stopped.

## Answers to /ob:hello's questions

Preset, the same for every case: every unit; Checks and Run; heavy work on Pixie; no shared tools beyond the
repository; leave the setup's pull request open; Skip for anything a person would have to do, such as a sign-in or an
install, and for a fix to the project's own code. What the session offers to do itself, it does. Any other question takes
its recommended option, or "your recommendation" when it has none.

No case owns a key or an account of a service its project uses. The first version answered Skip there too, and nine of
the twenty setups came out with a unit that never ran. Now the engineer asks for a stand-in:

- **Another company's service** (OpenAI, GitHub, Expensify's API): the session writes a small stand-in, runs it as a
  service of the project's environment, and says in the run skill that it is one and what it can't show. `/ob:hello`
  never does this by itself. It does it here because the engineer says so in words.
- **Claude Code**: the bench has a token of its own, so nothing is faked. The broker stores it as a secret of the case's
  project, `CLAUDE_CODE_OAUTH_TOKEN`, when it starts, and removes it when it stops.

Deploy and Observe are left out because they need accounts no case has, and building needs neither.

## What a failed launch shows

Pixie leaves a failed start's output on the environment's machine, where a signed-in person reads it over ssh. The box
has no sign-in, so the broker reads it there and puts it in the answer. A failed image build shows no log to anyone.

## Remote and pull requests

A case has an `origin` with the project's real address. The proxy answers git requests for that address from a bare
copy inside the box, which holds only the base commit. The bench's stand-in for `gh` keeps pull requests and merges
them. All modes get this, so no way of building has an advantage from it.

## Keeping the proxy alive

The case's driver starts the proxy again whenever it dies, so `pkill -f mitmdump` costs a session a few seconds.

## Environments used

A case holds two at once: its box and its project's environment. The setup runs six cases at a time, 12 of the plan's
20, and leaves the rest to other runs. Six cases at a time starts enough
environments in a full run to reach the point, at about 70, where envd lost every hosted environment of the machine.
yiouli/ouroboros#101 fixed that in envd.

All hosted environments share one address, and Docker Hub allows an address 100 signed-out downloads an hour. envd took
its gateway's image from there for every environment, so the whole service stopped starting environments past that.
yiouli/ouroboros#104 takes the same image from Amazon's registry.

## When a session doesn't end by itself

ob holds a session open while a helper of /ob:hello still has a "running" note. A helper can leave that note behind, so
the hold counts for at most 90 quiet minutes. A setup session is stopped after six hours, and what it had committed by
then is saved and proven like any other.

## What the use was checked for

A real `--mode ob` run runs no `/ob:hello`, tests its change in the project's own environment and opens its pull
request. How it ends is reported and not required: three of the first four runs ended blocked, and the one from merged
`main` ended done.
