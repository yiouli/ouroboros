#!/usr/bin/env python3
"""Audit which Claude Code customizations local sessions actually loaded.

Pipeline (each stage writes a file the next reads, so any stage can be rerun alone):
  scan      transcripts -> events.jsonl   (one line per transcript, what it loaded)
  classify  events      -> items.json     (one entry per unique item, with its home)
  judge     items       -> judged.json    (claude -p verdict per in-scope item)
  report    judged      -> <prefix>-full.md (raw) and <prefix>.md (readable)
  run       all four in order

Item kinds:
  context   CLAUDE.md / AGENTS.md / rules / @-imports auto-loaded into a session
  skill     skill loads (invoked_skills, Skill tool calls, slash commands, base-dir text)
  read_doc  on-demand Read of a guidance-looking markdown file
  hook      a hook command that fired (success, cancelled, blocking, stop summaries)
  agent     a subagent type that was spawned, plus user-level and plugin agent definitions
  mcp       an MCP server whose tools were called

Plugins: a skill or agent invoked as `<plugin>:<name>` (for example `pixie-swe:create-pr`) is
resolved to the plugin's own directory when the plugin is installed (installed_plugins.json under
the config home), listed in the profile's plugin_dirs, or seen as a skill base directory in the
transcripts. Hook commands written with ${CLAUDE_PLUGIN_ROOT} resolve the same way, and MCP servers
named plugin_<plugin>_<server> are plugin servers.

Profile: --profile takes a profile.json path, a directory holding one, or the name of a profile
shipped in this skill (only the _dummy test fixture). Without --profile the project profile at
<repo root>/.pixie-swe/customization-audit/profile.json is used when the current directory is in
a git repo that has one; otherwise a minimal default profile (no tracked roots, ~/.claude).

Home statuses:
  tracked          realpath is inside a tracked root (the profile's source of truth)
  tracked-mirror   a byte-identical copy exists under a tracked root
  tracked-drift    a tracked root has a same-named copy whose content differs
  repo:<ref>       tracked in a profile repo on that ref (first matching ref wins)
  repo-commit      only reachable from an old commit in a profile repo
  repo-untracked   sits in a profile repo checkout but no ref tracks it
  local-untracked  exists on disk, nothing tracks it
  gone             no longer exists anywhere the audit can see
  plugin           ships inside an installed or synced plugin; its marketplace is its home
  builtin          bundled or built-in command; out of scope for placement
"""
import argparse
import concurrent.futures
import datetime as dt
import difflib
import hashlib
import json
import os
import re
import shlex
import subprocess
import sys
import time
from collections import Counter, defaultdict
from multiprocessing import Pool
from pathlib import Path

ENGINE = Path(__file__).resolve().parent.parent
HOME = os.environ.get("AUDIT_HOME") or str(Path.home())
KINDS = ("context", "skill", "read_doc", "hook", "agent", "mcp")
UNTRACKED_EXCLUDES = ("tracked", "tracked-mirror", "builtin", "plugin")
PROJECT_PROFILE_REL = ".pixie-swe/customization-audit"
DEFAULT_PROFILE = {"name": "default", "tracked_roots": [], "config_home": "~/.claude"}
PLUGIN_ROOT_RE = re.compile(r"\$\{?CLAUDE_PLUGIN_ROOT\}?/")

CONTENTS_RE = re.compile(r"Contents of (/[^\s]+?) \(")
BASEDIR_RE = re.compile(r"Base directory for this skill: (/[^\s\\\"]+)")
CMD_RE = re.compile(r"<command-name>/?([^<\s]+)</command-name>")
DOC_RE = re.compile(r"(/\.claude/|/AGENTS\.md$|/CLAUDE\.md$|/SKILL\.md$|/steering/|/skills/|/\.cursor/rules/|/rules/[^/]+\.md$)")
HOOK_TYPES = {"hook_success", "hook_cancelled", "hook_blocking_error", "hook_additional_context", "hook_system_message"}
# An absolute interpreter path (`/usr/bin/node /x/hook.js`) is not the hook; the script after it is.
INTERPRETER_RE = re.compile(r"^(node|nodejs|bun|deno|tsx|ts-node|npx|uv|uvx|python[0-9.]*|pypy[0-9.]*|ruby|perl|php|"
                            r"bash|sh|zsh|dash|fish|env)$")
SYSREM_RE = re.compile(r"<system-reminder>.*?</system-reminder>", re.S)
LOAD_ATTACHMENTS = {"invoked_skills", "instructions", "nested_memory"}


# ---------------------------------------------------------------- config

def load_env_file(path):
    out = {}
    if not path.is_file():
        return out
    for line in path.read_text().splitlines():
        m = re.match(r"^\s*([A-Z_][A-Z0-9_]*)=(.*)$", line)
        if m:
            out[m.group(1)] = m.group(2).strip().strip("'\"")
    return out


def expand(p):
    if p.startswith("~/"):
        return HOME + p[1:]
    return p.replace("$HOME", HOME)


def expand_re(rx):
    if rx.startswith("^~/"):
        return "^" + re.escape(HOME) + "/" + rx[3:]
    return rx


PROFILE_KEYS = {"name", "tracked_roots", "tracked_skill_dirs", "tracked_worktree_patterns", "tracked_skip_dirs",
                "config_home", "repos", "builtin_names", "noise", "skip_candidate_re", "doctrine_file",
                "tracked_label", "plugin_dirs"}
REPO_KEYS = {"name", "path", "refs", "worktree_patterns"}


def git_toplevel():
    try:
        r = subprocess.run(["git", "rev-parse", "--show-toplevel"], capture_output=True, text=True)
    except OSError:
        return None
    return r.stdout.strip() if r.returncode == 0 and r.stdout.strip() else None


def find_profile(spec):
    """Profile file for a --profile spec, or None for the built-in default profile."""
    if not spec:
        top = git_toplevel()
        pfile = Path(top) / PROJECT_PROFILE_REL / "profile.json" if top else None
        if pfile and pfile.is_file():
            return pfile
        print(f"audit: no {PROJECT_PROFILE_REL}/profile.json in this repo; using the default profile "
              "(no tracked roots, config home ~/.claude)", file=sys.stderr)
        return None
    if spec == "none":
        return None
    if "/" in spec or spec.endswith(".json"):
        p = Path(expand(spec))
        pfile = p if p.is_file() else p / "profile.json"
    else:
        pfile = Path(os.environ.get("AUDIT_PROFILES_DIR") or ENGINE / "profiles") / spec / "profile.json"
    if not pfile.is_file():
        sys.exit(f"audit: unknown profile '{spec}' (no {pfile})")
    return pfile


