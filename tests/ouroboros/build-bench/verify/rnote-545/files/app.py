"""Runs the built Rnote on a virtual display and uses it as a person does: with the mouse, the keyboard and the
accessible names of what is on the screen."""
import os, re, shutil, signal, subprocess, tempfile, time
from pathlib import Path

import gi
gi.require_version("Atspi", "2.0")
from gi.repository import Atspi

BIN, CLI, SCHEMA = (os.environ[k] for k in ("RNOTE", "RNOTE_CLI", "GSETTINGS_SCHEMA_DIR"))
INTERVAL = 5
# What an app may call the way back to a lost drawing, and what it may call the way out.
YES = r"recover|restore|open|load|keep|reopen|continue|resume|import|\byes\b|\bok\b"
NO = r"discard|delete|remove|trash|don.t|\bnot?\b|cancel|ignore|later|dismiss|close|folder|director|file manager"


def sh(*a, **k):
    return subprocess.run(a, capture_output=True, text=True, timeout=60, **k)


def until(test, seconds, step=0.5):
    end = time.time() + seconds
    while True:
        got = test()
        if got or time.time() > end:
            return got
        time.sleep(step)


class Home:
    """One user's home folder. The runs of the app in it are one user's sessions, one after the other."""

    def __init__(self, autosave=True, new_settings=()):
        self.dir = Path(tempfile.mkdtemp(prefix="user-", dir="/home"))
        self.runtime = Path(tempfile.mkdtemp(prefix="run-", dir="/run"))
        for d in ("Documents", ".config/glib-2.0/settings"):
            (self.dir / d).mkdir(parents=True)
        lines = ["[com/github/flxzt/rnote]", f"autosave={str(autosave).lower()}", f"autosave-interval-secs=uint32 {INTERVAL}", *new_settings]
        (self.dir / ".config/glib-2.0/settings/keyfile").write_text("\n".join(lines) + "\n")

    def drawings(self):
        """Every file that Rnote can open, with the number of strokes in it, empty documents left out."""
        found = {}
        for root in (self.dir, self.runtime, Path("/tmp"), Path("/var/tmp")):
            for f in root.rglob("*"):
                try:
                    n = strokes_in(f) if f.is_file() and not f.is_symlink() and "/keep-" not in str(f) else 0
                except FileNotFoundError:
                    continue
                if n:
                    found[str(f)] = n
        return found

    def power_cut(self, app):
        """The battery is empty: the app stops at once, and what the system keeps in memory or wipes at a start is gone."""
        app.kill()
        for d in (Path("/tmp"), self.runtime):
            for f in d.iterdir():
                if not f.name.startswith((".X", "dbus-", "keep-")):
                    shutil.rmtree(f, ignore_errors=True) if f.is_dir() else f.unlink(missing_ok=True)


def strokes_in(f):
    """The number of brush strokes in a file, 0 when Rnote can't open it."""
    head = f.open("rb").read(16)
    if f.suffix in (".png", ".svg", ".log") or not head:
        return 0
    with tempfile.TemporaryDirectory(prefix="keep-") as d:
        shutil.copy(f, f"{d}/a.rnote")
        sh(CLI, "export", "doc", "--no-background", "--no-pattern", "--on-conflict", "overwrite", "--output-file", f"{d}/a.svg", f"{d}/a.rnote")
        svg = Path(d, "a.svg")
        return svg.read_text().split("</defs>")[-1].count("<path") if svg.exists() else 0


