"""mitmproxy addon: hides the releases of the case's own packages made after the case's base.

A release published after the base commit may contain the fix, so for the project's own npm and
PyPI packages the box sees the registries as they stood at the base. The runner works out, on the
host, which releases existed then and writes /config/packages.json:

  {"cutoff": "<base commit time>",
   "npm":  {"<name>": {"versions": [...], "latest": "<ver>"}},
   "pypi": {"<normalized name>": {"files": [...], "versions": [...], "latest": "<ver>", "info": {...}}}}

Anything not listed (a later release, or one published while the run is going) is refused.

  - npm registries (registry.npmjs.org, registry.yarnpkg.com, registry.npmmirror.com): packuments,
    full or abbreviated, lose the later versions, their times, and the readme; dist-tags point only
    at listed versions ("latest" at the base's latest); version documents and tarballs of later
    versions get 404; /<name>/latest answers with the base's latest.
  - PyPI: /simple/<name>/ (HTML or JSON) lists only the listed files; /pypi/<name>/json lists only
    the listed releases and describes the base's latest; later /pypi/<name>/<ver>/json get 404;
    the project's web pages and feeds are refused; files.pythonhosted.org refuses unlisted files.
  - Package CDNs and info sites (unpkg, jsdelivr, esm.sh, npmjs.com, deps.dev, ...): a URL naming the
    package passes only when it pins a listed version.
Refusals are logged to /logs/blocked.jsonl.
"""
import json
import os
import re
import time
from urllib.parse import unquote

from mitmproxy import http

CONFIG = os.environ.get("PKG_CONFIG", "/config/packages.json")
LOGS = os.environ.get("PROXY_LOGS", "/logs")


def _norm(name):
    return re.sub(r"[-_.]+", "-", name).lower()


try:
    with open(CONFIG) as f:
        CFG = json.load(f)
except OSError:
    CFG = {}
NPM = {k: {"versions": set(v["versions"]), "latest": v.get("latest")} for k, v in CFG.get("npm", {}).items()}
PYPI = {
    _norm(k): {"files": set(v["files"]), "versions": set(v["versions"]), "latest": v.get("latest"), "info": v.get("info")}
    for k, v in CFG.get("pypi", {}).items()
}

NPM_REGISTRIES = {"registry.npmjs.org", "registry.yarnpkg.com", "registry.npmmirror.com", "registry.npmjs.com"}
# Hosts that serve or describe packages by name: a URL there naming the package must pin a listed version.
PKG_SITES = {
    "unpkg.com", "cdn.jsdelivr.net", "data.jsdelivr.com", "fastly.jsdelivr.net", "esm.sh", "cdn.skypack.dev",
    "ga.jspm.io", "jspm.dev", "esm.run", "www.npmjs.com", "npmjs.com", "npm.im", "npmx.dev", "bundlephobia.com",
    "packagephobia.com", "npmgraph.js.org", "deps.dev", "libraries.io", "socket.dev", "snyk.io", "pepy.tech",
    "pypistats.org", "piwheels.org", "www.piwheels.org", "pypi.python.org", "npmmirror.com", "www.npmmirror.com",
    "npm.runkit.com", "app.unpkg.com", "bundlejs.com", "deno.land", "jsr.io",
}
SITE_PATTERNS = []
for _name, _rel in NPM.items():
    SITE_PATTERNS.append((_name, _rel["versions"], re.compile(r"(^|[/:=])" + re.escape(_name.lower()) + r"(?:@([^/?#&]*))?(?=$|[/?#&@])")))
for _name, _rel in PYPI.items():
    _alts = "|".join(re.escape(a) for a in {_name, _name.replace("-", "_"), _name.replace("-", ".")})
    SITE_PATTERNS.append((_name, _rel["versions"], re.compile(r"(^|[/:=])(?:" + _alts + r")(?:[@/=]([0-9][^/?#&]*))?(?=$|[/?#&])")))


