# `truncation_limit_lines` and `truncation_limit_chars` should accept integer values in .toml configs

I think in `pyproject.toml` and `pytest.toml`, pytest should accept integer values rather than strings. Currently it's the other way around - I get a type error when using integers and have to use strings.

```
E   TypeError: ...\pyproject.toml: config option 'truncation_limit_lines' expects a string, got int: 1000000
```

or 

```
E  TypeError: ...\pyproject.toml: config option 'truncation_limit_chars' expects a string, got int: 0
```


**Steps to reproduce:**

1. In `pyproject.toml` add:
```toml
[tool.pytest]
truncation_limit_lines = 0
truncation_limit_chars = 0
```

2. Sample test:
```python
def test_failure():
    assert {1: 2} == {3: 4}
```

**Current behavior:**
- Integers cause a TypeError

**Expected behavior:**
- Integers should be accepted (these are numeric limits)

**Environment:**
pytest version: `9.1.1`, Windows 11
