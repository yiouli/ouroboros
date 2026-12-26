import streamlit as st


def no_rerun(widget, *args, **kwargs):
    return getattr(st, widget)(*args, on_change="ignore", **kwargs)


def misspelled(widget, *args, **kwargs):
    return getattr(st, widget)(*args, on_change="ignroe", **kwargs)
