# create-pr — _dummy addenda

This is the neutrality fixture. It has no real repo behind it, so there is nothing
to warn about beyond what `profile.env` already states. Its one purpose is to let
the engine run, and be tested, with no real profile present.

- Every command named in `profile.env` here is fictional. Do not run them.
- Never open a real PR while resolved to this profile. If the engine resolves to
  `_dummy` against a real repo, that is a missing profile, and the fix is to write
  one, not to proceed.
