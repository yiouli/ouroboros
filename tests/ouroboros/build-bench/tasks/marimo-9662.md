# Remote storage limits fo view

### Describe the bug

I have a private aws s3 bucket with lots of elements. when I addit to marimo - it only shows the first N elements (I assume due to head operation) and I cannot select/explore other elements; (I see the folder started from A to N, and cannot see elements starts from W).

### Will you submit a PR?

- [ ] Yes

### Environment

<details>

```
{
  "marimo": "0.23.6",
  "editable": false,
  "location": "/home/jovyan/new_project/.venv/lib/python3.12/site-packages/marimo",
  "OS": "Linux",
  "OS Version": "6.12.83-113.160.amzn2023.x86_64",
  "Processor": "x86_64",
  "Python Version": "3.12.8",
  "Locale": "--",
  "Binaries": {
    "Browser": "--",
    "Node": "--",
    "uv": "0.7.8"
  },
  "Dependencies": {
    "click": "8.4.0",
    "docutils": "0.22.4",
    "itsdangerous": "2.2.0",
    "jedi": "0.19.2",
    "markdown": "3.10.2",
    "narwhals": "2.21.2",
    "packaging": "26.2",
    "psutil": "7.2.2",
    "pygments": "2.20.0",
    "pymdown-extensions": "10.21.3",
    "pyyaml": "6.0.3",
    "starlette": "1.0.0",
    "tomlkit": "0.15.0",
    "typing-extensions": "4.15.0",
    "uvicorn": "0.47.0",
    "websockets": "16.0"
  },
  "Optional Dependencies": {
    "loro": "1.10.3",
    "polars": "1.40.1"
  },
  "Experimental Flags": {
    "external_agents": true
  }
}
```

</details>


### Code to reproduce

Add s3 bucket with lots of elements or prefix with lots of elements(I could not share  my bucket)

## Comments

### Light2Dark (2026-05-22)

Thanks for reporting. This is because we did not implement proper pagination flow yet, so we only pull N items. But this is something I'd like to add soon. Involves frontend changes to `load more` and backend changes to store the pagination token.

Just to clarify, I believe you're talking about the remote storage feature. And it only lists N number of items. But if you did expand a folder within the list, you can see more items right? If not, then that's a bug.

### ivan-balashov (2026-05-22)

When expanding a folder, the view is still constrained by the N-element limit, which is why I applied this restriction here as well. In my typical scenario I want to cover with this feature(it will be an ultimate feature, really),  - bucket contains thousands of folders. The primary goal isn't to load all items simultaneously, but rather to locate and select a specific folder or file (e.g., a specific date or order_id) without having to repeatedly click "Load more." It is possible to explore whether something is missing, so listing should be, but if you have many items - you primarly want to work with specific one.

### Light2Dark (2026-05-28)

I have a PR which adds pagination & a better search feature, let me know if this solves it. We are limited by the nature of object storage where it doesn't have the concept of a folder. So, there is still a hard limit of 1000 objects for s3 I believe. If we wanted to bypass that, we would need to use a different API (which does object listing, not folder listing) and change the logic.

### ivan-balashov (2026-06-01)

I've checked - your PR version looks fine; load button works as supposed; it is not covering my scenario with search(maybe I amdoing something wrong, but I could search only across opened with load more objects), but load more works fine and it covers the main issue. Thx
