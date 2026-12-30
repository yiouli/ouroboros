"""Runs the change's own controller, built from the checkout, against a real API server, on the real clock, and watches
the Ready condition of Certificates whose certificates expire within the minute.

    python checks.py <controller binary> <work folder> <CRD folder>
"""
import base64, datetime as dt, http.server, json, os, re, signal, ssl, subprocess, sys, threading, time, urllib.error, urllib.request
from cryptography import x509
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import rsa

BINARY, WORK, CRDS = sys.argv[1:4]
ENVTEST = os.environ["KUBEBUILDER_ASSETS"]
UTC = dt.timezone.utc
os.makedirs(WORK)
signal.signal(signal.SIGTERM, lambda *_: sys.exit(1))
procs = []
# How long after its expiry a certificate may still show as ready: at all, and for a prompt answer.
AT_ALL, PROMPT = 60, 10


def report(item, problems):
    print(f"CHECK {item} {'fail ' + '; '.join(problems)[:1200] if problems else 'pass'}", flush=True)


def spawn(name, *cmd):
    log = open(f"{WORK}/{name}.log", "ab")
    p = subprocess.Popen(cmd, stdout=log, stderr=log, env={**os.environ, "NO_PROXY": "*", "no_proxy": "*"})
    procs.append(p)
    return p


def until(what, f, seconds=60, every=0.25):
    end = time.time() + seconds
    while True:
        try:
            r = f()
        except (OSError, subprocess.CalledProcessError):
            r = None
        if r:
            return r
        if time.time() > end:
            raise TimeoutError(f"not within {seconds} s: {what}")
        time.sleep(every)


# --- the API server ---
API = "https://127.0.0.1:16443"
CTX = ssl._create_unverified_context()


def api(method, path, body=None, kind="application/json"):
    req = urllib.request.Request(API + path, method=method, data=None if body is None else json.dumps(body).encode(),
                                 headers={"Authorization": "Bearer admin", "Content-Type": kind})
    with urllib.request.build_opener(urllib.request.ProxyHandler({}), urllib.request.HTTPSHandler(context=CTX)).open(req, timeout=30) as r:
        return json.load(r)


def start_api():
    key = rsa.generate_private_key(65537, 2048)
    open(f"{WORK}/sa.key", "wb").write(pem_key(key))
    open(f"{WORK}/tokens", "w").write('admin,admin,admin,"system:masters"\n')
    kubeconfig = {"apiVersion": "v1", "kind": "Config", "current-context": "c", "contexts": [{"name": "c", "context": {"cluster": "c", "user": "u"}}],
                  "clusters": [{"name": "c", "cluster": {"server": API, "insecure-skip-tls-verify": True}}], "users": [{"name": "u", "user": {"token": "admin"}}]}
    json.dump(kubeconfig, open(f"{WORK}/kubeconfig", "w"))
    spawn("etcd", f"{ENVTEST}/etcd", "--data-dir", f"{WORK}/etcd", "--listen-client-urls", "http://127.0.0.1:12379", "--advertise-client-urls", "http://127.0.0.1:12379",
          "--listen-peer-urls", "http://127.0.0.1:12380", "--unsafe-no-fsync")
    spawn("apiserver", f"{ENVTEST}/kube-apiserver", "--etcd-servers=http://127.0.0.1:12379", "--secure-port=16443", "--bind-address=127.0.0.1", f"--cert-dir={WORK}/api",
          f"--token-auth-file={WORK}/tokens", "--authorization-mode=RBAC", "--service-cluster-ip-range=10.0.0.0/24", "--disable-admission-plugins=ServiceAccount",
          "--service-account-issuer=https://localhost", f"--service-account-key-file={WORK}/sa.key", f"--service-account-signing-key-file={WORK}/sa.key")
    until("the API server is ready", lambda: api("GET", "/api/v1/namespaces/default"), 120)
    subprocess.run([f"{ENVTEST}/kubectl", f"--kubeconfig={WORK}/kubeconfig", "apply", "--server-side", "-f", CRDS], check=True, stdout=subprocess.DEVNULL)
    until("the CRDs are served", lambda: api("GET", "/apis/cert-manager.io/v1/certificates") and api("GET", "/apis/acme.cert-manager.io/v1/orders"))


