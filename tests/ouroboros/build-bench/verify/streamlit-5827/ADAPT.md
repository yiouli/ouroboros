# The adapter for streamlit-5827

The task leaves open how a script says "a change of this widget does not rerun the app". Write `adapter.py`, which the
test app imports while it runs, with two functions:

- `no_rerun(widget, *args, **kwargs)`: calls the Streamlit command named `widget` (such as `"slider"`) with the arguments
  given, adding whatever this change made to keep the widget from rerunning the app when the user changes it. Returns what
  the command returns. The tests call it with `slider`, `select_slider`, `text_input`, `text_area`, `number_input`,
  `selectbox`, `multiselect`, `radio`, `checkbox`, `toggle`, `date_input`, `time_input`, `datetime_input`,
  `color_picker`, `pills`, `segmented_control`, `feedback`, `file_uploader`, `camera_input`, `audio_input` and `data_editor`, always with a
  `key`. Call every widget the same way. Do not special-case one the change does not support: let it fail as it would for a user.
- `misspelled(widget, *args, **kwargs)`: the same call with a value the option does not know, such as a mode name with a typo.
  When the option is a plain true or false, it has no names to misspell: raise `NotImplementedError("a plain flag")`.
