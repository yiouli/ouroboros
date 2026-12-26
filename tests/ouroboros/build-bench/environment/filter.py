#!/usr/bin/env python3
"""Puts the bench's filter into a copy of a session's worktree, before the broker launches an environment from it.

A hosted environment has open internet, where the case's real fix is one request away. This makes the copy's
environment see what the case's box sees (sandbox/proxy): not the case's repository, and its own packages as they
stood at the base commit.

  - Running services: .bench-proxy/compose.yaml, layered over the spec, adds the service bench-proxy and gives every service
    the proxy variables and the proxy's certificate.
  - Image builds: each service builds from a filtered copy of its Dockerfile, where every build stage gets the proxy, and every RUN step runs under step.sh, which starts it. The step's
    proxy variables name only that proxy, so a step that starts without it (the exec form, RUN ["..."]) fails instead
    of reaching the open network.

All it adds is in .bench-proxy/, which the builds leave out of their images; of the project's own files it changes only
the spec's x-env block. It also names the environment's project, which the broker's token is limited to. What the filter can't cover (a remote
build context, an ADD or a RUN that fetches the repository) is refused, with a message the session reads.

  filter.py <copy> <config.json>    config: {"project", "repo", "packages", "ca_dir"}
"""
import base64
import io
import json
import os
import re
import sys
import tarfile

import yaml

HERE = os.path.dirname(os.path.abspath(__file__))
STEP_PROXY = "http://127.0.0.1:3128"
SERVICE_PROXY = "http://bench-proxy:3128"
CA = "/bench-ca.pem"
SPECS = ["compose.env.yaml", "compose.yaml", "compose.yml", "docker-compose.yaml", "docker-compose.yml"]


class Refused(Exception):
    pass


class Loader(yaml.SafeLoader):
    """YAML 1.2's scalars, as envd reads them: 22:22 and `on` are strings. Compose's merge tags read as plain values."""


Loader.yaml_implicit_resolvers = {
    k: [(t, r) for t, r in v if t in ("tag:yaml.org,2002:null", "tag:yaml.org,2002:merge")] for k, v in yaml.SafeLoader.yaml_implicit_resolvers.items()
}
Loader.add_implicit_resolver("tag:yaml.org,2002:bool", re.compile(r"^(?:true|True|TRUE|false|False|FALSE)$"), list("tTfF"))
Loader.add_implicit_resolver("tag:yaml.org,2002:int", re.compile(r"^[-+]?(?:0|[1-9][0-9]*)$"), list("-+0123456789"))
Loader.add_implicit_resolver("tag:yaml.org,2002:float", re.compile(r"^[-+]?[0-9]+\.[0-9]*$"), list("-+0123456789"))


def _tagged(loader, _suffix, node):
    if isinstance(node, yaml.MappingNode):
        return loader.construct_mapping(node, deep=True)
    if isinstance(node, yaml.SequenceNode):
        return loader.construct_sequence(node, deep=True)
    return loader.construct_scalar(node)


Loader.add_multi_constructor("!", _tagged)


def inside(root, *parts):
    """The path under root, refused when it or a symlink on it leads out: the copy's content is a session's."""
    p = os.path.realpath(os.path.join(root, *parts))
    if p != root and not p.startswith(root + os.sep):
        raise Refused(f"{os.path.join(*parts)} leads outside the repository")
    return p


def write(root, rel, text):
    p = os.path.join(root, rel)
    inside(root, os.path.dirname(rel) or ".")
    if os.path.islink(p):
        os.unlink(p)
    os.makedirs(os.path.dirname(p), exist_ok=True)
    with open(p, "w") as f:
        f.write(text)


def load(root, rel):
    p = inside(root, rel)
    if not os.path.isfile(p):
        return None
    with open(p) as f:
        doc = yaml.load(f, Loader)
    return doc if isinstance(doc, dict) else {}


def find_spec(root):
    for rel in SPECS:
        doc = load(root, rel)
        if doc is not None and "x-env" in doc:
            return rel, doc
    raise Refused("no environment spec found: add compose.env.yaml")


