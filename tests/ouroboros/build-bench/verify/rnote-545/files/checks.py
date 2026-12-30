"""Each check is one story of a user in a home folder of their own. Prints a CHECK line for each."""
import os, re, sys, time, traceback
from pathlib import Path
from app import App, Home, INTERVAL, until

# A save can take a few intervals, or come on a timer of its own.
patience = 150


def new_settings():
    """An option the change adds may be off at first, since the request allows an option: turns each one on, and makes each
    interval short."""
    keys = lambda f: dict(re.findall(r'<key name=[\'"]([^\'"]+)[\'"] type=[\'"](\w+)[\'"]', Path(f).read_text()))
    base, now = keys(os.environ["BASE_SCHEMA"]), keys(next(Path(os.environ["GSETTINGS_SCHEMA_DIR"]).glob("*.xml")))
    added = {k: t for k, t in now.items() if k not in base}
    return [f"{k}=true" for k, t in added.items() if t == "b"] + [f"{k}={'uint32 ' if t == 'u' else ''}{INTERVAL}" for k, t in added.items() if t in "uid" and re.search("sec|interval", k)]


def in_sight(home, drawings):
    """The files a user finds by looking: those in no hidden folder of the home."""
    return sorted(n for f, n in drawings.items() if f.startswith(f"{home.dir}/") and "/." not in f)


def bring_back(home):
    """Starts Rnote again, takes what it offers, and returns the strokes of each drawing the user now has, and how."""
    app = App(home)
    app.picture("restart")
    used = app.take_back()
    seen = app.open_drawings()
    app.kill()
    return seen, f"after a restart {f'and {used} ' if used else ''}the open documents hold {seen or 'no'} strokes"


def has(got, wanted):
    return all(got.count(n) >= wanted.count(n) for n in wanted)


def one_drawing():
    """A drawing that was never saved, then an empty battery."""
    global patience
    home = Home(new_settings=SETTINGS)
    app = App(home)
    app.draw(3)
    app.picture("drawn")
    until(lambda: 3 in home.drawings().values(), patience, 3)
    home.power_cut(app)
    files = home.drawings()
    names = [os.path.relpath(f, home.dir) for f in files]
    seen, how = bring_back(home)
    kept, back = 3 in files.values(), 3 in seen
    if not (kept or back):
        patience = 40
    said = f"files with a drawing after the power cut: {names or 'none'}; {how}"
    report("draft-kept", kept or back, said)
    report("draft-comes-back", back or has(in_sight(home, files), [3]), said)
    bad = [n for n in names if any(re.search(r'[<>:"|?*\\]|[ .]$', p) for p in Path(n).parts)]
    report("names-fit-windows", bool(names) and not bad, f"{bad or names or 'no draft was saved'}")


def later_strokes():
    home = Home(new_settings=SETTINGS)
    app = App(home)
    app.draw(3)
    until(lambda: 3 in home.drawings().values(), patience, 3)
    app.draw(2, top=500)
    until(lambda: 5 in home.drawings().values(), patience, 3)
    home.power_cut(app)
    files = home.drawings()
    if 5 in files.values():
        return True, "5 strokes on disk"
    seen, how = bring_back(home)
    return 5 in seen, f"3 strokes, a save, 2 more strokes and a power cut left {sorted(files.values()) or 'nothing'} on disk; {how}"


def several_drafts():
    home = Home(new_settings=SETTINGS)
    app = App(home)
    app.draw(3)
    app.key("ctrl+t")
    app.draw(5)
    both = lambda: has(sorted(home.drawings().values()), [3, 5])
    until(both, patience, 3)
    home.power_cut(app)
    if both():
        return True, "both on disk"
    files = home.drawings()
    seen, how = bring_back(home)
    return has(seen, [3, 5]), f"drawings of 3 and 5 strokes in two tabs left {sorted(files.values()) or 'nothing'} on disk; {how}"