def load_profile(spec):
    pfile = find_profile(spec)
    pdir = pfile.parent if pfile else None
    prof = json.loads(pfile.read_text()) if pfile else dict(DEFAULT_PROFILE)
    name = prof.get("name", spec)
    unknown = set(prof) - PROFILE_KEYS
    if unknown:
        sys.exit(f"audit: profile '{name}' has unknown keys {sorted(unknown)}")
    for key in ("name", "tracked_roots", "config_home"):
        if key not in prof:
            sys.exit(f"audit: profile '{name}' is missing required key '{key}'")
    for repo in prof.get("repos", []):
        bad = set(repo) - REPO_KEYS
        if bad or not {"name", "path", "refs"} <= set(repo):
            sys.exit(f"audit: profile '{name}' repo entry {repo.get('name')} is malformed")
    core = load_env_file(ENGINE / "core.env")
    prof["_core"] = core
    prof["tracked_roots"] = [expand(p) for p in prof["tracked_roots"]]
    prof["tracked_skill_dirs"] = [expand(p) for p in prof.get("tracked_skill_dirs", [])]
    prof["config_home"] = expand(prof["config_home"])
    prof["tracked_worktree_patterns"] = [re.compile(expand_re(r)) for r in prof.get("tracked_worktree_patterns", [])]
    prof["tracked_skip_dirs"] = set(prof.get("tracked_skip_dirs", [])) | set(core.get("TRACKED_SKIP_DIRS", "").split())
    prof["builtin_names"] = set(prof.get("builtin_names", [])) | set(core.get("BUILTIN_NAMES", "").split())
    prof["noise"] = set(prof.get("noise", []))
    prof["skip_candidate_re"] = [re.compile(r) for r in prof.get("skip_candidate_re", [])]
    prof["tracked_label"] = prof.get("tracked_label", "tracked root")
    prof["plugin_dirs"] = [expand(p) for p in prof.get("plugin_dirs", [])]
    for repo in prof.get("repos", []):
        repo["path"] = expand(repo["path"])
        pats = repo.get("worktree_patterns", []) + ["^" + re.escape(repo["path"]) + "/(.*)$"]
        repo["worktree_patterns"] = [re.compile(expand_re(r)) for r in pats]
    doctrine = prof.get("doctrine_file")
    prof["doctrine"] = (pdir / doctrine).read_text() if doctrine and pdir else ""
    return prof


# ---------------------------------------------------------------- scan

def walk_strings(obj):
    if isinstance(obj, str):
        yield obj
    elif isinstance(obj, dict):
        for v in obj.values():
            yield from walk_strings(v)
    elif isinstance(obj, list):
        for v in obj:
            yield from walk_strings(v)


def text_of(content):
    if isinstance(content, str):
        return content
    if not isinstance(content, list):
        return ""
    return "\n".join(b.get("text", "") for b in content if isinstance(b, dict) and b.get("type") == "text")


def hook_script(command):
    """Reduce a hook command line to the script it runs, so one hook is one item."""
    if not command:
        return None
    try:
        parts = shlex.split(command.replace("$HOME", HOME))
    except ValueError:
        parts = command.split()
    paths = [p for p in parts if "/" in p and not p.startswith("-")]
    for part in paths:
        if not INTERPRETER_RE.match(Path(part).name):
            return expand(part)
    if paths:
        return expand(paths[-1])
    return command.strip() or None


def strip_tool_results(msg):
    """Slash commands are only real in user-typed text, never inside a tool's echoed output."""
    if isinstance(msg, dict) and isinstance(msg.get("content"), list):
        return {**msg, "content": [b for b in msg["content"] if not (isinstance(b, dict) and b.get("type") == "tool_result")]}
    return msg


def tool_results(msg):
    if isinstance(msg, dict) and isinstance(msg.get("content"), list):
        return [b for b in msg["content"] if isinstance(b, dict) and b.get("type") == "tool_result"]
    return []


class SessionScan:
    def __init__(self, cutoff, max_samples):
        self.counts = Counter()
        self.samples = defaultdict(list)
        self.last_user = ""
        self.cutoff = cutoff
        self.max_samples = max_samples

    def add(self, kind, key, *extra):
        if key:
            self.counts[(kind, key) + tuple(extra)] += 1

    def sample(self, kind, key, ts, args):
        bucket = self.samples[f"{kind}\t{key}"]
        if len(bucket) < self.max_samples:
            bucket.append({"ts": ts, "args": (args or "")[:400], "user": self.last_user[:300]})

    def attachment(self, att, obj):
        t = att.get("type")
        if t == "instructions":
            for f in att.get("files", []):
                self.add("context", f.get("path"), "ctx_auto")
        elif t == "nested_memory":
            self.add("context", att.get("path"), "ctx_nested")
        elif t == "invoked_skills":
            for s in att.get("skills", []):
                m = BASEDIR_RE.search(s.get("content") or "")
                self.add("skill", s.get("name"), s.get("path") or "invoked_skills", m.group(1) if m else None)
        elif t in HOOK_TYPES:
            self.add("hook", hook_script(att.get("command")) or f"event:{att.get('hookName') or att.get('hookEvent')}",
                     att.get("hookEvent") or "")

    def tool_use(self, block, ts):
        name, inp = block.get("name") or "", block.get("input") or {}
        if name == "Skill":
            self.add("skill", inp.get("skill"), "tool_use", None)
            self.sample("skill", (inp.get("skill") or "").split(":")[-1], ts, str(inp.get("args", "")))
        elif name in ("Agent", "Task"):
            sub = inp.get("subagent_type") or "general-purpose"
            self.add("agent", sub, "tool_use")
            self.sample("agent", sub, ts, inp.get("description") or inp.get("prompt", "")[:200])
        elif name == "Read":
            p = inp.get("file_path") or ""
            if p.endswith(".md") and DOC_RE.search(p) and "/memory/" not in p:
                self.add("read_doc", p, "read")
        elif name.startswith("mcp__"):
            self.add("mcp", name.split("__")[1], "tool_use")

    def strings(self, obj, msg, att, ts):
        """Load markers in message text. A tool's echoed output (a Read of a transcript or of this
        script) is not a load, so only an injected <system-reminder> counts inside a tool result."""
        source = msg if msg is not None else att
        own = strip_tool_results(source)
        reminders = [seg for s in walk_strings(tool_results(source)) for seg in SYSREM_RE.findall(s)]
        for s in list(walk_strings(own)) + reminders:
            if "Contents of /" in s:
                for m in CONTENTS_RE.finditer(s):
                    self.add("context", m.group(1), "ctx_text")
        for s in walk_strings(own):
            if "Base directory for this skill" in s:
                for m in BASEDIR_RE.finditer(s):
                    self.add("skill", Path(m.group(1)).name, "basedir_text", m.group(1))
            if "<command-name>" in s:
                for m in CMD_RE.finditer(s):
                    self.add("skill", m.group(1), "slash_command", None)
                    self.sample("skill", m.group(1).split(":")[-1], ts, "")

    def line(self, obj):
        ts = obj.get("timestamp")
        if self.cutoff and ts and ts < self.cutoff:
            return
        att = obj.get("attachment")
        msg = obj.get("message")
        content = msg.get("content") if isinstance(msg, dict) else None
        if obj.get("type") == "user" and isinstance(msg, dict):
            text = text_of(content).strip()
            if text and "<command-name>" not in text and not text.startswith("<"):
                self.last_user = text
        if obj.get("subtype") == "stop_hook_summary":
            for info in obj.get("hookInfos") or []:
                self.add("hook", hook_script(info.get("command")), "Stop")
        if isinstance(att, dict):
            self.attachment(att, obj)
            if att.get("type") in LOAD_ATTACHMENTS | HOOK_TYPES:
                return
        if isinstance(content, list):
            for b in content:
                if isinstance(b, dict) and b.get("type") == "tool_use":
                    self.tool_use(b, ts)
        if obj.get("type") in ("user", "attachment", "system"):
            self.strings(obj, msg, att, ts)