def refuse_own_image(image, repo):
    if names(repo).search(str(image).lower()):
        raise Refused(f"{image} is an image of the project itself, which may hold later work: use a plain base image")


def services_of(root, rel, doc, seen):
    """Every service of the spec and of the compose files it layers, with its builds merged as Compose merges them."""
    out = {}

    def add(d):
        for name, s in (d.get("services") or {}).items():
            build = (s or {}).get("build")
            if isinstance(build, str):
                build = {"context": build}
            have = out.setdefault(name, {"build": None, "images": []})
            have["images"].append((s or {}).get("image", ""))
            if build:
                have["build"] = {**(have["build"] or {}), **build}
            extends = (s or {}).get("extends")
            if isinstance(extends, dict) and extends.get("file"):
                raise Refused(f"service {name} extends another file, which this bench can't filter: write the service out in the spec")

    def visit(rel, d):
        if rel in seen:
            return
        seen.add(rel)
        for inc in d.get("include") or []:
            paths = inc if isinstance(inc, str) else (inc or {}).get("path") or []
            for p in [paths] if isinstance(paths, str) else paths:
                p = os.path.normpath(p)
                sub = load(root, p)
                if sub is not None:
                    visit(p, sub)
        add(d)

    visit(os.path.normpath(rel), doc)
    for f in ((doc["x-env"].get("compose") or {}).get("files") or []):
        sub = load(root, f)
        if sub is not None:
            visit(os.path.normpath(f), sub)
    return out


def names(repo):
    return re.compile(r"(^|[^a-z0-9_.-])" + re.escape(repo.lower()) + r"($|[^a-z0-9_-])")


URL = re.compile(r"(?:(?:https?|git|ssh)://|git@)[^\s\"';|&)]+")
INSTRUCTION = re.compile(r"^\s*([A-Za-z]+)\s+(.*)$", re.S)
HEREDOC = re.compile(r"<<-?\s*([\"']?)([A-Za-z_][A-Za-z0-9_]*)\1")


def instructions(text):
    """A Dockerfile as (instruction or None, its text) pieces that join back to the file: continuations and heredocs stay whole."""
    lines = text.splitlines(keepends=True)
    escape = "`" if re.match(r"^#\s*escape\s*=\s*`", text, re.I | re.M) else "\\"
    i = 0
    while i < len(lines):
        line = lines[i]
        if not line.strip() or line.lstrip().startswith("#"):
            yield None, line
            i += 1
            continue
        piece = line
        i += 1
        while i < len(lines) and (piece.rstrip().endswith(escape) or (lines[i - 1].lstrip().startswith("#") and lines[i - 1] is not line)):
            piece += lines[i]
            i += 1
        word = (INSTRUCTION.match(piece) or [None, ""])[1].upper()
        if word in ("RUN", "COPY", "ADD"):
            for m in HEREDOC.finditer(piece):
                while i < len(lines):
                    piece += lines[i]
                    i += 1
                    if lines[i - 1].strip() == m[2]:
                        break
        yield word, piece


def filter_dockerfile(text, stage, repo):
    named = names(repo)
    out, stages, head = [], set(), True
    for word, piece in instructions(text):
        if word == "FROM":
            m = re.match(r"^\s*FROM\s+(?:--platform=\S+\s+)?(\S+)(?:\s+AS\s+(\S+))?", piece, re.I)
            image, alias = m[1], (m[2] or "").lower()
            refuse_own_image(image, repo)
            if head:
                out.append(stage)
                head = False
            out.append(piece if piece.endswith("\n") else piece + "\n")
            if image.lower() != "scratch" and image.lower() not in stages:
                out.append('COPY --from=bench-filter /bench /bench\nSHELL ["/bench/step", "/bin/sh", "-c"]\n')
            if alias:
                stages.add(alias)
            continue
        if word == "SHELL":
            shell = json.loads(re.sub(r"\\\s*\n", " ", INSTRUCTION.match(piece)[2]))
            piece = f"SHELL {json.dumps(['/bench/step', *shell])}\n"
        for image in re.findall(r"(?:--from=|\bfrom=)([^\s,]+)", piece) if word in ("COPY", "RUN") else []:
            refuse_own_image(image, repo)
        own = next((u for u in URL.findall(piece.lower()) if named.search(u)), None) if word in ("ADD", "RUN") else None
        if own:
            raise Refused(f"{'an ADD' if word == 'ADD' else 'a RUN'} fetches the project's own repository ({own}), which this environment can't reach: copy from the build context instead")
        elif word is None and re.match(r"^#\s*syntax\s*=", piece) and not re.match(r"^#\s*syntax\s*=\s*(docker\.io/)?docker/dockerfile[:@\s]", piece):
            raise Refused("a custom Dockerfile syntax can't be filtered: use docker/dockerfile:1")
        out.append(piece)
    return "".join(out)


