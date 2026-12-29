"""Drives files/app.py in Chrome as a user does, one new session per page, and prints one CHECK line per item."""
import os
import re
import subprocess
import sys
import tempfile
import time
import traceback
import urllib.request
from concurrent.futures import ProcessPoolExecutor

from playwright.sync_api import TimeoutError as Late
from playwright.sync_api import sync_playwright

PORT = 8599
HERE = os.path.dirname(os.path.abspath(__file__))
# Long enough for a rerun the widget should not have caused to show up.
SETTLE = 1.5


class Wrong(Exception):
    pass


class App:
    def __init__(self, browser, page):
        self.p = browser.new_context(viewport={"width": 1280, "height": 900}, permissions=["camera", "microphone"]).new_page()
        self.p.set_default_timeout(10000)
        self.p.goto(f"http://localhost:{PORT}/?page={page}")
        self.runs(1, 40)
        self.w = self.p.locator(".st-key-w")

    def read(self, name):
        for t in self.p.get_by_test_id("stText").all_inner_texts():
            if m := re.fullmatch(rf"{name}\[(.*)\]", t.strip(), re.S):
                return m[1]
        return None

    def error(self):
        found = self.p.get_by_test_id("stException").all_inner_texts()
        return f" (the page shows: {found[0][:250]})" if found else ""

    def wait(self, name, want, seconds=10):
        end = time.time() + seconds
        while (got := self.read(name)) != str(want):
            if time.time() > end:
                raise Wrong(f"{name} is {got}, not {want}{self.error()}")
            time.sleep(0.05)

    def runs(self, n, seconds=10):
        self.wait("END", n, seconds)

    def quiet(self, what, runs, value, name="RUNS"):
        """After `what`, the script has not run again and Python still has the old value."""
        time.sleep(SETTLE)
        if self.read(name) != str(runs):
            raise Wrong(f"{what} reran the script{self.error()}")
        self.wait("VALUE", value, 1)

    def apply(self):
        self.p.get_by_role("button", name="Apply", exact=True).click()

    def slide(self, key="w", steps=3):
        s = self.p.locator(f".st-key-{key}").get_by_role("slider").first
        s.focus()
        for _ in range(steps):
            s.press("ArrowRight")

    def shows(self, want):
        """The widget itself shows the new value: in its text, an input, a slider's value or its chosen option."""
        js = """(e) => [e.innerText, ...[...e.querySelectorAll('input,textarea')].map(i => i.type === 'checkbox' || i.type === 'radio' ? '' : i.value),
          ...[...e.querySelectorAll('[aria-valuenow]')].map(i => i.getAttribute('aria-valuenow') + ' ' + i.getAttribute('aria-valuetext'))].join(' | ')"""
        end = time.time() + 3
        while want not in (got := self.w.evaluate(js)):
            if time.time() > end:
                raise Wrong(f"the widget shows {got[:200]!r}, not {want}")
            time.sleep(0.05)

    def chosen(self, want):
        """The chosen option of a radio, checkbox or button group is `want` (its text, or how many are chosen)."""
        js = """(e) => [...e.querySelectorAll('input:checked, [aria-checked=true], [aria-pressed=true], [aria-selected=true], [data-testid$=Active]')]
          .map(i => (i.closest('label') ?? i).innerText || 'one')"""
        end = time.time() + 3
        while not (want is None and not (got := self.w.evaluate(js)) or want and any(want in g for g in self.w.evaluate(js))):
            if time.time() > end:
                raise Wrong(f"the widget shows {self.w.evaluate(js)} as chosen, not {want}")
            time.sleep(0.05)


def option(app, name):
    app.w.locator("input").first.click()
    app.p.get_by_role("option", name=name, exact=True).click()


def text(tag, commit):
    def act(app):
        app.w.locator(tag).fill("new")
        app.w.locator(tag).press(commit)
    return act