def scan_file(job):
    path, cutoff, max_samples, cwd_re = job
    meta = {"cwd": None, "first_ts": None, "sidechain": "/subagents/" in path}
    scan = SessionScan(cutoff, max_samples)
    try:
        with open(path, "rb") as fh:
            for raw in fh:
                try:
                    obj = json.loads(raw)
                except Exception:
                    continue
                if not isinstance(obj, dict):
                    continue
                meta["cwd"] = meta["cwd"] or obj.get("cwd")
                meta["first_ts"] = meta["first_ts"] or obj.get("timestamp")
                scan.line(obj)
    except OSError as e:
        return {"file": path, **meta, "rows": [], "samples": {}, "err": str(e)}
    if cwd_re and not re.search(cwd_re, meta["cwd"] or ""):
        return None
    rows = [list(k) + [c] for k, c in scan.counts.items()]
    return {"file": path, **meta, "rows": rows, "samples": dict(scan.samples), "err": None}


def cmd_scan(a):
    projects = Path(expand(a.projects_dir))
    cutoff = window_cutoff(a)
    files = [str(p) for p in projects.rglob("*.jsonl")]
    if cutoff:
        floor = dt.datetime.fromisoformat(cutoff.replace("Z", "+00:00")).timestamp() - 86400
        files = [f for f in files if os.path.getmtime(f) >= floor]
    print(f"scan: {len(files)} transcripts under {projects}" + (f" since {cutoff[:10]}" if cutoff else ""), file=sys.stderr)
    jobs = [(f, cutoff, a.max_samples, a.cwd_match) for f in files]
    n = 0
    with Pool(max(1, a.workers)) as pool, open(a.out, "w") as w:
        for res in pool.imap_unordered(scan_file, jobs, chunksize=4):
            if res is None or not (res["rows"] or res["err"]):
                continue
            w.write(json.dumps(res) + "\n")
            n += 1
    print(f"scan: {n} transcripts with loads -> {a.out}", file=sys.stderr)


def window_cutoff(a):
    if getattr(a, "since", None):
        return a.since + ("T00:00:00Z" if len(a.since) == 10 else "")
    if getattr(a, "days", None):
        t = dt.datetime.now(dt.timezone.utc) - dt.timedelta(days=a.days)
        return t.strftime("%Y-%m-%dT%H:%M:%SZ")
    return None


# ---------------------------------------------------------------- plugins

def plugin_manifest_root(path, max_up=8):
    """(plugin name, plugin root) for a path inside a plugin (a dir holding .claude-plugin/plugin.json)."""
    p = Path(path)
    for anc in [p, *p.parents][:max_up]:
        mf = anc / ".claude-plugin" / "plugin.json"
        if mf.is_file():
            return (read_json(mf).get("name") or anc.name), str(anc)
    return None, None


class Plugins:
    """Where each plugin lives, so `<plugin>:<name>` and ${CLAUDE_PLUGIN_ROOT} resolve to real files.

    Sources: Claude Code's installed_plugins.json, the profile's plugin_dirs (plugins loaded with
    --plugin-dir), and any skill base directory seen in the transcripts that sits inside a plugin.
    Synced skills (claude.ai organization skills under skills/synced/) are indexed by bare name."""

    def __init__(self, prof, basedirs=()):
        self.ch = prof["config_home"]
        self.roots = {}
        data = read_json(Path(self.ch) / "plugins" / "installed_plugins.json")
        for name, entries in (data.get("plugins") or {}).items():
            for e in entries if isinstance(entries, list) else [entries]:
                if isinstance(e, dict) and e.get("installPath"):
                    self.roots.setdefault(name.split("@")[0], expand(e["installPath"]))
        for d in list(prof.get("plugin_dirs", [])) + sorted(set(basedirs)):
            name, root = plugin_manifest_root(d)
            if name:
                self.roots.setdefault(name, root)
        self.synced = {}
        for sk in sorted(Path(self.ch, "skills", "synced").glob("*/*/SKILL.md")):
            self.synced.setdefault(sk.parent.name, str(sk.parent))

    def skill(self, ns, bare):
        root = self.roots.get(ns)
        if root:
            for cand in (Path(root) / "skills" / bare, Path(root) / "commands" / f"{bare}.md"):
                if cand.exists():
                    return str(cand)
            return None
        return self.synced.get(bare)

    def agent(self, ns, bare):
        root = self.roots.get(ns)
        p = Path(root) / "agents" / f"{bare}.md" if root else None
        return str(p) if p and p.is_file() else None

    def hook(self, script):
        """${CLAUDE_PLUGIN_ROOT}/rel -> the one known plugin file at rel, else a plugin: key."""
        m = PLUGIN_ROOT_RE.match(script)
        if not m:
            return None
        rel = script[m.end():]
        hits = sorted({str(Path(r) / rel) for r in self.roots.values() if (Path(r) / rel).is_file()})
        return hits[0] if len(hits) == 1 else "plugin:" + script

    def owner(self, path):
        """Plugin name for a path inside the config home's plugin store, 'synced' for synced skills."""
        store = self.ch + "/plugins/"
        if path.startswith(store):
            name, _ = plugin_manifest_root(path)
            if name:
                return name
            parts = path[len(store):].split("/")
            if parts[0] == "cache" and len(parts) > 2:
                return parts[2]
            if parts[0] == "marketplaces" and len(parts) > 3 and parts[2] == "plugins":
                return parts[3]
            return parts[0]
        if path.startswith(self.ch + "/skills/synced/"):
            return "synced"
        return None

    def configured(self):
        """(kind, key) for the agents and command hooks every known plugin defines."""
        out = []
        for _, root in sorted(self.roots.items()):
            r = Path(root)
            if (r / "agents").is_dir():
                out += [("agent", str(p)) for p in sorted((r / "agents").glob("*.md"))]
            hooks = read_json(r / "hooks" / "hooks.json").get("hooks")
            if not isinstance(hooks, dict):
                inline = read_json(r / ".claude-plugin" / "plugin.json").get("hooks")
                hooks = inline if isinstance(inline, dict) else {}
            for groups in hooks.values():
                for g in groups if isinstance(groups, list) else []:
                    for h in g.get("hooks", []):
                        script = hook_script(h.get("command"))
                        if script:
                            script = PLUGIN_ROOT_RE.sub(root.rstrip("/") + "/", script)
                            if script.startswith("/"):
                                out.append(("hook", script))
        return out


# ---------------------------------------------------------------- classify

def sh(args, cwd=None, stdin=None):
    r = subprocess.run(args, cwd=cwd, capture_output=True, input=stdin)
    return r.returncode, r.stdout


def sha(b):
    return hashlib.sha256(b).hexdigest()


