#!/usr/bin/env bash
# Runs the `sh` code blocks of a Markdown page in one shell, in order, and stops at the first error.
set -euo pipefail
awk '/^```sh$/ { inside = 1; next } /^```/ { inside = 0 } inside' "$1" | bash -euxo pipefail
