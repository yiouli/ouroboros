#!/usr/bin/env bash
# The suite of this repository's extension of the catalog of cases: its Slack driver and its runner
# for a Claude Code session, against a fake Slack Web API and a fake claude. It posts nothing in
# Slack and starts no model session.
set -euo pipefail
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
node --test --test-reporter=spec "$HERE/extension.test.mjs"