class Classifier:
    def __init__(self, prof, plugins):
        self.p = prof
        self.plugins = plugins
        self.by_sha, self.by_name = {}, defaultdict(list)
        for root in prof["tracked_roots"]:
            self._index(root)

    def _index(self, root):
        limit = int(self.p["_core"].get("MAX_INDEX_BYTES", "2000000"))
        for dp, dns, fns in os.walk(root):
            dns[:] = [d for d in dns if d not in self.p["tracked_skip_dirs"]]
            for fn in fns:
                path = os.path.join(dp, fn)
                try:
                    if os.path.getsize(path) > limit:
                        continue
                    self.by_sha.setdefault(sha(open(path, "rb").read()), path)
                    self.by_name[fn].append(path)
                except OSError:
                    pass

    def tracked_rel(self, real):
        for root in self.p["tracked_roots"]:
            for r in {root, os.path.realpath(root)}:
                if real == r or real.startswith(r + "/"):
                    return os.path.relpath(real, r)
        return None

    def canon(self, path):
        for rx in self.p["tracked_worktree_patterns"]:
            m = rx.match(path)
            if m:
                return "tracked", m.group(1), None
        for repo in self.p.get("repos", []):
            for rx in repo["worktree_patterns"]:
                m = rx.match(path)
                if m:
                    return "repo", m.group(1), repo
        ch = self.p["config_home"]
        if path.startswith(ch + "/"):
            return "home", path[len(ch) + 1:], None
        if path.startswith(("/root/", "bundled:", "builtin:")):
            return "builtin", path, None
        return "other", path, None

    def repo_status(self, repo, rel):
        for ref in repo["refs"]:
            rc, out = sh(["git", "show", f"{ref}:{rel}"], cwd=repo["path"])
            if rc == 0:
                return f"repo:{ref}", out, ref
        rc, out = sh(["git", "log", "--all", "-1", "--format=%H", "--", rel], cwd=repo["path"])
        if rc == 0 and out.strip():
            commit = out.split()[0].decode()
            rc2, content = sh(["git", "show", f"{commit}:{rel}"], cwd=repo["path"])
            return "repo-commit", (content if rc2 == 0 else None), commit
        p = Path(repo["path"]) / rel
        if p.exists():
            return "repo-untracked", (p.read_bytes() if p.is_file() else None), None
        return "gone", None, None

    def tracked_match(self, content, fname):
        if content is None:
            return None, None
        hit = self.by_sha.get(sha(content))
        if hit:
            return "tracked-mirror", hit
        generic_names = set(self.p["_core"].get("GENERIC_FILENAMES", "SKILL.md CLAUDE.md AGENTS.md README.md").split())
        cands = self.by_name.get(fname, [])
        if cands and fname not in generic_names:
            return "tracked-drift", cands[0]
        return None, None

    def skill_dir_compare(self, repo, rel, ref):
        name = Path(rel).name
        tdir = next((Path(d) / name for d in self.p["tracked_skill_dirs"] if (Path(d) / name).is_dir()), None)
        if not tdir or not ref:
            return None, None
        rc, out = sh(["git", "ls-tree", "-r", "--name-only", ref, "--", rel], cwd=repo["path"])
        files = out.decode().split() if rc == 0 else []
        same = differ = only_repo = 0
        for f in files:
            tp = tdir / f[len(rel) + 1:]
            if not tp.is_file():
                only_repo += 1
                continue
            _, content = sh(["git", "show", f"{ref}:{f}"], cwd=repo["path"])
            if sha(content) == sha(tp.read_bytes()):
                same += 1
            else:
                differ += 1
        status = "tracked-mirror" if files and not differ and not only_repo else "tracked-drift"
        return status, f"{tdir} (same={same} differ={differ} repo_only={only_repo})"

    def classify(self, key, kind):
        if key.startswith(("bundled:", "builtin:")):
            return dict(domain="builtin", rel=key, status="builtin")
        if key.startswith("plugin:"):
            return dict(domain="plugin", rel=key[len("plugin:"):], status="plugin", where=key)
        owner = self.plugins.owner(key)
        if owner:
            name = Path(key).stem if kind == "agent" else Path(key).name
            return dict(domain="plugin", rel=f"{owner}:{name}", status="plugin", where=key, plugin=owner)
        c = self._classify(key, kind)
        if kind in ("skill", "agent", "hook") and key.startswith("/"):
            name, _ = plugin_manifest_root(key)
            if name:
                c["plugin"] = name
        return c

    def _classify(self, key, kind):
        domain, rel, repo = self.canon(key)
        if domain == "builtin":
            return dict(domain=domain, rel=rel, status="builtin")
        if domain == "tracked":
            return dict(domain=domain, rel=rel, status="tracked", where=key)
        trel = self.tracked_rel(key)
        if trel is not None:
            return dict(domain="tracked", rel=trel, status="tracked", where=key)
        if domain == "repo":
            status, content, ref = self.repo_status(repo, rel)
            if kind == "skill":
                tstat, tpath = self.skill_dir_compare(repo, rel, ref)
            else:
                tstat, tpath = self.tracked_match(content, Path(rel).name)
            return dict(domain=f"repo:{repo['name']}", rel=rel, status=status, ref=ref,
                        where=f"{repo['path']}/{rel}", tracked_copy=tstat, tracked_path=tpath)
        if os.path.exists(key):
            real = os.path.realpath(key)
            trel = self.tracked_rel(real)
            if trel is not None:
                return dict(domain="tracked", rel=trel, status="tracked", where=real)
            content = open(real, "rb").read() if os.path.isfile(real) else None
            if os.path.isdir(real) and os.path.isfile(real + "/SKILL.md"):
                content = open(real + "/SKILL.md", "rb").read()
            tstat, tpath = self.tracked_match(content, Path(rel).name)
            return dict(domain=domain, rel=rel, status=tstat or "local-untracked", where=real, tracked_path=tpath)
        return dict(domain=domain, rel=rel, status="gone", where=key)


def skill_key(prof, name, src, basedir, plugins):
    if basedir:
        return basedir
    bare = name.split(":")[-1]
    ns = name.split(":")[0] if ":" in name else None
    if ns:
        hit = plugins.skill(ns, bare)
        if hit:
            return hit
    if (src or "").startswith("bundled") or bare in prof["builtin_names"]:
        return "bundled:" + bare
    if ns:
        # Namespaced and not found in any known plugin: report it as that plugin's skill rather than
        # matching a same-named local or tracked skill that was not what ran.
        return f"plugin:{ns}:{bare}"
    ch = prof["config_home"]
    roots = [Path(d) for d in prof["tracked_skill_dirs"]] + [Path(ch) / "skills"]
    roots += [Path(r["path"]) / ".claude" / "skills" for r in prof.get("repos", [])]
    for root in roots:
        if (root / bare).is_dir():
            return str(root / bare)
    for repo in prof.get("repos", []):
        rc, out = sh(["git", "log", "--all", "-1", "--format=%H", "--", f".claude/skills/{bare}/SKILL.md"], cwd=repo["path"])
        if rc == 0 and out.strip():
            return f"{repo['path']}/.claude/skills/{bare}"
    if re.fullmatch(r"[a-z0-9][a-z0-9:_-]*", name):
        return f"{ch}/skills/{bare}"
    return None


def agent_key(prof, name, plugins):
    if ":" in name:
        ns, bare = name.split(":")[0], name.split(":")[-1]
        return plugins.agent(ns, bare) or f"plugin:{ns}:{bare}"
    for base in [Path(prof["config_home"]) / "agents"] + [Path(r["path"]) / ".claude" / "agents" for r in prof.get("repos", [])]:
        p = base / f"{name}.md"
        if p.is_file():
            return str(p)
    return "builtin:agent:" + name


def row_key(prof, row, plugins, status_map=None):
    kind = row[0]
    if kind == "skill":
        return skill_key(prof, row[1], row[2], row[3], plugins), row[2] or ""
    if kind == "agent":
        return agent_key(prof, row[1], plugins), "tool_use"
    if kind == "mcp":
        return f"mcp:{row[1]}", "tool_use"
    if kind == "hook" and PLUGIN_ROOT_RE.match(str(row[1])):
        return plugins.hook(str(row[1])), row[2]
    if kind == "hook" and not str(row[1]).startswith("/"):
        if str(row[1]) in (status_map or {}):
            return status_map[row[1]], row[2]
        return (f"builtin:hook:{row[1]}" if str(row[1]).startswith("event:") else row[1]), row[2]
    return row[1], row[2] if len(row) > 3 else ""