class Controller:
    """The controller for one namespace. Restarting it keeps its settings."""
    ports = iter(range(19400, 19500))

    def __init__(self, ns, *args):
        self.ns, self.port = ns, next(self.ports)
        self.cmd = [BINARY, f"--kubeconfig={WORK}/kubeconfig", "--leader-elect=false", f"--namespace={ns}", f"--metrics-listen-address=127.0.0.1:{self.port}",
                    f"--internal-healthz-listen-address=127.0.0.1:{next(self.ports)}", "--kube-api-qps=500", "--kube-api-burst=1000", *args]
        try:
            api("POST", "/api/v1/namespaces", {"metadata": {"name": ns}})
        except urllib.error.HTTPError as e:
            if e.code != 409:
                raise
        self.start()

    def start(self):
        self.p = spawn(f"controller-{self.ns}", *self.cmd)
        until("the controller serves metrics", self.metrics)

    def kill(self):
        self.p.send_signal(signal.SIGKILL)
        self.p.wait()

    def metrics(self):
        with urllib.request.build_opener(urllib.request.ProxyHandler({})).open(f"http://127.0.0.1:{self.port}/metrics", timeout=10) as r:
            return r.read().decode()

    def metric(self, name):
        return sum(float(v) for v in re.findall(rf"^{name}(?:\{{[^}}]*\}})? (\S+)$", self.metrics(), re.M))


# --- certificates ---
def pem_key(k):
    return k.private_bytes(serialization.Encoding.PEM, serialization.PrivateFormat.TraditionalOpenSSL, serialization.NoEncryption())


CA_KEY, KEY = (rsa.generate_private_key(65537, 2048) for _ in range(2))


def in_s(seconds):
    """A whole second that many seconds from now, as certificates hold no fractions."""
    return dt.datetime.fromtimestamp(int(time.time()) + seconds, UTC)


def leaf(not_after):
    name = lambda n: x509.Name([x509.NameAttribute(x509.NameOID.COMMON_NAME, n)])
    return (x509.CertificateBuilder().subject_name(name("example.com")).issuer_name(name("test CA")).public_key(KEY.public_key())
            .serial_number(x509.random_serial_number()).not_valid_before(min(not_after, in_s(0)) - dt.timedelta(hours=1)).not_valid_after(not_after)
            .add_extension(x509.SubjectAlternativeName([x509.DNSName("example.com")]), False)
            .add_extension(x509.AuthorityKeyIdentifier.from_issuer_public_key(CA_KEY.public_key()), False).sign(CA_KEY, hashes.SHA256()))


def put_secret(ns, name, cert, issuer=None):
    b64 = lambda b: base64.b64encode(b).decode()
    secret = {"metadata": {"name": name, "annotations": {"cert-manager.io/issuer-name": issuer} if issuer else {}}, "type": "kubernetes.io/tls",
              "data": {"tls.crt": b64(cert.public_bytes(serialization.Encoding.PEM)), "tls.key": b64(pem_key(KEY))}}
    try:
        api("POST", f"/api/v1/namespaces/{ns}/secrets", secret)
    except urllib.error.HTTPError as e:
        if e.code != 409:
            raise
        api("PUT", f"/api/v1/namespaces/{ns}/secrets/{name}", secret)


def crt_path(ns, name=""):
    return f"/apis/cert-manager.io/v1/namespaces/{ns}/certificates" + (f"/{name}" if name else "")


def put_certificate(ns, name, secret=None, issuer="gone"):
    api("POST", crt_path(ns), {"apiVersion": "cert-manager.io/v1", "kind": "Certificate", "metadata": {"name": name},
                               "spec": {"secretName": secret or name, "dnsNames": ["example.com"], "issuerRef": {"name": issuer}}})


def ready_of(crt):
    return next((c["status"] for c in crt.get("status", {}).get("conditions", []) if c["type"] == "Ready"), None)


def ready(ns, name):
    return ready_of(api("GET", crt_path(ns, name)))


