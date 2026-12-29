"""One page per check, picked by ?page=. Each shows how often the script ran and what Python has for the widget."""
import datetime
import os
import sys
import time

import pandas as pd

import streamlit as st

sys.path.insert(0, os.environ["ADAPTER"])
from adapter import misspelled, no_rerun  # noqa: E402

page = st.query_params.get("page", "slider")
st.session_state.runs = st.session_state.get("runs", 0) + 1
D = datetime.date(2026, 1, 15)
FRAME = pd.DataFrame({"a": [1, 2], "b": [10, 20]})

WIDGETS = {
    "slider": ("slider", ["W", 0, 100, 25], {}),
    "select_slider": ("select_slider", ["W", ["ant", "bee", "cat", "dog"]], {}),
    "text_input": ("text_input", ["W", "old"], {}),
    "text_area": ("text_area", ["W", "old"], {}),
    "number_input": ("number_input", ["W", 0, 100, 25], {}),
    "selectbox": ("selectbox", ["W", ["ant", "bee", "cat"]], {}),
    "multiselect": ("multiselect", ["W", ["ant", "bee", "cat"]], {}),
    "radio": ("radio", ["W", ["ant", "bee", "cat"]], {}),
    "checkbox": ("checkbox", ["W"], {}),
    "toggle": ("toggle", ["W"], {}),
    "date_input": ("date_input", ["W", D], {}),
    "time_input": ("time_input", ["W", datetime.time(8, 45)], {}),
    "datetime_input": ("datetime_input", ["W", datetime.datetime(2026, 1, 15, 8, 45)], {}),
    "color_picker": ("color_picker", ["W", "#ff0000"], {}),
    "pills": ("pills", ["W", ["ant", "bee", "cat"]], {}),
    "segmented_control": ("segmented_control", ["W", ["ant", "bee", "cat"]], {}),
    "feedback": ("feedback", ["stars"], {}),
    "file_uploader": ("file_uploader", ["W"], {}),
    "camera_input": ("camera_input", ["W"], {}),
    "audio_input": ("audio_input", ["W"], {}),
    "clear_text": ("text_input", ["W", "old"], {}),
    "clear_pills": ("pills", ["W", ["ant", "bee", "cat"]], {"default": "bee"}),
    "clear_multiselect": ("multiselect", ["W", ["ant", "bee", "cat"]], {"default": ["bee"]}),
}


class Joined(str):
    """Several values in one line, shown as they are."""


def text(value):
    if isinstance(value, Joined):
        return value
    if hasattr(value, "getvalue"):
        return f"file of {'some' if value.getvalue() else 'no'} bytes"
    if isinstance(value, pd.DataFrame):
        return " ".join(str(x) for x in value["a"])
    if isinstance(value, (datetime.date, datetime.time)):
        return value.isoformat()
    return repr(value)


def show(value, name="VALUE"):
    st.text(f"{name}[{text(value)}]")


if page in WIDGETS:
    name, args, kwargs = WIDGETS[page]
    st.sidebar.button("Apply")
    value = no_rerun(name, *args, key="w", **kwargs)
    show(value)
    show(st.session_state.w, "STATE")
elif page == "data_editor":
    st.sidebar.button("Apply")
    show(no_rerun("data_editor", FRAME, key="w", hide_index=True))
elif page == "form":
    with st.form("f"):
        a = no_rerun("slider", "W", 0, 100, 25, key="w")
        b = no_rerun("text_input", "T", "old", key="t")
        st.form_submit_button("Apply")
    show(Joined(f"{a} {b}"))
elif page == "fragment":

    @st.fragment
    def part():
        st.session_state.parts = st.session_state.get("parts", 0) + 1
        value = no_rerun("slider", "W", 0, 100, 25, key="w")
        st.button("Apply")
        st.text(f"PARTS[{st.session_state.parts}]")
        show(value)

    part()
elif page == "default":

    def called():
        st.session_state.called = st.session_state.get("called", 0) + 1

    st.slider("W", 0, 100, 25, key="w")
    st.slider("C", 0, 100, 25, key="c", on_change=called)
    show(Joined(f"{st.session_state.w} {st.session_state.c} {st.session_state.get('called', 0)}"))
elif page == "busy":
    show(no_rerun("slider", "W", 0, 100, 25, key="w"))
    if st.button("Work"):
        st.text("WORKING")
        for _ in range(60):
            time.sleep(0.1)
            spot = st.empty()
        st.text("WORK DONE")
elif page == "others":
    st.sidebar.button("Apply")
    a = no_rerun("slider", "W", 0, 100, 25, key="w")
    b = no_rerun("checkbox", "T", key="t")
    st.checkbox("Normal", key="n")
    show(Joined(f"{a} {b} {st.session_state.n}"))
elif page == "misspelled":
    try:
        misspelled("slider", "W", 0, 100, 25, key="w")
        show(Joined("accepted"))
    except Exception as e:  # noqa: BLE001
        show(Joined(f"{type(e).__name__}: {e}"))

st.text(f"RUNS[{st.session_state.runs}]")
st.text(f"END[{st.session_state.runs}]")