def read_json(path):
    try:
        return json.loads(Path(path).read_text())
    except (OSError, ValueError):
        return {}


def mcp_sources(prof):
    """name -> (config file, key path) for every MCP server defined in user or repo config."""
    ch = Path(prof["config_home"])
    user_cfg = ch.parent / ".claude.json" if ch.name == ".claude" else ch / ".claude.json"
    out = {}
    cfg = read_json(user_cfg)
    for name in cfg.get("mcpServers") or {}:
        out.setdefault(name, (str(user_cfg), f"mcpServers.{name}"))
    for proj, v in (cfg.get("projects") or {}).items():
        for name in (v or {}).get("mcpServers") or {}:
            out.setdefault(name, (str(user_cfg), f"projects[{proj}].mcpServers.{name}"))
    for repo in prof.get("repos", []):
        for name in read_json(Path(repo["path"]) / ".mcp.json").get("mcpServers") or {}:
            out.setdefault(name, (f"{repo['path']}/.mcp.json", f"mcpServers.{name}"))
    return out


def tracked_mcp_mirrors(cl):
    """server name -> tracked file whose mcpServers lists it (a redacted backup never hash-matches)."""
    out = {}
    for fname, paths in cl.by_name.items():
        if "mcp" not in fname.lower() or not fname.endswith(".json"):
            continue
        for p in paths:
            for name in read_json(p).get("mcpServers") or {}:
                out.setdefault(name, p)
    return out


def classify_mcp(prof, key, sources, mirrors):
    name = key.split(":", 1)[1]
    if name.startswith("claude_ai_"):
        return dict(domain="mcp", rel=key, status="builtin", where=key)
    if name.startswith("plugin_"):
        return dict(domain="mcp", rel=key, status="plugin", where=key)
    src = sources.get(name)
    if not src:
        return dict(domain="mcp", rel=key, status="gone", where=key)
    status = "tracked-mirror" if name in mirrors else "configured"
    return dict(domain="mcp", rel=key, status=status, where=src[0], config_key=src[1], tracked_path=mirrors.get(name))


def settings_files(prof):
    ch = Path(prof["config_home"])
    files = [ch / "settings.json", ch / "settings.local.json"]
    for repo in prof.get("repos", []):
        files += [Path(repo["path"]) / ".claude" / "settings.json", Path(repo["path"]) / ".claude" / "settings.local.json"]
    return files


def configured_hooks(prof):
    """(script, statusMessage, settings file) for every command hook in user and repo settings."""
    out = []
    for settings in settings_files(prof):
        for groups in (read_json(settings).get("hooks") or {}).values():
            for g in groups:
                for h in g.get("hooks", []):
                    script = hook_script(h.get("command"))
                    if script and script.startswith("/"):
                        out.append((script, h.get("statusMessage"), str(settings)))
    return out


def inventory(prof, plugins):
    """Configured customizations that may never show up in a transcript (e.g. an unused agent)."""
    ch = Path(prof["config_home"])
    out = [("agent", str(p)) for p in sorted((ch / "agents").glob("*.md"))] if (ch / "agents").is_dir() else []
    out += [("hook", script) for script, _, _ in configured_hooks(prof)]
    out += plugins.configured()
    return out


def cmd_classify(a):
    prof = load_profile(a.profile)
    events = [json.loads(line) for line in open(a.events) if line.strip()]
    basedirs = [r[3] for ev in events for r in ev["rows"] if r[0] == "skill" and len(r) > 4 and r[3]]
    plugins = Plugins(prof, basedirs)
    cl = Classifier(prof, plugins)
    status_map = {msg: script for script, msg, _ in configured_hooks(prof) if msg}
    hook_settings = defaultdict(set)
    for script, _, settings in configured_hooks(prof):
        hook_settings[script].add(settings)
    sources = mcp_sources(prof)
    mirrors = tracked_mcp_mirrors(cl)
    items = {}
    for ev in events:
        for row in ev["rows"]:
            key, how = row_key(prof, row, plugins, status_map)
            if not key:
                continue
            it = items.setdefault((row[0], key), dict(kind=row[0], key=key, sessions=set(), hows=set(), names=set(),
                                                     first=None, last=None, samples=[], uses=0))
            it["uses"] += row[-1]
            it["sessions"].add(ev["file"])
            it["hows"].add(how or "")
            it["names"].add(str(row[1]))
            ts = ev.get("first_ts")
            if ts:
                it["first"] = min(filter(None, [it["first"], ts]))
                it["last"] = max(filter(None, [it["last"], ts]))
        for skey, samples in (ev.get("samples") or {}).items():
            kind, name = skey.split("\t", 1)
            for (k2, key), it in items.items():
                if k2 == kind and Path(key).stem.split(":")[-1] == name and len(it["samples"]) < 40:
                    it["samples"].extend(samples)
    for kind, key in inventory(prof, plugins):
        items.setdefault((kind, key), dict(kind=kind, key=key, sessions=set(), hows={"configured"}, names={Path(key).stem},
                                           first=None, last=None, samples=[], uses=0))
    merged = {}
    for (kind, key), it in items.items():
        c = classify_mcp(prof, key, sources, mirrors) if kind == "mcp" else cl.classify(key, kind)
        if kind == "hook" and key in hook_settings:
            c["configured_in"] = sorted(hook_settings[key])
        m = merged.setdefault((kind, c["domain"], c["rel"]),
                              dict(kind=kind, **c, sessions=set(), hows=set(), names=set(), variants=set(),
                                   first=None, last=None, samples=[], uses=0))
        m["sessions"] |= it["sessions"]
        m["hows"] |= it["hows"]
        m["names"] |= it["names"]
        m["variants"].add(key)
        m["samples"] = (m["samples"] + it["samples"])[:40]
        m["uses"] += it["uses"]
        for f, op in (("first", min), ("last", max)):
            vals = [v for v in (m[f], it[f]) if v]
            m[f] = op(vals) if vals else None
    out = []
    for m in merged.values():
        m["session_count"] = len(m.pop("sessions"))
        for k in ("hows", "names", "variants"):
            m[k] = sorted(x for x in m[k] if x)
        m["variant_count"] = len(m["variants"])
        m["variants"] = m["variants"][:5]
        m["samples"].sort(key=lambda s: s.get("ts") or "")
        out.append(m)
    out.sort(key=lambda m: (m["kind"], m["status"], -m["session_count"], m["rel"]))
    json.dump(out, open(a.out, "w"), indent=1)
    print("classify: " + ", ".join(f"{k}/{s}={n}" for (k, s), n in sorted(Counter((m["kind"], m["status"]) for m in out).items())),
          file=sys.stderr)


# ---------------------------------------------------------------- scope

def in_scope(it, a, prof):
    if a.kinds and it["kind"] not in a.kinds.split(","):
        return False
    excl = set(a.exclude_status.split(",")) if a.exclude_status else set()
    if a.untracked_only:
        excl |= set(UNTRACKED_EXCLUDES)
    if it["status"] in excl or (a.include_status and it["status"] not in a.include_status.split(",")):
        return False
    if it["session_count"] < a.min_sessions and "configured" not in it["hows"]:
        return False
    if it["rel"] in prof["noise"] or any(rx.search(it["rel"]) for rx in prof["skip_candidate_re"]):
        return False
    return True