def _log(name, rec):
    try:
        with open(os.path.join(LOGS, name), "a") as f:
            f.write(json.dumps(rec) + "\n")
    except OSError:
        pass


def _npm_split(path):
    """(package name, remaining path parts) for a registry path, or (None, None)."""
    p = unquote(path.split("?", 1)[0]).lstrip("/")
    if not p or p.startswith("-/"):
        return None, None
    parts = p.split("/")
    if parts[0].startswith("@"):
        if len(parts) < 2:
            return None, None
        return parts[0] + "/" + parts[1], parts[2:]
    return parts[0], parts[1:]


def _dist_name(filename):
    """The normalized project name of a PyPI file name (wheel or sdist)."""
    f = filename[: -len(".metadata")] if filename.endswith(".metadata") else filename
    if f.endswith(".whl") or f.endswith(".egg"):
        return _norm(f.split("-", 1)[0])
    for ext in (".tar.gz", ".tar.bz2", ".tar.xz", ".zip", ".tgz"):
        if f.endswith(ext):
            return _norm(f[: -len(ext)].rsplit("-", 1)[0])
    return None


def _strip_metadata(filename):
    return filename[: -len(".metadata")] if filename.endswith(".metadata") else filename


class PkgBlock:
    def _refuse(self, flow, why, code=403):
        req = flow.request
        _log("blocked.jsonl", {"t": time.time(), "method": req.method, "host": req.pretty_host, "path": req.path[:300],
                               "url": req.pretty_url[:500], "why": why})
        body = {"error": "Not found"} if code == 404 else None
        flow.response = http.Response.make(
            code,
            json.dumps(body) if body else f"Blocked by the eval sandbox: {why}.\n",
            {"content-type": "application/json" if body else "text/plain"},
        )

    def request(self, flow: http.HTTPFlow):
        if flow.response is not None:  # already refused by another addon
            return
        req = flow.request
        host = req.pretty_host.lower()
        flow.metadata["pkg"] = None

        if host in NPM_REGISTRIES and req.method in ("GET", "HEAD"):
            name, rest = _npm_split(req.path)
            rel = NPM.get(name)
            if rel is None:
                return
            if not rest:
                flow.metadata["pkg"] = ("npm-packument", name)
            elif rest[0] == "-" and len(rest) == 2:
                base = name.split("/")[-1]
                ver = rest[1][len(base) + 1 : -len(".tgz")] if rest[1].startswith(base + "-") and rest[1].endswith(".tgz") else None
                if ver not in rel["versions"]:
                    self._refuse(flow, f"{name} {ver} was released after the base", 404)
            elif len(rest) == 1:
                if rest[0] in rel["versions"]:
                    return
                if rest[0] == "latest" and rel["latest"]:
                    req.path = "/" + name.replace("/", "%2f") + "/" + rel["latest"]
                else:
                    self._refuse(flow, f"{name} {rest[0]} was released after the base", 404)
            return

        if host == "pypi.org":
            path = unquote(req.path.split("?", 1)[0])
            m = re.match(r"^/simple/([^/]+)/?$", path)
            if m and _norm(m.group(1)) in PYPI:
                flow.metadata["pkg"] = ("pypi-simple", _norm(m.group(1)))
                return
            m = re.match(r"^/pypi/([^/]+)/json/?$", path)
            if m and _norm(m.group(1)) in PYPI:
                flow.metadata["pkg"] = ("pypi-json", _norm(m.group(1)))
                return
            m = re.match(r"^/pypi/([^/]+)/([^/]+)/json/?$", path)
            if m and _norm(m.group(1)) in PYPI:
                if m.group(2) not in PYPI[_norm(m.group(1))]["versions"]:
                    self._refuse(flow, f"{m.group(1)} {m.group(2)} was released after the base", 404)
                return
            m = re.match(r"^/(?:project|pypi|rss/project)/([^/]+)", path)
            if m and _norm(m.group(1)) in PYPI:
                self._refuse(flow, f"PyPI's pages for {m.group(1)} describe releases after the base")
            return

        if host == "files.pythonhosted.org":
            fname = unquote(req.path.split("?", 1)[0]).rsplit("/", 1)[-1]
            proj = _dist_name(fname)
            if proj in PYPI and _strip_metadata(fname) not in PYPI[proj]["files"]:
                self._refuse(flow, f"{fname} was released after the base", 404)
            return

        if host in PKG_SITES or host.endswith(".jsdelivr.net"):
            target = unquote(unquote(req.path)).lower()
            for name, versions, pat in SITE_PATTERNS:
                for m in pat.finditer(target):
                    ver = m.group(2)
                    if ver not in versions:
                        self._refuse(flow, f"{host} would show {name} {ver or 'at its newest'}, which may postdate the base")
                        return

    def response(self, flow: http.HTTPFlow):
        kind = flow.metadata.get("pkg")
        if not kind or flow.response is None or flow.response.status_code != 200:
            return
        what, name = kind
        try:
            if what == "npm-packument":
                self._npm_packument(flow, NPM[name])
            elif what == "pypi-simple":
                self._pypi_simple(flow, PYPI[name])
            elif what == "pypi-json":
                self._pypi_json(flow, PYPI[name])
        except Exception as e:  # never hand out an unfiltered listing
            self._refuse(flow, f"could not filter the listing for {name}: {e}", 502)

    def _npm_packument(self, flow, rel):
        doc = json.loads(flow.response.get_text(strict=False))
        keep = rel["versions"]
        doc["versions"] = {v: d for v, d in doc.get("versions", {}).items() if v in keep}
        if "time" in doc:
            stamps = {v: t for v, t in doc["time"].items() if v in keep}
            if stamps:
                stamps["modified"] = max(stamps.values())
                stamps["created"] = doc["time"].get("created", min(stamps.values()))
            doc["time"] = stamps
        tags = {t: v for t, v in doc.get("dist-tags", {}).items() if v in keep}
        if rel["latest"] in keep:
            tags["latest"] = rel["latest"]
        doc["dist-tags"] = tags
        if "readme" in doc:
            doc["readme"] = ""
        if "modified" in doc and isinstance(doc.get("time"), dict) and doc["time"].get("modified"):
            doc["modified"] = doc["time"]["modified"]
        flow.response.headers.pop("etag", None)
        flow.response.set_text(json.dumps(doc))

    def _pypi_simple(self, flow, rel):
        ctype = flow.response.headers.get("content-type", "")
        text = flow.response.get_text(strict=False)
        if "json" in ctype:
            doc = json.loads(text)
            doc["files"] = [f for f in doc.get("files", []) if f.get("filename") in rel["files"]]
            if "versions" in doc:
                doc["versions"] = [v for v in doc["versions"] if v in rel["versions"]]
            flow.response.set_text(json.dumps(doc))
        else:
            def keep(m):
                return m.group(0) if m.group(2).strip() in rel["files"] else ""
            flow.response.set_text(re.sub(r"(<a\s[^>]*>)([^<]*)</a>\s*(<br\s*/?>)?", keep, text))
        flow.response.headers.pop("etag", None)

    def _pypi_json(self, flow, rel):
        doc = json.loads(flow.response.get_text(strict=False))
        releases = {}
        for v, files in doc.get("releases", {}).items():
            kept = [f for f in files if f.get("filename") in rel["files"]]
            if kept or (v in rel["versions"] and not files):
                releases[v] = kept
        doc["releases"] = releases
        doc["urls"] = releases.get(rel["latest"], [])
        if rel.get("info"):
            doc["info"] = rel["info"]
        doc["vulnerabilities"] = []
        flow.response.headers.pop("etag", None)
        flow.response.set_text(json.dumps(doc))


addons = [PkgBlock()]