def proxy_stage(cfg):
    """The build stage that holds the proxy, whole in the Dockerfile's text, so it needs nothing from a build context."""
    buf = io.BytesIO()
    with tarfile.open(fileobj=buf, mode="w:gz", compresslevel=9) as tar:
        def add(name, data, mode=0o644):
            info = tarfile.TarInfo(name)
            # A fixed time, so the text is the same each time, and not zero: mitmproxy never loads a rule stamped zero.
            info.size, info.mode, info.mtime = len(data), mode, 1_000_000_000
            tar.addfile(info, io.BytesIO(data))
        read = lambda *p: open(os.path.join(HERE, *p), "rb").read()
        add("bench/step", read("step.sh"), 0o755)
        add("bench/proxy", read("proxy.sh"), 0o755)
        add("bench/rules/ready.py", read("ready.py"))
        for rule in ("repo_block.py", "pkg_block.py"):
            add(f"bench/rules/{rule}", read("..", "sandbox", "proxy", rule))
        add("bench/packages.json", json.dumps(cfg["packages"], sort_keys=True).encode())
        add("bench/case.env", f"export BLOCK_REPOS={cfg['repo']} PKG_CONFIG=/bench/packages.json PROXY_LOGS=${{PROXY_LOGS:-/tmp}}\n".encode())
        add("bench/apt.conf", f'Acquire::https::CaInfo "/bench/ca/bundle.pem";\n'.encode())
        for f in ("mitmproxy-ca.pem", "mitmproxy-ca-cert.pem", "mitmproxy-dhparam.pem", "bundle.pem"):
            add(f"bench/ca/{f}", open(os.path.join(cfg["ca_dir"], f), "rb").read())
    # gzip stamps the time in bytes 4 to 8: zeroed, the same case gives the same text and the builder's cache holds.
    data = bytearray(buf.getvalue())
    data[4:8] = b"\0\0\0\0"
    packed = "\n".join(re.findall(".{1,100}", base64.b64encode(bytes(data)).decode()))
    with open(os.path.join(HERE, "proxy.Dockerfile")) as f:
        return f.read().replace("{{files}}", packed)