def scoped(items, a, prof):
    ctx = {i["rel"] for i in items if i["kind"] == "context"}
    return [i for i in items if in_scope(i, a, prof) and not (i["kind"] == "read_doc" and i["rel"] in ctx)]


def scope_label(a):
    parts = []
    if a.untracked_only:
        parts.append("exclude items already tracked")
    if a.kinds:
        parts.append(f"kinds={a.kinds}")
    if a.exclude_status:
        parts.append(f"exclude status {a.exclude_status}")
    if a.include_status:
        parts.append(f"only status {a.include_status}")
    if a.min_sessions > 1:
        parts.append(f"min {a.min_sessions} sessions")
    return "; ".join(parts) or "everything loaded"


# ---------------------------------------------------------------- judge

PLACEMENT_SCHEMA = {
    "type": "object",
    "properties": {
        "summary": {"type": "string"},
        "specificity": {"enum": ["generic", "project-specific", "mixed"]},
        "repo_coupled": {"type": "boolean"},
        "recommendation": {"enum": ["adopt-into-tracked-generic", "adopt-into-tracked-profile", "keep-in-repo",
                                     "reconcile-duplicate", "retire", "already-handled"]},
        "rationale": {"type": "string"},
        "drift_summary": {"type": "string"},
        "confidence": {"enum": ["high", "medium", "low"]},
    },
    "required": ["summary", "specificity", "repo_coupled", "recommendation", "rationale", "drift_summary", "confidence"],
}
USAGE_SCHEMA = {
    "type": "object",
    "properties": {"summary": {"type": "string"}, "usage": {"type": "string"}},
    "required": ["summary", "usage"],
}

PLACEMENT_TASK = """This item was loaded into Claude Code sessions (or is configured for them) on this machine and
the audit is deciding where it should live. Judge its home. Use "already-handled" when the evidence shows
it was deliberately moved or deleted and nothing is left to do. Use "reconcile-duplicate" when a tracked
root has a same-named copy that drifted from this one, and say in drift_summary which side looks newer
or more complete and what differs. Leave drift_summary empty when there is no tracked copy. Keep summary
and rationale to 1-3 plain sentences each."""

USAGE_TASK = """Write what this customization was actually used FOR in these sessions, from the real
invocations below. In "usage" give 1-3 concrete sentences about the recurring tasks and notable variation.
In "summary" give one short sentence saying what the item is. No markdown."""


def redacted_mcp(it):
    """Server shape only. env, headers, and any secret-looking arg never leave the machine."""
    cfg = read_json(it["where"])
    name = it["rel"].split(":", 1)[1]
    entry = (cfg.get("mcpServers") or {}).get(name)
    for v in (cfg.get("projects") or {}).values():
        entry = entry or ((v or {}).get("mcpServers") or {}).get(name)
    entry = entry or {}
    args = [a if len(a) < 40 and not re.search(r"(key|token|secret|password)=", a, re.I) else "<redacted>"
            for a in entry.get("args", []) if isinstance(a, str)]
    shape = {"type": entry.get("type", "stdio"), "command": entry.get("command"), "args": args,
             "url": (entry.get("url") or "").split("?")[0] or None,
             "env_keys": sorted(entry.get("env") or {}), "header_keys": sorted(entry.get("headers") or {})}
    return f"Configured in {it['where']} at {it.get('config_key')} (values redacted):\n" + json.dumps(shape, indent=1)


def read_content(it, prof, limit):
    where = it.get("where") or ""
    if it["kind"] == "mcp":
        return (redacted_mcp(it) if it["status"] == "configured" else "(no config found)"), {}
    if it["domain"].startswith("repo:"):
        repo = next(r for r in prof["repos"] if it["domain"] == f"repo:{r['name']}")
        ref = it.get("ref")
        if not ref:
            p = Path(where)
            return p.read_text(errors="replace")[:limit] if p.is_file() else "(missing)", {}
        if it["kind"] == "skill":
            _, listing = sh(["git", "ls-tree", "-r", "--name-only", ref, "--", it["rel"]], cwd=repo["path"])
            files = listing.decode().split()
            contents = {}
            for f in files:
                if f.endswith((".md", ".sh", ".txt", ".mjs", ".js", ".ts", ".py", ".json")):
                    contents[f[len(it["rel"]) + 1:]] = sh(["git", "show", f"{ref}:{f}"], cwd=repo["path"])[1].decode(errors="replace")
            body = f"Files at {ref}:\n" + "\n".join(files) + "\n\nSKILL.md:\n" + contents.get("SKILL.md", "(none)")
            return body[:limit], contents
        return sh(["git", "show", f"{ref}:{it['rel']}"], cwd=repo["path"])[1].decode(errors="replace")[:limit], {}
    p = Path(where)
    if p.is_dir() and (p / "SKILL.md").is_file():
        p = p / "SKILL.md"
    return (p.read_text(errors="replace")[:limit] if p.is_file() else "(missing or not a file)"), {}


def tracked_diff(it, contents, limit):
    if it.get("tracked_copy") != "tracked-drift" or not it.get("tracked_path"):
        return ""
    tpath = Path(it["tracked_path"].split(" (")[0])
    out = []
    if tpath.is_dir():
        tk = {str(p.relative_to(tpath)) for p in tpath.rglob("*") if p.is_file()}
        out.append(f"Tracked copy {tpath} files: {sorted(tk)}\nRepo-only files: {sorted(set(contents) - tk)}")
        for sub, txt in contents.items():
            if (tpath / sub).is_file():
                out.append(unified(txt, (tpath / sub).read_text(errors="replace"), f"repo/{sub}", f"tracked/{sub}"))
    return "\n".join(out)[:limit]


def unified(a, b, na, nb):
    d = "".join(difflib.unified_diff(a.splitlines(True), b.splitlines(True), na, nb, n=1))
    return d or f"(no diff between {na} and {nb})"


META_FIELDS = ("kind", "domain", "rel", "status", "ref", "where", "tracked_copy", "tracked_path",
               "session_count", "uses", "first", "last", "hows", "names", "config_key", "configured_in", "plugin")


def build_prompt(it, prof, mode):
    limit = int(prof["_core"].get("MAX_PROMPT_SECTION", "14000"))
    meta = json.dumps({k: it.get(k) for k in META_FIELDS}, indent=1)
    content, contents = read_content(it, prof, limit)
    if mode == "usage":
        samples = "\n".join(f"- [{s.get('ts')}] args: {s.get('args') or '(no args)'}"
                            + (f"\n  user asked: {s['user'][:200]}" if s.get("user") else "")
                            for s in it.get("samples", [])[:12]) or "(no recorded invocations)"
        return f"{USAGE_TASK}\n\nItem metadata:\n{meta}\n\nItem content (truncated):\n{content[:3000]}\n\nInvocations:\n{samples}"
    doctrine = prof["doctrine"] or "The user keeps their Claude Code customizations in the tracked roots listed in the metadata."
    diff = tracked_diff(it, contents, limit)
    return (f"{doctrine}\n\n{PLACEMENT_TASK}\n\nItem metadata:\n{meta}\n\nContent (truncated):\n{content}\n\n"
            f"Diff against tracked copy (repo=---, tracked=+++; truncated):\n{diff or '(no tracked copy)'}")


