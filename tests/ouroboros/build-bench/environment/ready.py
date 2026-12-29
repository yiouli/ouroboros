"""mitmproxy addon: makes the file PROXY_READY names once the proxy listens and its rules are loaded, which step.sh waits for."""
import os


def running():
    path = os.environ.get("PROXY_READY")
    if path:
        open(path, "w").close()