def main(root, cfg):
    root = os.path.realpath(root)
    rel, doc = find_spec(root)
    services = services_of(root, rel, doc, set())
    if "bench-proxy" in services:
        raise Refused("bench-proxy is this bench's own service name")
    stage = proxy_stage(cfg)
    done, builds = {}, {}
    for name, s in services.items():
        for image in s["images"]:
            refuse_own_image(image, cfg["repo"])
        b = s["build"]
        if not b:
            continue
        context = str(b.get("context", "."))
        remote = [context, *(str(v) for v in (b.get("additional_contexts") or {}).values())] if not isinstance(b.get("additional_contexts"), list) else [context, *b["additional_contexts"]]
        if any(re.search(r"(https?|git|ssh)://|git@|\.git(#|$)", c) for c in remote):
            raise Refused(f"service {name} builds from a remote context, which this bench can't filter")
        if b.get("dockerfile_inline"):
            raise Refused(f"service {name} has an inline Dockerfile: put it in a file")
        path = inside(root, context, str(b.get("dockerfile", "Dockerfile")))
        if not os.path.isfile(path):
            continue
        top = inside(root, context)
        if (path, top) not in done:
            mine = done[path, top] = f".bench-proxy/{len(done) + 1}"
            with open(path) as f:
                write(root, f"{mine}/Dockerfile", filter_dockerfile(f.read(), stage, cfg["repo"]))
            ignore = next((p for p in (path + ".dockerignore", os.path.join(top, ".dockerignore")) if os.path.isfile(p)), None)
            kept = open(inside(root, os.path.relpath(ignore, root))).read().rstrip("\n") + "\n" if ignore else ""
            write(root, f"{mine}/Dockerfile.dockerignore", kept + ".bench-proxy\n")
        builds[name] = done[path, top]
        s["dockerfile"] = os.path.relpath(os.path.join(root, builds[name], "Dockerfile"), top)

    direct = ",".join(["localhost", "127.0.0.1", "::1", ".localhost", "bench-proxy", *services])
    env = {**{k: SERVICE_PROXY for k in ("HTTP_PROXY", "HTTPS_PROXY", "http_proxy", "https_proxy", "ALL_PROXY")}, "NO_PROXY": direct, "no_proxy": direct,
           **{k: CA for k in ("SSL_CERT_FILE", "REQUESTS_CA_BUNDLE", "CURL_CA_BUNDLE", "GIT_SSL_CAINFO", "PIP_CERT", "NODE_EXTRA_CA_CERTS")},
           "NODE_USE_ENV_PROXY": "1", "UV_NATIVE_TLS": "1"}
    layer = {"services": {
        name: {"environment": env, "volumes": [f"./.bench-proxy/ca.pem:{CA}:ro"], "depends_on": {"bench-proxy": {"condition": "service_healthy"}},
               **({"build": {**({"dockerfile": s["dockerfile"]} if "dockerfile" in s else {}), "args": {k: STEP_PROXY for k in ("HTTP_PROXY", "HTTPS_PROXY", "http_proxy", "https_proxy", "ALL_PROXY")}}} if s["build"] else {})}
        for name, s in services.items()}}
    layer["services"]["bench-proxy"] = {
        "build": {"context": "./.bench-proxy"}, "init": True, "restart": "unless-stopped",
        "healthcheck": {"test": ["CMD-SHELL", "test -e /tmp/ready"], "interval": "2s", "retries": 60}}
    write(root, ".bench-proxy/compose.yaml", json.dumps(layer, indent=1) + "\n")
    write(root, ".bench-proxy/Dockerfile", stage + 'FROM public.ecr.aws/docker/library/debian:bookworm-slim\nCOPY --from=bench-filter /bench /bench\nENV PROXY_READY=/tmp/ready\nCMD ["/bench/proxy", "3128", "0.0.0.0"]\n')
    write(root, ".bench-proxy/ca.pem", open(os.path.join(cfg["ca_dir"], "bundle.pem")).read())

    x = doc["x-env"]
    x["project"] = cfg["project"]
    x["compose"] = {**(x.get("compose") or {}), "files": [*((x.get("compose") or {}).get("files") or []), ".bench-proxy/compose.yaml"]}
    for name, mine in builds.items():
        if ((x.get("build") or {}).get(name) or {}).get("paths"):
            x["build"][name]["paths"].append(f"{mine}/**")
    x["build"] = {**(x.get("build") or {}), "bench-proxy": {"paths": [".bench-proxy/Dockerfile"]}}
    with open(inside(root, rel)) as f:
        text = f.read()
    # Only the x-env block is written again, as JSON, which is YAML: everything else keeps its text and its tags.
    block = re.compile(r"^x-env:.*\n?(?:(?:[ \t].*|#.*|)(?:\n|$))*", re.M)
    if not block.search(text):
        raise Refused("x-env must be a top-level key of the spec, unquoted")
    write(root, rel, block.sub(lambda _: "", text, count=1).rstrip("\n") + "\nx-env: " + json.dumps(x) + "\n")


if __name__ == "__main__":
    try:
        with open(sys.argv[2]) as f:
            main(sys.argv[1], json.load(f))
    except (Refused, yaml.YAMLError, OSError, ValueError, AttributeError, TypeError) as e:
        print(f"{type(e).__name__}: {e}" if not isinstance(e, Refused) else e, file=sys.stderr)
        sys.exit(1)