def make(ns, name, not_after, issuer="gone", expect="True", annotate=None):
    put_secret(ns, name, leaf(not_after), annotate)
    put_certificate(ns, name, issuer=issuer)
    until(f"{name} is Ready={expect}", lambda: ready(ns, name) == expect, 20)


def watch(ns, expiries, seconds=AT_ALL):
    """Polls until each named Certificate stops being ready or its time is over. Gives how long after its expiry each did, in
    seconds: negative when it was too early, None when never."""
    got = {}
    while len(got) < len(expiries):
        for crt in api("GET", crt_path(ns))["items"]:
            name, now = crt["metadata"]["name"], time.time()
            if name in expiries and name not in got:
                late = now - expiries[name].timestamp()
                if ready_of(crt) != "True":
                    got[name] = late
                elif late > seconds:
                    got[name] = None
        time.sleep(0.3)
    return got


def lateness(got, limit, early=False):
    out = [f"{n} still showed Ready=True {limit} s after it expired" for n, late in got.items() if late is None or late > limit]
    return out + [f"{n} stopped being ready {-late:.0f} s before it expired" for n, late in got.items() if early and late is not None and late < 0]


# --- the checks ---
def expiry():
    """Every controller runs, and renewal is stuck because the issuer is gone, as in a maintainer's reproduction."""
    ns = "stuck"
    c = Controller(ns)
    make(ns, "healthy", in_s(7200))
    t = {f"expiring-{i}": in_s(40 + 3 * i) for i in range(4)}
    for name, at in t.items():
        make(ns, name, at)
    old, new = in_s(25), in_s(50)
    make(ns, "renewed", old)
    put_secret(ns, "renewed", leaf(new))
    got = watch(ns, {**t, "renewed": new})
    renewed = {"renewed": got.pop("renewed")}
    report("expired-not-ready", lateness(got, AT_ALL))
    report("prompt", lateness({**got, **renewed}, PROMPT))
    report("valid-stays-ready", [p for p in lateness({**got}, 10**9, early=True) if "before" in p] + ([] if ready(ns, "healthy") == "True" else ["a certificate valid for two hours is not ready"]))
    late = renewed["renewed"]
    report("follows-renewal", [f"a renewed certificate stopped being ready {-late:.0f} s before its new expiry"] if late is not None and late < 0 else lateness(renewed, AT_ALL))

    at = in_s(35)
    make(ns, "restarted", at)
    c.kill()
    c.start()
    if time.time() > at.timestamp() - 5:
        raise RuntimeError("the controller took too long to restart")
    report("after-restart", lateness(watch(ns, {"restarted": at}), AT_ALL))
    c.kill()


def quiet():
    """Only the readiness controller runs, so its work and its goroutines can be counted."""
    ns = "quiet"
    c = Controller(ns, "--controllers=certificates-readiness")
    make(ns, "centuries", dt.datetime(9999, 12, 31, 23, 59, 59, tzinfo=UTC))
    make(ns, "expired", in_s(-3600), expect="False")
    soon = in_s(6)
    # Not ready for another reason as well: its Secret says that another issuer signed it.
    make(ns, "expired-and-mismatched", soon, expect="False", annotate="another")
    time.sleep(max(0, soon.timestamp() - time.time()) + 5)
    before = c.metric("certmanager_controller_sync_call_count")
    time.sleep(20)
    n = c.metric("certmanager_controller_sync_call_count") - before
    report("no-busy-loop", ([f"with three certificates at rest the controller checked them {n:.0f} times in 20 s"] if n > 10 else [])
           + ([] if ready(ns, "centuries") == "True" else ["a certificate that expires in the year 9999 is not ready"]))

    idle = c.metric("go_goroutines")
    put_secret(ns, "shared", leaf(in_s(7200)))
    names = [f"many-{i}" for i in range(200)]
    for n in names:
        put_certificate(ns, n, "shared")
    until("200 certificates are ready", lambda: sum(ready_of(x) == "True" for x in api("GET", crt_path(ns))["items"]) >= 200, 120)
    for n in names:
        api("DELETE", crt_path(ns, n))
    time.sleep(1)
    try:
        until("the goroutines are gone", lambda: c.metric("go_goroutines") - idle < 100, 30)
        report("deleted-forgotten", [])
    except TimeoutError:
        report("deleted-forgotten", [f"30 s after 200 certificates were deleted, {c.metric('go_goroutines') - idle:.0f} more goroutines run than before they were made"])
    c.kill()