def saved_document():
    home = Home(new_settings=SETTINGS)
    app = App(home)
    app.draw(3)
    f = app.save_as("mine.rnote")
    app.draw(2, top=500)
    ok = until(lambda: home.drawings().get(str(f)) == 5, patience, 3)
    app.kill()
    return ok, f"the saved file holds {home.drawings().get(str(f), 0)} of 5 strokes"


def switched_off():
    home = Home(autosave=False)
    app = App(home)
    app.draw(3)
    time.sleep(6 * INTERVAL)
    app.kill()
    files = home.drawings()
    return not files, f"with autosave off, files written: {[os.path.relpath(f, home.dir) for f in files] or 'none'}"


def nothing_left(home, but=None):
    """No draft is on disk or offered at the next start."""
    left = [os.path.relpath(f, home.dir) for f in home.drawings() if f != str(but)]
    app = App(home)
    offers = [n for n, _ in app.offers()]
    app.kill()
    return not left and not offers, f"left on disk: {left or 'nothing'}, offered at the next start: {offers or 'nothing'}"


def leave(app):
    """Closes the window with its button and gives up what is unsaved. Returns whether the app asked about it."""
    app.click(app.find("button", "^Close$")[0])
    asked = until(lambda: app.p.poll() is not None or app.find("button", "discard|don.t save|without saving"), 15)
    if isinstance(asked, list):
        app.click(asked[0])
        until(lambda: app.p.poll() is not None, 15)
    closed = app.p.poll() is not None
    app.kill()
    if not closed:
        raise RuntimeError("the window did not close")
    return isinstance(asked, list)


def saved_draft_goes():
    """The reviewer's steps: draw, wait for the draft, save as a file, open a new tab, close the first, quit."""
    home = Home(new_settings=SETTINGS)
    app = App(home)
    app.draw(3)
    until(lambda: home.drawings(), patience, 3)
    f = app.save_as("mine.rnote")
    if home.drawings().get(str(f)) != 3:
        raise RuntimeError("the drawing could not be saved as a file")
    app.key("ctrl+t")
    app.key("ctrl+Tab")
    app.key("ctrl+w")
    leave(app)
    return nothing_left(home, but=f)


def discarded_draft_goes():
    home = Home(new_settings=SETTINGS)
    app = App(home)
    app.draw(3)
    until(lambda: home.drawings(), patience, 3)
    if leave(app):
        return nothing_left(home)
    seen, how = bring_back(home)
    return 3 in seen, f"the window closed without a question; {how}"


def second_power_cut():
    home = Home(new_settings=SETTINGS)
    app = App(home)
    app.draw(3)
    until(lambda: home.drawings(), patience, 3)
    home.power_cut(app)
    app = App(home)
    used = app.take_back()
    app.picture("taken")
    home.power_cut(app)
    if has(in_sight(home, home.drawings()), [3]):
        return True, "on disk"
    seen, how = bring_back(home)
    return 3 in seen, f"brought back with {used or 'no button'}, then a second power cut: {how}"


def report(name, ok, why):
    print(f"CHECK {name} {'pass' if ok else 'fail'} {' '.join(str(why).split())}", flush=True)


SETTINGS = new_settings()
print(f"settings the change adds, as tested: {SETTINGS}")
first = App(Home())
App.usual = {n for _, n, _ in first.nodes()}
first.kill()
STORIES = {"later-strokes-kept": later_strokes, "several-drafts-kept": several_drafts, "saved-documents": saved_document, "off-means-off": switched_off,
           "saved-draft-goes": saved_draft_goes, "discarded-draft-goes": discarded_draft_goes, "second-power-cut": second_power_cut}
ONLY = sys.argv[1:]
for name, story in {"": one_drawing, **STORIES}.items():
    if ONLY and name not in ONLY and (name or "draft-kept" not in ONLY):
        continue
    began = time.time()
    try:
        got = story()
        if got:
            report(name, *got)
    except Exception as e:
        traceback.print_exc()
        for n in [name] if name else ["draft-kept", "draft-comes-back", "names-fit-windows"]:
            report(n, False, f"{type(e).__name__}: {e}")
    print(f"{name or 'one drawing'}: {time.time() - began:.0f} s", flush=True)
