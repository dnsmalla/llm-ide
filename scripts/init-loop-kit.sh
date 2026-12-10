#!/usr/bin/env bash
# Initialize the loop-kit submodule. The repository may be private; CI provides a read token.
set -euo pipefail
if [ -n "${LOOP_KIT_TOKEN:-}" ]; then
  git -c "http.https://github.com/.extraheader=AUTHORIZATION: basic $(printf 'x-access-token:%s' "$LOOP_KIT_TOKEN" | base64 | tr -d '\n')" submodule update --init loop-kit
elif ! git submodule update --init loop-kit; then
  # A pull request from a fork gets no secrets, so a private loop-kit cannot be read there.
  echo "::error::loop-kit could not be checked out without LOOP_KIT_TOKEN. If dnsmalla/loop-kit is private, set that secret (read access); a pull request from a fork never gets it, so only the base-profile build (no loop-kit) can check a fork." >&2
  exit 1
fi