def segments(app, *parts):
    """Types a date or time into the later releases' segmented fields; False when the field is a plain input."""
    app.w.locator("[role=spinbutton], input:not([tabindex='-1'])").first.wait_for()
    seg = app.w.get_by_role("spinbutton")
    if not seg.count():
        return False
    for i, part in enumerate(parts):
        seg.nth(i).press_sequentially(part)
    return True


def date(app):
    if segments(app, "2026", "01", "20"):
        app.p.keyboard.press("Escape")
        return
    app.w.locator("input").first.click()
    app.p.get_by_label(re.compile(r"January 20(th)?,? 2026")).first.click()


def clock(app):
    if segments(app, "14", "30"):
        app.w.get_by_role("spinbutton").nth(1).press("Enter")
        return
    app.w.locator("input").first.fill("14:30")
    app.w.locator("input").first.press("Enter")


def moment(app):
    if segments(app, "2026", "01", "20", "14", "30"):
        app.p.keyboard.press("Escape")
        return
    app.w.locator("input").first.fill("2026/01/20, 14:30")
    app.w.locator("input").first.press("Enter")
    app.p.mouse.click(800, 800)


def color(app):
    app.w.get_by_test_id("stColorPickerBlock").click()
    box = app.p.get_by_test_id("stColorPickerPopover").locator("input").first
    box.fill("#00ff00")
    box.press("Escape")
    if app.p.get_by_test_id("stColorPickerPopover").count():
        app.p.mouse.click(800, 800)


def upload(app):
    app.w.locator("input[type=file]").set_input_files({"name": "notes.txt", "mimeType": "text/plain", "buffer": b"hello"})
    app.shows("notes.txt")


def photo(app):
    button = app.w.get_by_test_id("stCameraInputButton").first
    app.p.wait_for_function("() => document.querySelector('.st-key-w video')?.videoWidth > 0")
    button.click()
    app.w.get_by_text("Clear photo").wait_for()


def sound(app):
    app.w.get_by_role("button", name=re.compile("^Record")).click()
    time.sleep(1.5)
    app.w.get_by_role("button", name=re.compile("^Stop recording")).click()
    app.w.hover()
    app.w.get_by_role("button", name=re.compile("^Clear recording")).wait_for()


def edit(app, value="77"):
    box = app.w.locator("canvas").first.bounding_box()
    app.p.mouse.click(box["x"] + 30, box["y"] + 52)
    app.p.keyboard.press("Enter")
    cell = app.p.get_by_test_id("portal").or_(app.p.locator("#portal")).locator("input, textarea").first
    cell.fill(value)
    cell.press("Enter")


def click(name):
    return lambda app: app.w.get_by_text(name, exact=True).first.click()


# page: what the user does, what Python has before and after, and how the widget itself shows the new value.
WIDGETS = {
    "slider": (lambda a: a.slide(), "25", "28", lambda a: a.shows("28")),
    "select_slider": (lambda a: a.slide(steps=2), "'ant'", "'cat'", lambda a: a.shows("cat")),
    "text_input": (text("input", "Enter"), "'old'", "'new'", lambda a: a.shows("new")),
    "text_area": (text("textarea", "Control+Enter"), "'old'", "'new'", lambda a: a.shows("new")),
    "number_input": (lambda a: a.w.get_by_test_id("stNumberInputStepUp").click(), "25", "26", lambda a: a.shows("26")),
    "selectbox": (lambda a: option(a, "cat"), "'ant'", "'cat'", lambda a: a.shows("cat")),
    "multiselect": (lambda a: (option(a, "cat"), a.p.keyboard.press("Escape")), "[]", "['cat']", lambda a: a.shows("cat")),
    "radio": (click("cat"), "'ant'", "'cat'", lambda a: a.chosen("cat")),
    "checkbox": (click("W"), "False", "True", lambda a: a.chosen("W")),
    "toggle": (click("W"), "False", "True", lambda a: a.chosen("W")),
    "date_input": (date, "2026-01-15", "2026-01-20", None),
    "time_input": (clock, "08:45:00", "14:30:00", None),
    "datetime_input": (moment, "2026-01-15T08:45:00", "2026-01-20T14:30:00", None),
    "color_picker": (color, "'#ff0000'", "'#00ff00'", None),
    "pills": (click("cat"), "None", "'cat'", lambda a: a.chosen("cat")),
    "segmented_control": (click("cat"), "None", "'cat'", lambda a: a.chosen("cat")),
    "feedback": (lambda a: a.w.get_by_role("button").or_(a.w.get_by_role("radio")).nth(3).click(force=True), "None", "3", None),
    "file_uploader": (upload, "None", "file of some bytes", lambda a: a.shows("notes.txt")),
    "camera_input": (photo, "None", "file of some bytes", None),
    "audio_input": (sound, "None", "file of some bytes", None),
    "clear_text": (lambda a: (a.w.locator("input").fill(""), a.w.locator("input").press("Enter")), "'old'", "''", None),
    "clear_pills": (click("bee"), "'bee'", "None", lambda a: a.chosen(None)),
    "clear_multiselect": (lambda a: (a.w.locator("input").first.focus(), a.p.keyboard.press("Backspace"), a.p.keyboard.press("Escape")), "['bee']", "[]", None),
}


