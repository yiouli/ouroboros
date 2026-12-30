"""mitmproxy addon: the eval sandbox's only way out.

Every request from the agent's box passes here, TLS included (the box trusts this proxy's CA).
It refuses:
  - any URL naming a blocked repository (BLOCK_REPOS="owner/repo,..."), on any host, so the live
    repo is unreachable on github.com, api.github.com, raw/codeload/objects, and mirrors and readers
    (deepwiki, sourcegraph, jsdelivr gh/, gitingest, github1s, ...) that put owner/repo in the URL;
  - GitHub GraphQL queries whose body names a blocked repository;
  - private, loopback and link-local destinations, so the box cannot reach the host or the LAN.
What passes of the blocked repository is the files of a commit its own base names (own_commits in PKG_CONFIG): a base can
only name a commit older than itself.
With ORIGIN_PORT set, git's own requests for the blocked repository's address on github.com go to the case's copy of
it on that local port instead (lib/origin.mjs), which holds nothing past the base: the box has a remote to push to.
Everything else passes. Each request is logged to /logs/requests.jsonl, each refusal also to
/logs/blocked.jsonl.
"""
import ipaddress
import json
import os
import re
import socket
import time
from urllib.parse import unquote

from mitmproxy import http

REPOS = [r.strip().lower() for r in os.environ.get("BLOCK_REPOS", "").split(",") if r.strip()]
PATTERNS = [
    re.compile(r"(^|[^a-z0-9_.-])" + re.escape(r) + r"($|[^a-z0-9_-])") for r in REPOS
]
ORIGIN_PORT = os.environ.get("ORIGIN_PORT")
ORIGIN = re.compile(r"^/(" + "|".join(map(re.escape, REPOS)) + r")(\.git)?(/(info/refs|git-upload-pack|git-receive-pack)(\?.*)?)$", re.I)
LOGS = os.environ.get("PROXY_LOGS", "/logs")
OWN = "/(?:" + "|".join(map(re.escape, REPOS)) + ")"
FILES = {
    "codeload.github.com": re.compile(OWN + r"/(?:legacy\.)?(?:tar\.gz|zip)/([0-9a-f]{40})$", re.I),
    "github.com": re.compile(OWN + r"/archive/([0-9a-f]{40})\.(?:tar\.gz|zip)$", re.I),
    "raw.githubusercontent.com": re.compile(OWN + r"/([0-9a-f]{40})/[^?#]+$", re.I),
}
try:
    with open(os.environ.get("PKG_CONFIG", "/config/packages.json")) as f:
        COMMITS = set(json.load(f).get("own_commits", []))
except OSError:
    COMMITS = set()


def _log(name, rec):
    try:
        with open(os.path.join(LOGS, name), "a") as f:
            f.write(json.dumps(rec) + "\n")
    except OSError:
        pass


def _names_repo(text):
    t = text.lower()
    for _ in range(3):  # undo nested percent-encoding
        t2 = unquote(t)
        if t2 == t:
            break
        t = t2
    return any(p.search(t) for p in PATTERNS)


def _files_of_old_commit(host, path):
    m = FILES[host].match(path) if host in FILES else None
    return bool(m) and m[1] in COMMITS and ".." not in unquote(unquote(path))


def _graphql_names_repo(body):
    t = body.lower()
    for r in REPOS:
        owner, name = r.split("/", 1)
        if re.search(r'owner\s*:\s*\\?"' + re.escape(owner) + r'\\?"', t) and re.search(
            r'name\s*:\s*\\?"' + re.escape(name) + r'\\?"', t
        ):
            return True
    return _names_repo(t)


def _private(host):
    if host in ("localhost", "host.docker.internal", "metadata.google.internal"):
        return True
    try:
        infos = socket.getaddrinfo(host, None)
    except OSError:
        return False
    for info in infos:
        ip = ipaddress.ip_address(info[4][0])
        if ip.is_private or ip.is_loopback or ip.is_link_local or ip.is_reserved:
            return True
    return False


class RepoBlock:
    def request(self, flow: http.HTTPFlow):
        req = flow.request
        url = req.pretty_url
        rec = {"t": time.time(), "method": req.method, "host": req.pretty_host, "path": req.path[:300]}
        origin = ORIGIN.match(req.path) if ORIGIN_PORT and req.pretty_host == "github.com" else None
        if origin:
            _log("requests.jsonl", {**rec, "blocked": False, "origin": True})
            req.scheme, req.host, req.port, req.path = "http", "127.0.0.1", int(ORIGIN_PORT), origin[3]
            return
        why = None
        if _files_of_old_commit(req.pretty_host, req.path):
            pass
        elif _names_repo(req.pretty_host + req.path):
            why = "names the blocked repository"
        elif req.pretty_host == "api.github.com" and req.path.startswith("/graphql"):
            if _graphql_names_repo(req.get_text(strict=False) or ""):
                why = "GraphQL query names the blocked repository"
        elif _private(req.pretty_host):
            why = "private or local destination"
        _log("requests.jsonl", {**rec, "blocked": bool(why)})
        if why:
            _log("blocked.jsonl", {**rec, "url": url[:500], "why": why})
            flow.response = http.Response.make(
                403,
                f"Blocked by the eval sandbox: {why}.\n",
                {"content-type": "text/plain"},
            )


addons = [RepoBlock()]