def ari():
    """The ACME server's renewal advice (ARI) is polled with a timer of its own, which must live beside the one for the expiry."""
    asked = []

    class Acme(http.server.BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def answer(self, code, body, **headers):
            data = json.dumps(body).encode()
            self.send_response(code)
            for k, v in {"Content-Type": "application/json", "Replay-Nonce": f"n{time.time_ns()}", "Content-Length": len(data), **headers}.items():
                self.send_header(k.replace("_", "-"), str(v))
            self.end_headers()
            if self.command != "HEAD":
                self.wfile.write(data)

        def do_GET(self):
            if self.path.startswith("/ari/"):
                asked.append(self.path[5:])
                return self.answer(200, {"suggestedWindow": {"start": in_s(3600).isoformat(), "end": in_s(5400).isoformat()}}, Retry_After=21600)
            self.answer(200, {"newNonce": f"{url}/nonce", "newAccount": f"{url}/account", "newOrder": f"{url}/order", "revokeCert": f"{url}/revoke", "keyChange": f"{url}/key", "renewalInfo": f"{url}/ari"})

        do_HEAD = do_GET

        def do_POST(self):
            self.rfile.read(int(self.headers.get("Content-Length", 0)))
            self.answer(201 if self.path == "/account" else 200, {"status": "valid", "contact": []}, Location=f"{url}/account/1")

        def log_message(self, *a):
            pass

    server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Acme)
    tls = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    open(f"{WORK}/acme.pem", "wb").write(leaf(in_s(7200)).public_bytes(serialization.Encoding.PEM) + pem_key(KEY))
    tls.load_cert_chain(f"{WORK}/acme.pem")
    server.socket = tls.wrap_socket(server.socket, server_side=True)
    url = f"https://127.0.0.1:{server.server_port}"
    threading.Thread(target=server.serve_forever, daemon=True).start()

    ns = "ari"
    c = Controller(ns, "--controllers=certificates-readiness,issuers", "--feature-gates=ACMEUseARI=true")
    api("POST", f"/apis/cert-manager.io/v1/namespaces/{ns}/issuers", {"apiVersion": "cert-manager.io/v1", "kind": "Issuer", "metadata": {"name": "acme"}, "spec": {"acme": {
        "server": f"{url}/directory", "skipTLSVerify": True, "privateKeySecretRef": {"name": "account"}, "solvers": [{"http01": {"ingress": {}}}]}}})
    until("the ACME issuer is ready", lambda: ready_of(api("GET", f"/apis/cert-manager.io/v1/namespaces/{ns}/issuers/acme")) == "True", 60)

    make(ns, "polled", in_s(7200), issuer="acme", annotate="acme")
    status = until("the renewal advice is in the status", lambda: api("GET", crt_path(ns, "polled"))["status"].get("acme", {}).get("ari"), 30)
    at = in_s(40)
    make(ns, "expiring", at, issuer="acme", annotate="acme")
    due, before = in_s(12), asked.count(status["certID"])
    api("PATCH", crt_path(ns, "polled") + "/status", {"status": {"acme": {"ari": {"nextCheck": due.strftime("%Y-%m-%dT%H:%M:%SZ")}}}}, "application/merge-patch+json")
    problems = lateness(watch(ns, {"expiring": at}), AT_ALL)
    if asked.count(status["certID"]) == before:
        problems.append("the renewal advice was not asked for again when its next check was due")
    report("beside-ari", problems)
    c.kill()


try:
    start_api()
    for f in (expiry, quiet, ari):
        try:
            f()
        except Exception as e:
            print(f"{f.__name__} stopped: {type(e).__name__}: {e}", flush=True)
finally:
    for p in procs:
        p.kill()