def widget(name):
    def run(browser):
        act, before, after, shown = WIDGETS[name]
        app = App(browser, name)
        app.wait("VALUE", before)
        act(app)
        if shown:
            shown(app)
        app.quiet("the change", 1, before)
        app.apply()
        app.runs(2)
        app.wait("VALUE", after)
        app.wait("STATE", after)
        if shown:
            shown(app)
        app.quiet("the button's own rerun", 2, after)
    return run


def data_editor(browser):
    app = App(browser, "data_editor")
    app.wait("VALUE", "1 2")
    app.w.locator("canvas").first.wait_for()
    time.sleep(1)
    edit(app)
    app.quiet("the edit", 1, "1 2")
    app.apply()
    app.runs(2)
    app.wait("VALUE", "77 2")
    app.quiet("the button's own rerun", 2, "77 2")


def data_editor_click(browser):
    app = App(browser, "data_editor")
    app.w.locator("canvas").first.wait_for()
    time.sleep(1)
    button = app.p.get_by_role("button", name="Apply", exact=True)
    at = button.bounding_box()
    edit(app)
    app.p.mouse.click(at["x"] + at["width"] / 2, at["y"] + at["height"] / 2)
    app.runs(2)
    app.wait("VALUE", "77 2", 3)


def typed_then_click(name, tag, value, after):
    def run(browser):
        app = App(browser, name)
        app.w.locator(tag).click()
        app.w.locator(tag).fill(value)
        app.apply()
        app.runs(2)
        app.wait("VALUE", after, 3)
    return run


def form(browser):
    app = App(browser, "form")
    app.wait("VALUE", "25 old")
    app.slide()
    app.p.locator(".st-key-t input").fill("new")
    app.p.locator(".st-key-t input").press("Tab")
    app.quiet("a change inside the form", 1, "25 old")
    app.apply()
    app.runs(2)
    app.wait("VALUE", "28 new")


def fragment(browser):
    app = App(browser, "fragment")
    app.slide()
    app.shows("28")
    app.quiet("a change inside a fragment", 1, "25", "PARTS")
    app.apply()
    app.wait("PARTS", 2)
    app.wait("VALUE", "28")
    if app.read("RUNS") != "1":
        raise Wrong("the fragment's button reran the whole app")


def default(browser):
    app = App(browser, "default")
    app.slide(steps=1)
    app.wait("VALUE", "26 25 0")
    app.slide("c", 1)
    app.wait("VALUE", "26 26 1")


