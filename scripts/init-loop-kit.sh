#!/usr/bin/env bash
# Initialize the loop-kit submodule. The repository may be private; CI provides a read token.
set -euo pipefail
if [ -n "${LOOP_KIT_TOKEN:-}" ]; then
  git -c "http.https://github.com/.extraheader=AUTHORIZATION: basic $(printf 'x-access-token:%s' "$LOOP_KIT_TOKEN" | base64 | tr -d '\n')" submodule update --init loop-kit
else
  git submodule update --init loop-kit
fi
