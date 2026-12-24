#!/bin/sh
# Starts the storage of the example. The first start generates its credentials, for drive to read.
set -eu
file=/credentials/env

random() {
  head -c "$1" /dev/urandom | od -An -v -tx1 | tr -d ' \n'
}

if [ ! -f "$file" ]; then
  printf 'S3_ACCESS_KEY_ID=%s\nS3_SECRET_ACCESS_KEY=%s\n' "$(random 10)" "$(random 32)" >"$file.new"
  mv "$file.new" "$file"
fi
. "$file"
export ROOT_ACCESS_KEY="$S3_ACCESS_KEY_ID" ROOT_SECRET_KEY="$S3_SECRET_ACCESS_KEY"
exec versitygw --quiet --health /health posix /files