def busy(browser):
    app = App(browser, "busy")
    app.p.get_by_role("button", name="Work", exact=True).click()
    app.p.get_by_text("WORKING", exact=True).wait_for()
    app.slide()
    try:
        app.p.get_by_text("WORK DONE", exact=True).wait_for(timeout=15000)
    except Late:
        raise Wrong(f"moving the slider stopped the running script{app.error()}") from None
    app.wait("VALUE", "25")
    app.runs(2)


def others(browser):
    app = App(browser, "others")
    app.slide()
    app.p.locator(".st-key-t").get_by_text("T", exact=True).click()
    app.quiet("two changes", 1, "25 False False")
    app.p.locator(".st-key-n").get_by_text("Normal", exact=True).click()
    app.runs(2)
    app.wait("VALUE", "28 True True")
    app.shows("28")


def misspelled(browser):
    app = App(browser, "misspelled")
    got = app.read("VALUE") or ""
    if got == "NotImplementedError: a plain flag":
        return
    if got == "accepted":
        raise Wrong("a misspelled value is accepted without a word")
    print(f"misspelled: {got}", flush=True)


def widgets(*names):
    return {n: widget(n) for n in names}


ITEMS = {
    "slider": widgets("slider"),
    "text-number": widgets("text_input", "text_area", "number_input"),
    "options": widgets("select_slider", "selectbox", "multiselect"),
    "toggles": widgets("radio", "checkbox", "toggle"),
    "pickers": widgets("date_input", "time_input", "datetime_input", "color_picker"),
    "buttons": widgets("pills", "segmented_control", "feedback"),
    "files": widgets("file_uploader", "camera_input", "audio_input"),
    "data-editor": {"data_editor": data_editor},
    "other-widget-delivers": {"others": others},
    "running-script": {"busy": busy},
    "fragment": {"fragment": fragment},
    "in-form": {"form": form},
    "cleared": widgets("clear_text", "clear_pills", "clear_multiselect"),
    "type-then-click": {
        "text_input": typed_then_click("text_input", "input", "new", "'new'"),
        "text_area": typed_then_click("text_area", "textarea", "new", "'new'"),
        "number_input": typed_then_click("number_input", "input", "41", "41"),
    },
    "data-editor-click": {"data_editor": data_editor_click},
    "default-reruns": {"default": default},
    "misspelled": {"misspelled": misspelled},
}


def item(name):
    """Runs one item's parts, each on its own page and tried once more when it fails, and returns its CHECK line."""
    problems = []
    with sync_playwright() as pw:
        browser = pw.chromium.launch(executable_path="/usr/bin/google-chrome", args=["--no-sandbox", "--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream"])
        for part, run in ITEMS[name].items():
            for last in (False, True):
                try:
                    run(browser)
                    break
                except Exception as e:  # noqa: BLE001
                    why = str(e) if isinstance(e, Wrong) else "".join(traceback.format_exception_only(e))
                    print(f"{name} {part}: {why}", flush=True)
                    if last:
                        problems.append(f"{part}: {why[:400]}")
        browser.close()
    return f"CHECK {name} {'fail ' + ' / '.join(problems) if problems else 'pass'}".replace("\n", " ")


if __name__ == "__main__":
    log = open(os.path.join(tempfile.gettempdir(), "st-app.log"), "w")
    server = subprocess.Popen(
        [sys.executable, "-m", "streamlit", "run", os.path.join(HERE, "app.py"), "--server.port", str(PORT), "--server.headless", "true",
         "--browser.gatherUsageStats", "false", "--global.developmentMode", "false", "--server.fileWatcherType", "none"],
        stdout=log, stderr=log)
    try:
        for _ in range(120):
            try:
                urllib.request.urlopen(f"http://localhost:{PORT}/_stcore/health", timeout=2)
                break
            except OSError:
                time.sleep(0.5)
        with ProcessPoolExecutor(4) as pool:
            for line in pool.map(item, [n for n in ITEMS if len(sys.argv) < 2 or n in sys.argv[1:]]):
                print(line, flush=True)
    finally:
        server.terminate()
        print(open(log.name).read()[-4000:])
