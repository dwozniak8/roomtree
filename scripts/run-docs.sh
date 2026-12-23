#!/usr/bin/env bash
# Runs the `sh` code blocks of a Markdown page in one shell, in order, and stops at the first error.
set -euo pipefail
script=$(awk '/^```sh$/ { inside = 1; next } /^```/ { inside = 0 } inside' "$1")
if [ -z "$script" ]; then
  echo "No sh code blocks found in $1" >&2
  exit 1
fi
# The input is closed so that a command which reads standard input cannot swallow the next lines.
bash -euxo pipefail -c "$script" </dev/null