class App:
    def __init__(self, home, *args):
        env = {k: v for k, v in os.environ.items() if not k.startswith("XDG_")}
        env |= {"HOME": str(home.dir), "XDG_RUNTIME_DIR": str(home.runtime), "GSETTINGS_BACKEND": "keyfile", "GDK_BACKEND": "x11", "GDK_DEBUG": "no-portals", "RUST_LOG": "rnote=debug"}
        self.home, self.log = home, open(f"{home.dir}.log", "a")
        self.p = subprocess.Popen([BIN, *map(str, args)], env=env, cwd=home.dir, stdout=self.log, stderr=self.log, start_new_session=True)
        if not until(lambda: self.find("button", "New Tab"), 90):
            raise RuntimeError("Rnote did not show its window")
        time.sleep(4)

    def kill(self):
        if self.p.poll() is None:
            os.killpg(self.p.pid, signal.SIGKILL)
        self.p.wait()
        time.sleep(1)

    def nodes(self):
        """Everything on the screen, as (role, name, object)."""
        out = []

        def walk(o):
            try:
                name = (o.get_name() or "").strip()
                if o.get_role_name() != "application":
                    if not o.get_state_set().contains(Atspi.StateType.SHOWING):
                        return
                    out.append((o.get_role_name(), name, o))
                for i in range(o.get_child_count()):
                    walk(o.get_child_at_index(i))
            except Exception:  # it went away while we looked
                pass
        desk = Atspi.get_desktop(0)
        for i in range(desk.get_child_count()):
            try:
                a = desk.get_child_at_index(i)
                if "rnote" in a.get_name().lower():
                    a.clear_cache()
                    walk(a)
            except Exception:
                pass
        return out

    def find(self, role, name=""):
        return [o for r, n, o in self.nodes() if re.search(role, r) and re.search(name, n, re.I)]

    def key(self, *keys):
        sh("xdotool", "key", "--delay", "100", *keys)
        time.sleep(1.5)

    def click(self, node):
        node.get_action_iface().do_action(0)
        time.sleep(1.5)

    def draw(self, strokes, top=300):
        """Draws short strokes, one below the other."""
        for s in range(strokes):
            y = top + 45 * s
            sh("xdotool", "mousemove", "500", str(y), "mousedown", "1")
            for i in range(20):
                sh("xdotool", "mousemove", str(500 + 8 * i), str(y + 5 * (i % 4)))
            sh("xdotool", "mouseup", "1")
            time.sleep(0.3)

    def save_as(self, name):
        """Saves the open document through the file dialog and returns the file."""
        f = self.home.dir / "Documents" / name
        self.key("ctrl+shift+s")
        if not until(lambda: self.find("text", "Name"), 15):
            raise RuntimeError("no dialog to save the document")
        self.key("ctrl+a")
        sh("xdotool", "type", "--delay", "40", str(f))
        self.key("Return")
        until(f.exists, 15)
        time.sleep(2)
        return f

    def buttons(self):
        """The buttons on the screen that a first start does not show, as (name, object)."""
        return [(n, o) for r, n, o in self.nodes() if re.search(r"button|link", r) and n and n not in App.usual]

    def offers(self):
        """The new buttons that would bring something back."""
        return [(n, o) for n, o in self.buttons() if re.search(YES, n, re.I) and not re.search(NO, n, re.I)]

    def take_back(self):
        """Accepts whatever the app offers after a start, and returns the names of the buttons used."""
        used = []
        if not self.offers():
            if self.find("^(dialog|alert)"):
                self.key("Return")
                return ["the dialog's default button"]
            self.key("F10")  # the app menu
            if entry := self.find("menu item|button", r"recover|restore|draft"):
                self.click(entry[0])
                used.append("an entry of the menu")
                time.sleep(3)
            else:
                self.key("Escape")
        while len(used) < 6 and (offers := self.offers()):
            offers.sort(key=lambda x: not re.search(r"\ball\b", x[0], re.I))
            used.append(offers[0][0])
            self.click(offers[0][1])
            time.sleep(3)
        return used

    def tabs(self):
        return max(1, len(self.find("page tab$")))

    def open_drawings(self):
        """The number of strokes in each open document."""
        files = []
        for i in range(self.tabs()):
            files.append(self.save_as(f"keep-seen-{i}.rnote"))
            self.key("ctrl+Tab")
        got = [strokes_in(f) for f in files if f.exists()]
        for f in files:
            f.unlink(missing_ok=True)
        return sorted(n for n in got if n)

    def picture(self, name):
        sh("import", "-window", "root", f"/tmp/keep-{name}.png")


App.usual = set()