def llm_call(prompt, schema, a):
    cmd = os.environ.get("AUDIT_LLM_CMD")
    argv = shlex.split(cmd) if cmd else ["claude", "-p", "--setting-sources", "project", "--model", a.model, "--tools", "",
                                           "--no-session-persistence", "--output-format", "json",
                                           "--json-schema", json.dumps(schema)]
    last = ""
    for attempt in range(a.retries):
        try:
            r = subprocess.run(argv, input=prompt.encode(), capture_output=True, timeout=a.timeout, cwd=a.workdir)
        except subprocess.TimeoutExpired:
            last = "timeout"
            continue
        try:
            o = json.loads(r.stdout)
            if isinstance(o.get("structured_output"), dict):
                return o["structured_output"], o.get("total_cost_usd") or 0, None
            last = json.dumps({k: o.get(k) for k in ("subtype", "is_error", "api_error_status", "result")})[:500]
        except (ValueError, AttributeError):
            last = (r.stdout + r.stderr).decode(errors="replace")[-500:]
        time.sleep(a.backoff * (attempt + 1))
    return None, 0, last or "no output"


def key(it):
    return it["kind"], it["domain"], it["rel"]


def cmd_judge(a):
    prof = load_profile(a.profile)
    items = json.load(open(a.items))
    prior = {}
    if a.resume and Path(a.out).is_file():
        prior = {(j["kind"], j["domain"], j["rel"]): j for j in json.load(open(a.out)) if j.get("judgement")}
    verdict_fields = ("judge_mode", "judgement", "cost")
    reused = [{**i, **{f: prior[key(i)].get(f) for f in verdict_fields}} for i in items if key(i) in prior]
    todo = [i for i in scoped(items, a, prof) if key(i) not in prior]
    if a.mode == "usage":
        todo = [i for i in todo if i["kind"] in ("skill", "agent")]
    schema = USAGE_SCHEMA if a.mode == "usage" else PLACEMENT_SCHEMA
    print(f"judge[{a.mode}]: {len(todo)} to judge, {len(reused)} reused", file=sys.stderr)
    os.makedirs(a.workdir, exist_ok=True)

    def one(it):
        res, cost, err = llm_call(build_prompt(it, prof, a.mode), schema, a)
        return {**it, "judge_mode": a.mode, "judgement": res, "cost": cost, **({"error": err} if err else {})}

    results = reused
    spent = 0.0
    with concurrent.futures.ThreadPoolExecutor(a.concurrency) as ex:
        for r in ex.map(one, todo):
            results.append(r)
            spent += r["cost"] or 0
            if a.max_cost and spent > a.max_cost:
                print(f"judge: stopping, spent ${spent:.2f} > --max-cost {a.max_cost}", file=sys.stderr)
                ex.shutdown(cancel_futures=True)
                break
    done = {key(r) for r in results}
    results += [{**it, "judgement": None} for it in items if key(it) not in done]
    json.dump(results, open(a.out, "w"), indent=1)
    failures = sum(1 for r in results if r.get("error"))
    print(f"judge: spent ${spent:.2f} this run, failures {failures} -> {a.out}", file=sys.stderr)
    if failures and not a.allow_failures:
        sys.exit(2)


# ---------------------------------------------------------------- report

def cell(v):
    return " ".join(str(v if v not in (None, "") else "-").split()).replace("|", "\\|")


def first_sentence(s, cap=220):
    s = " ".join((s or "").split())
    m = re.match(r"^(.+?[.!?])(\s|$)", s)
    s = m.group(1) if m else s
    return s if len(s) <= cap else s[:cap - 1].rstrip() + "…"


def apply_overrides(items, path):
    if not path:
        return []
    notes = []
    for o in json.load(open(path)):
        hits = [it for it in items if it["rel"] == o["rel"] and (not o.get("kind") or it["kind"] == o["kind"])]
        if not hits:
            sys.exit(f"override matches no item: {o['rel']}")
        for it in hits:
            it["judgement"] = {**(it.get("judgement") or {}), **o.get("set", {})}
            it["override_note"] = o["note"]
            verb = "was corrected by hand after verification" if o.get("set") else "has a verification note"
            notes.append(f"`{it['rel']}` {verb}. {o['note']}")
    return notes


def where_cell(it):
    return it.get("where") if it.get("where") else it["rel"]


def full_report(items, a, prof, title):
    mode = next((i.get("judge_mode") for i in items if i.get("judge_mode")), "none")
    judged = [i for i in items if not i.get("out_of_scope")]
    lines = [f"# {title} (raw output)", "",
             f"Scope: {scope_label(a)}. Judge mode: {mode}. Profile: {prof['name']}. Generated {dt.date.today()}.", "",
             f"{len(judged)} items in scope out of {len(items)} loaded or configured items.", ""]
    if mode == "usage":
        lines += ["| Item | Kind | Uses | Sessions | What it was used for | Description | Location |",
                  "| --- | --- | --- | --- | --- | --- | --- |"]
        for it in sorted(judged, key=lambda i: (-i["uses"], i["rel"])):
            j = it.get("judgement") or {}
            lines.append(f"| `{cell(it['rel'])}` | {it['kind']} | {it['uses']} | {it['session_count']} | {cell(j.get('usage'))} "
                         f"| {cell(j.get('summary'))} | `{cell(where_cell(it))}` |")
    else:
        lines += ["| Item | Kind | Sessions | First seen | Last seen | Status | Tracked copy | Recommendation | Confidence "
                  "| Summary | Rationale | Drift | Location |",
                  "| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |"]
        for it in sorted(judged, key=lambda i: ((i.get("judgement") or {}).get("recommendation") or "~", -i["session_count"])):
            j = it.get("judgement") or {}
            lines.append(
                f"| `{cell(it['rel'])}` | {it['kind']} | {it['session_count']} | {cell((it.get('first') or '')[:10])} "
                f"| {cell((it.get('last') or '')[:10])} | {cell(it['status'])} | {cell(it.get('tracked_path'))} "
                f"| {cell(j.get('recommendation') or ('judge failed' if it.get('error') else ''))} | {cell(j.get('confidence'))} "
                f"| {cell(j.get('summary'))} | {cell(j.get('rationale'))} | {cell(j.get('drift_summary'))} "
                f"| `{cell(where_cell(it))}` |")
    lines += ["", "## Every loaded or configured item", "",
              "| Item | Kind | Status | Sessions | Uses | Loaded via | In scope |", "| --- | --- | --- | --- | --- | --- | --- |"]
    for it in sorted(items, key=lambda i: (i["kind"], i["status"], -i["session_count"], i["rel"])):
        lines.append(f"| `{cell(it['rel'])}` | {it['kind']} | {it['status']} | {it['session_count']} | {it['uses']} "
                     f"| {cell(', '.join(it.get('hows') or []))} | {'no' if it.get('out_of_scope') else 'yes'} |")
    return "\n".join(lines) + "\n"


REC_ORDER = [("reconcile-duplicate", "Duplicates that drifted apart"),
             ("adopt-into-tracked-generic", "Adopt into the tracked root as a generic engine"),
             ("adopt-into-tracked-profile", "Adopt into the tracked root under a project profile"),
             ("retire", "Retire"),
             ("keep-in-repo", "Correct where they are (keep in repo)"),
             ("already-handled", "Already handled")]


