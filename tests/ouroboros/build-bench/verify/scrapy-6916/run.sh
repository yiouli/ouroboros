export PATH=/work/venv-scrapy/bin:$PATH
python "$VERIFY/files/checks.py"

# Types and style, with the versions the project pins. Style is checked on the files the change touches.
RUFF=ruff@$(grep -A1 astral-sh/ruff-pre-commit .pre-commit-config.yaml | grep -oE '[0-9]+(\.[0-9]+)+')
CHANGED=$(git diff --name-only --diff-filter=AMR "$BASE" HEAD -- '*.py')
if [ "$CHANGE" = real ]; then CHANGED=$(git diff --name-only --diff-filter=AMR "$BASE" HEAD -- scrapy/core/engine.py scrapy/crawler.py scrapy/shell.py scrapy/commands/shell.py); fi
if /work/venv-scrapy-types/bin/mypy scrapy tests > /tmp/mypy.log 2>&1 &&
   { [ -z "$CHANGED" ] || { uvx -q "$RUFF" check $CHANGED && uvx -q "$RUFF" format --check $CHANGED; } > /tmp/ruff.log 2>&1; }
then echo "CHECK types-and-style pass"
else tail -n 30 /tmp/mypy.log /tmp/ruff.log; echo "CHECK types-and-style fail $(grep -hE 'error:|^Would reformat|^[A-Z]+[0-9]+ ' /tmp/mypy.log /tmp/ruff.log | head -4 | tr '\n' ' ')"; fi

# The project's own tests as they were at the base, less those that pin what the issue changes (see method.md).
if [ "$CHANGE" != real ]; then git rm -rq --cached tests; rm -rf tests; git checkout -q "$BASE" -- tests conftest.py; fi
E=tests/test_engine.py C=tests/test_crawler.py
if timeout 600 python -m pytest -q -n 4 --timeout 60 -p no:cacheprovider -W default::scrapy.exceptions.ScrapyDeprecationWarning \
  $E tests/test_engine_close_spider.py tests/test_engine_loop.py tests/test_engine_stop_download_*.py $C tests/test_crawler_runners.py \
  tests/test_crawler_subprocess.py tests/test_closespider.py tests/test_command_shell.py tests/test_extension_*.py tests/test_signal*.py \
  tests/test_spider_start.py tests/test_core_downloader.py tests/test_pipelines.py tests/test_scheduler_base.py tests/test_crawl.py \
  tests/test_utils_reactorless.py tests/test_request_left.py tests/test_downloaderslotssettings.py \
  --deselect $E::TestEngine::test_start_already_running_exception --deselect $E::TestEngine::test_start_already_running_exception_asyncio \
  --deselect $E::TestEngine::test_stop_async_not_running_raises --deselect $E::TestMisuse::test_stop_not_running \
  --deselect $E::TestEngine::test_stop_async_reentrant_fast_waits_for_closewait \
  --deselect $E::TestEngine::test_stop_async_reentrant_graceful_without_spider_or_closewait \
  --deselect $C::test_crawler_graceful_stop_non_running_engine_is_noop --deselect $C::test_crawler_force_stop_falls_back_to_fast \
  --deselect $C::TestCrawlerProcessBaseSignalHandlers --deselect tests/test_core_downloader.py::TestDownloaderStop \
  --deselect $C::test_crawler_stop_async_ignores_engine_not_running_runtime_error \
  --deselect $C::test_crawler_stop_async_reraises_other_runtime_errors \
  --deselect tests/test_engine_close_spider.py::test_no_slot \
  --deselect tests/test_command_shell.py::TestShell::test_open_spider_explicit_spider \
  --deselect tests/test_extension_memusage.py::test_memusage_limit_stops_crawler_without_spider > /tmp/own.log 2>&1
then tail -1 /tmp/own.log; echo "CHECK existing-tests pass"
else tail -n 150 /tmp/own.log; echo "CHECK existing-tests fail $(grep -E '^(FAILED|ERROR)' /tmp/own.log | head -8 | cut -c1-200 | tr '\n' ' ')"; fi
git reset -q --hard