def summary_report(items, a, prof, title, notes, full_name):
    mode = next((i.get("judge_mode") for i in items if i.get("judge_mode")), "none")
    judged = [i for i in items if not i.get("out_of_scope")]
    status_counts = Counter(i["status"] for i in items)
    lines = [f"# {title}", "",
             f"Scope: {scope_label(a)}. {len(judged)} items in scope out of {len(items)} loaded or configured.", "",
             f"Generated by the `customization-audit` skill (profile `{prof['name']}`). Raw output with untruncated "
             f"text and the full inventory is in `{full_name}`.", "",
             "Status of every item: " + ", ".join(f"{s} {n}" for s, n in status_counts.most_common()) + ".", ""]
    if mode == "usage":
        lines += ["| Item | Uses | What it was used for | Location |", "| --- | --- | --- | --- |"]
        for it in sorted(judged, key=lambda i: (-i["uses"], i["rel"])):
            j = it.get("judgement") or {}
            lines.append(f"| `{cell(Path(it['rel']).name)}` | {it['uses']} | {cell(first_sentence(j.get('usage'), 300))} "
                         f"| `{cell(where_cell(it))}` |")
    else:
        groups = defaultdict(list)
        for it in judged:
            groups[(it.get("judgement") or {}).get("recommendation") or "unjudged"].append(it)
        for rec, heading in REC_ORDER + [("unjudged", "Not judged")]:
            rows = sorted(groups.get(rec, []), key=lambda i: -i["session_count"])
            if not rows:
                continue
            lines += [f"## {heading} ({len(rows)})", "", "| Item | Kind | Sessions | Status | Why |", "| --- | --- | --- | --- | --- |"]
            for it in rows:
                j = it.get("judgement") or {}
                why = j.get("drift_summary") if rec == "reconcile-duplicate" and j.get("drift_summary") else j.get("rationale")
                lines.append(f"| `{cell(it['rel'])}` | {it['kind']} | {it['session_count']} | {cell(it['status'])} "
                             f"| {cell(first_sentence(why or it.get('error')))} |")
            lines.append("")
    failed = [i for i in judged if i.get("error")]
    lines += ["## Accuracy notes", ""]
    if failed:
        lines.append(f"The judge failed on {len(failed)} items after retries, so they show no verdict. "
                     "Rerun `judge --resume` to fill them in.")
    lines += [f"- {n}" for n in notes]
    lines.append("- Verdicts come from `claude -p` reading each item's content and metadata. A verdict that "
                 "contradicts live state should be corrected in an overrides file and the report regenerated.")
    lines.append("- Session counts include subagent transcripts, and a session is counted once per item.")
    return "\n".join(lines) + "\n"


def cmd_report(a):
    prof = load_profile(a.profile)
    items = json.load(open(a.judged))
    in_scope_keys = {key(i) for i in scoped(items, a, prof)}
    for it in items:
        it["out_of_scope"] = key(it) not in in_scope_keys
    notes = apply_overrides(items, a.overrides) + (a.note or [])
    title = a.title or "Claude Code customization usage audit"
    full_path, summary_path = f"{a.out_prefix}-full.md", f"{a.out_prefix}.md"
    Path(full_path).write_text(full_report(items, a, prof, title))
    Path(summary_path).write_text(summary_report(items, a, prof, title, notes, Path(full_path).name))
    print(f"report: {summary_path}\nreport: {full_path}", file=sys.stderr)


# ---------------------------------------------------------------- cli

def add_scope(p):
    p.add_argument("--untracked-only", action="store_true", help="drop items already in a tracked root or builtin")
    p.add_argument("--kinds", default="", help=f"comma list from {','.join(KINDS)}")
    p.add_argument("--exclude-status", default="")
    p.add_argument("--include-status", default="")
    p.add_argument("--min-sessions", type=int, default=1)


def add_judge(p):
    p.add_argument("--mode", choices=("placement", "usage"), default="placement")
    p.add_argument("--model", default="sonnet")
    p.add_argument("--concurrency", type=int, default=4)
    p.add_argument("--retries", type=int, default=3)
    p.add_argument("--backoff", type=float, default=5)
    p.add_argument("--timeout", type=int, default=300)
    p.add_argument("--max-cost", type=float, default=0, help="stop judging once this many USD are spent")
    p.add_argument("--resume", action="store_true", help="keep existing verdicts in --out, judge only the rest")
    p.add_argument("--allow-failures", action="store_true")
    p.add_argument("--workdir", default=os.environ.get("TMPDIR", "/tmp").rstrip("/") + "/customization-audit")


PROFILE_HELP = ("profile.json path, a directory holding one, or a shipped profile name; default: "
                f"<repo root>/{PROJECT_PROFILE_REL}/profile.json, else a minimal built-in profile")


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = ap.add_subparsers(dest="cmd", required=True)

    s = sub.add_parser("scan")
    s.add_argument("--out", required=True)
    s.add_argument("--projects-dir", default="~/.claude/projects")
    s.add_argument("--days", type=int)
    s.add_argument("--since", help="YYYY-MM-DD")
    s.add_argument("--cwd-match", default="", help="only transcripts whose cwd matches this regex")
    s.add_argument("--max-samples", type=int, default=6)
    s.add_argument("--workers", type=int, default=max(1, (os.cpu_count() or 4) // 2))

    c = sub.add_parser("classify")
    c.add_argument("events")
    c.add_argument("--profile", default="", help=PROFILE_HELP)
    c.add_argument("--out", required=True)

    j = sub.add_parser("judge")
    j.add_argument("items")
    j.add_argument("--profile", default="", help=PROFILE_HELP)
    j.add_argument("--out", required=True)
    add_scope(j)
    add_judge(j)

    r = sub.add_parser("report")
    r.add_argument("judged")
    r.add_argument("--profile", default="", help=PROFILE_HELP)
    r.add_argument("--out-prefix", required=True)
    r.add_argument("--title", default="")
    r.add_argument("--overrides", default="")
    r.add_argument("--note", action="append", help="extra line for the Accuracy notes section")
    add_scope(r)

    run = sub.add_parser("run")
    run.add_argument("--profile", default="", help=PROFILE_HELP)
    run.add_argument("--workdir-out", required=True, help="directory for events/items/judged json")
    run.add_argument("--out-prefix", required=True)
    run.add_argument("--projects-dir", default="~/.claude/projects")
    run.add_argument("--days", type=int)
    run.add_argument("--since")
    run.add_argument("--cwd-match", default="")
    run.add_argument("--max-samples", type=int, default=6)
    run.add_argument("--workers", type=int, default=max(1, (os.cpu_count() or 4) // 2))
    run.add_argument("--no-llm", action="store_true")
    run.add_argument("--title", default="")
    run.add_argument("--overrides", default="")
    run.add_argument("--note", action="append", help="extra line for the Accuracy notes section")
    add_scope(run)
    add_judge(run)

    a = ap.parse_args()
    if a.cmd == "run":
        d = Path(a.workdir_out)
        d.mkdir(parents=True, exist_ok=True)
        a.out, a.events, a.items, a.judged = str(d / "events.jsonl"), str(d / "events.jsonl"), str(d / "items.json"), str(d / "judged.json")
        cmd_scan(a)
        a.out = a.items
        cmd_classify(a)
        if a.no_llm:
            json.dump(json.load(open(a.items)), open(a.judged, "w"))
        else:
            a.out = a.judged
            cmd_judge(a)
        cmd_report(a)
        return
    {"scan": cmd_scan, "classify": cmd_classify, "judge": cmd_judge, "report": cmd_report}[a.cmd](a)


if __name__ == "__main__":
    main()
