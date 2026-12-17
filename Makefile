# --- extension ---------------------------------------------------------------

.PHONY: lint format test build clean

lint:
	cd extension && npm run lint && npm run format:check

format:
	cd extension && npm run format && npm run lint:fix

test:
	cd extension && npm test

build:
	cd extension && npm run build

clean:
	rm -rf extension/dist extension/extension-v*.zip

# Disk space a dev checkout piles up: Rust debug caches (~19 GB) and the kb/backups
# copies the repo-kb layout never prunes. Dry run; `make clean-cache APPLY=1` deletes
# (only the value 1; stop `tauri dev` first, it uses the debug cache).
.PHONY: clean-cache
clean-cache:
	node scripts/clean-cache.mjs $(if $(filter 1,$(APPLY)),--apply)

# --- desktop (Tauri) ---------------------------------------------------------

.PHONY: test-desktop test-desktop-node typecheck-desktop
# Desktop gates: node tests, capability/DOMPurify checks, generated-token drift
# check, then `cargo test --lib` (src-tauri) plus the full tests of the path-dependency
# crates workspace-core and workspace-helper (`cargo test --lib` in src-tauri never
# runs those) when a REAL cargo exists. A toolchain counts
# only if `cargo --version` prints "cargo ..." (a broken rustup shim prints
# "rustup ..." instead); when PATH only holds the shim, fall back to the rustup
# stable toolchain's own binary so the tests are not skipped silently. The node
# steps FAIL if a node_modules is absent (`ALLOW_SKIP=1` skips instead). Rust is skipped with a notice,
# never failed, on a machine without it.
test-desktop-node:
	@if [ ! -f loop-kit/packages/core/src/index.ts ]; then echo "test-desktop: loop-kit submodule missing; run: git submodule update --init loop-kit"; [ "$(ALLOW_SKIP)" = 1 ] || exit 1; fi
	@if [ -d desktop/node_modules ]; then \
	  cd desktop && npm test && npm run -s check:security && node ../scripts/gen-design-tokens.mjs --check; \
	else echo "test-desktop: desktop/node_modules missing; run: npm ci --prefix desktop"; [ "$(ALLOW_SKIP)" = 1 ] || exit 1; fi
	@if [ -d ui/kit/node_modules ]; then \
	  cd ui/kit && npm test --silent && npm run -s type-check; \
	else echo "test-desktop: ui/kit/node_modules missing; run: npm ci --prefix ui/kit"; [ "$(ALLOW_SKIP)" = 1 ] || exit 1; fi
	@if [ -d web/node_modules ]; then \
	  cd web && npm test --silent && npx tsc --noEmit -p .; \
	else echo "test-desktop: web/node_modules missing; run: npm ci --prefix web"; [ "$(ALLOW_SKIP)" = 1 ] || exit 1; fi

# Type-check the desktop app and the ui/ screens it bundles (tsc --noEmit, no vite). `npm test`
# strips types without checking them, and the only other tsc run is `desktop npm run build` (CI).
# ~18 s warm, so it is part of `make regression` (and so of the pre-push hook).
typecheck-desktop:
	@if [ -d desktop/node_modules ]; then \
	  cd desktop && npx tsc --noEmit -p .; \
	else echo "typecheck-desktop: desktop/node_modules missing; run: npm ci --prefix desktop"; [ "$(ALLOW_SKIP)" = 1 ] || exit 1; fi

# Extension tests that read schema/ fixtures or contracts. A schema/ change runs `regression` but not the
# extension suite (pre-push runs `make test` only for extension/ changes), so these run here every time.
.PHONY: test-schema-consumers
test-schema-consumers:
	cd extension && node --test $$(grep -rl --include='*.test.mjs' 'schema/' tests)

# test-desktop-node is under 2 s and is part of `make regression`; the cargo
# step compiles Tauri (minutes cold), so it stays out of the regression gate
# (desktop-ci.yml runs it).
test-desktop: test-desktop-node
	@CARGO="$$(command -v cargo || true)"; \
	if [ -z "$$CARGO" ] || ! "$$CARGO" --version 2>/dev/null | grep -q '^cargo '; then \
	  CARGO="$$(ls -d "$$HOME"/.rustup/toolchains/stable-*/bin/cargo 2>/dev/null | head -1)"; \
	fi; \
	if [ -n "$$CARGO" ] && "$$CARGO" --version 2>/dev/null | grep -q '^cargo '; then \
	  TOOLCHAIN_BIN="$$(dirname "$$CARGO")"; \
	  export PATH="$$TOOLCHAIN_BIN:$$PATH"; \
	  (cd desktop/src-tauri && "$$CARGO" test --lib) && \
	  (cd desktop/workspace-core && "$$CARGO" test --locked) && \
	  (cd desktop/workspace-helper && "$$CARGO" test --locked); \
	else echo "test-desktop: no working cargo (a shim that prints 'rustup ...' does not count); skipping cargo tests"; fi

# --- swift (iOS SharedProtocol) and gates ---------------------------------------

.PHONY: regression test-shared-protocol test-ios-app

# Pin the Xcode toolchain for the Swift builds below (SharedProtocol, the
# graph-kit labs). git invokes the pre-push hook with an environment that can
# resolve the CommandLineTools swift + SDK, a different Swift than Xcode's;
# forcing DEVELOPER_DIR to the system-selected Xcode (ignoring any inherited
# value) and SDKROOT to its macOS SDK keeps compiler and SDK from one install.
export DEVELOPER_DIR := $(shell env -u DEVELOPER_DIR xcode-select -p)
export SDKROOT := $(shell DEVELOPER_DIR='$(shell env -u DEVELOPER_DIR xcode-select -p)' xcrun --sdk macosx --show-sdk-path)

# Full Xcode has XCTest. The Command Line Tools have only Swift Testing, which is all the SharedProtocol suite uses.
HAS_XCTEST := $(shell test -d "$(DEVELOPER_DIR)/Platforms/MacOSX.platform/Developer/Library/Frameworks/XCTest.framework" && echo 1)

CLT_FRAMEWORKS := $(DEVELOPER_DIR)/Library/Developer/Frameworks
HAS_CLT_TESTING := $(shell test -d "$(CLT_FRAMEWORKS)/Testing.framework" && echo 1)
# Cross-import overlays are off because the Command Line Tools lack the _Testing_Foundation overlay module.
CLT_TEST_FLAGS := --disable-xctest --enable-swift-testing \
	-Xswiftc -F -Xswiftc "$(CLT_FRAMEWORKS)" -Xswiftc -Xfrontend -Xswiftc -disable-cross-import-overlays \
	-Xlinker -F -Xlinker "$(CLT_FRAMEWORKS)" -Xlinker -rpath -Xlinker "$(CLT_FRAMEWORKS)" \
	-Xlinker -rpath -Xlinker "$(DEVELOPER_DIR)/Library/Developer/usr/lib"

# SharedProtocol wire-format tests (used by ios_app). The sync v1 vectors are shared: the Node reference
# runner and the Swift suite both execute `devicePolicy` (stale_manifest + 90-day device lifetime), so a
# change that only one side understands fails here.
test-shared-protocol:
	node scripts/generate-host-api.mjs --check
	node scripts/sync-vectors.mjs
	node --test extension/tests/sync-policy.test.mjs
	cd ios_app/SharedProtocol && swift build
ifeq ($(HAS_XCTEST),1)
	cd ios_app/SharedProtocol && swift test
else ifeq ($(HAS_CLT_TESTING),1)
	cd ios_app/SharedProtocol && swift test $(CLT_TEST_FLAGS)
else
	@echo "⚠ Skipping SharedProtocol swift test — neither XCTest nor Swift Testing found in $$(xcode-select -p)"
endif

# The iPhone app's own tests (composition root and event routing; needs an iOS Simulator runtime). The store and
# wire logic is covered by test-shared-protocol.
test-ios-app:
	bash scripts/test-ios-app.sh

# Pre-push / pre-release regression gate: the graph-kit pin, the contracts,
# the desktop/ui/web node suites, the agent/v2 wire and the graph-kit labs.
# graph-kit-checkout goes FIRST: it is a one-line precondition. The extension
# suite (`make test`) and cargo (`make test-desktop`) stay separate: the
# pre-push hook runs `make test` for extension/ pushes, desktop-ci runs cargo.
regression: graph-kit-checkout graphkit-pin-check loop-kit-checkout loopkit-pin-check loopkit-install loopkit-core-test loopkit-autotasks-test loopkit-generator-test contract-gates test-desktop-node typecheck-desktop lint-ui agent-v2-gates graph-gates eval-check test-schema-consumers

# React hook-bug gate (rules-of-hooks + exhaustive-deps) for ui/screens, ui/kit/src,
# desktop/src and web/src; ratcheted against scripts/ui-lint-baseline.json. Uses
# extension/'s ESLint (npm ci --prefix extension). After fixing hook problems:
# node scripts/ui-lint-ratchet.mjs --update
.PHONY: lint-ui
lint-ui:
	node scripts/ui-lint-ratchet.mjs

# The graph verification gates, run from the graph-kit submodule: graph-layout-lab
# asserts the layout engine against exact N² ground truth and Louvain reference
# values; graph-engine-lab asserts generation invariants; conformance-memory.mjs
# runs BOTH the Swift and TypeScript doc tracks over one corpus and diffs them
# (llm-ide's core runs the TypeScript track, extension/graphkit/). Plain
# executables, so they run where `swift test` cannot.
.PHONY: graph-kit-checkout
graph-kit-checkout:
	@test -f graph-kit/Package.swift || { \
	  echo "graph-gates: graph-kit is not checked out. Fix with:" >&2; \
	  echo "    git submodule update --init graph-kit" >&2; \
	  exit 1; }

# The graph-kit pin is the submodule gitlink. Offline by default (it runs in
# `regression`); ONLINE=1 also checks the pinned sha exists on the graph-kit
# remote, which is what the pre-push hook runs when the gitlink changes.
# Workflow: docs/how-to/graph-kit-workflow.md.
.PHONY: graphkit-pin-check
graphkit-pin-check:
	node scripts/graphkit-pin-check.mjs $(if $(ONLINE),--online,)

# Push graph-kit, move the gitlink to its HEAD and verify. Dry run prints every
# step and changes nothing:
#   make graphkit-bump DRY_RUN=1
#   make graphkit-bump TAG=1.7.0 YES=1 COMMIT=1   (cut a release tag too)
.PHONY: graphkit-bump
graphkit-bump:
	$(if $(filter-out undefined,$(origin TAG)),$(if $(strip $(TAG)),,$(error graphkit-bump: TAG is set but empty; pass TAG=X.Y.Z or leave TAG unset)),)
	TAG="$(TAG)" DRY_RUN="$(DRY_RUN)" COMMIT="$(COMMIT)" YES="$(YES)" COAUTHOR="$(COAUTHOR)" bash scripts/graphkit-bump.sh

# Loop-kit uses the same one-pin workflow as graph-kit: the submodule gitlink
# at loop-kit is the pin.
.PHONY: loop-kit-checkout loopkit-pin-check loopkit-bump
loop-kit-checkout:
	@test -f loop-kit/packages/core/src/index.ts || { echo "loop-kit submodule missing; run: git submodule update --init loop-kit" >&2; exit 1; }

loopkit-pin-check:
	node scripts/loopkit-pin-check.mjs $(if $(ONLINE),--online,)

# One workspace install for the three loop-kit packages. Cached, but redone after a pin
# bump: a newer lockfile reinstalls, a new loop-kit commit rebuilds dist.
loopkit-install:
	@if [ ! -d loop-kit/node_modules ] || [ loop-kit/package-lock.json -nt loop-kit/node_modules/.package-lock.json ]; then npm ci --prefix loop-kit --no-audit --no-fund; fi
	@sha=$$(git -C loop-kit rev-parse HEAD); \
	if [ ! -f loop-kit/packages/core/dist/index.js ] || [ "$$(cat loop-kit/node_modules/.llmide-built 2>/dev/null)" != "$$sha" ]; then \
	  npm run build --prefix loop-kit && echo "$$sha" > loop-kit/node_modules/.llmide-built; fi

# The pure Loop core is self-contained. These are the standalone tests, not the
# desktop suite, so a core regression fails even if the host app is not built.
.PHONY: loopkit-core-test
loopkit-core-test:
	cd loop-kit/packages/core && npm test --silent

loopkit-autotasks-test:
	cd loop-kit/packages/autotasks && node --experimental-strip-types --test test/*.test.*

loopkit-generator-test:
	cd loop-kit/packages/generator && node --experimental-strip-types --test test/*.test.*

loopkit-bump:
	$(if $(filter-out undefined,$(origin TAG)),$(if $(strip $(TAG)),,$(error loopkit-bump: TAG is set but empty; pass TAG=X.Y.Z or leave TAG unset)),)
	TAG="$(TAG)" DRY_RUN="$(DRY_RUN)" COMMIT="$(COMMIT)" YES="$(YES)" COAUTHOR="$(COAUTHOR)" bash scripts/loopkit-bump.sh

.PHONY: graph-gates
graph-gates: graph-kit-checkout
	cd graph-kit && swift run -c release graph-layout-lab
	cd graph-kit && swift run -c release graph-engine-lab
	cd graph-kit && node scripts/conformance-memory.mjs

# agent/v2 wire (schema/agent-v2): fixture validity, schema coverage, the
# emitter roster and the model chain. Node only.
.PHONY: agent-v2-gates
agent-v2-gates:
	node scripts/conformance-agent-v2.mjs

# Host API v1 contract (schema/host-api/v1): envelope, command registry, events
# and their fixtures. Node only and fast, so it belongs in `contract-gates`.
.PHONY: host-api-check
host-api-check:
	node scripts/conformance-host-api.mjs

# Relay v1 shared vectors (schema/relay/v1) and the node:crypto reference.
.PHONY: relay-check
relay-check:
	node scripts/relay-vectors.mjs
	node --test scripts/relay-vectors.test.mjs

# HTTP endpoint contract (schema/http): request and response shapes per route
# group, checked against the roster. Part of `regression`; fast (node only).
# The HTTP inventory gate validates ROUTE COVERAGE from the generator output
# (`--coverage`), never the committed snapshot: INVENTORY.md is generated, CI
# regenerates it, and a stale copy must not fail a push. scripts/http-inventory.test.mjs
# proves both halves of that rule.
.PHONY: contract-gates
contract-gates:
	node scripts/conformance-http.mjs
	# The bus modules load core/config.mjs; a throwaway data dir keeps this static check off the real data and clear of
	# the legacy kb/ tripwire.
	d=$$(mktemp -d) && LLMIDE_DATA_DIR="$$d" node scripts/conformance-bus.mjs; s=$$?; rm -rf "$$d"; exit $$s
	node scripts/conformance-tasks.mjs
	$(MAKE) host-api-check
	$(MAKE) relay-check
	node scripts/gen-api-types.mjs --check
	node scripts/gen-openapi.mjs --check
	node scripts/http-inventory.mjs --coverage
	node --test scripts/http-inventory.test.mjs
	node --test scripts/clean-cache.test.mjs
	node scripts/gen-design-tokens.mjs --check

# Regenerate the HTTP inventory snapshot. Not a gate and never needed for a
# push: `contract-gates` validates coverage from the generator output, and CI
# regenerates the file. Use it when you want a current snapshot in the working
# tree (e.g. while reading the caller table). `inventory-check` is the full
# drift check, for a deliberate freshness audit, not a push gate.
.PHONY: inventory inventory-check
inventory:
	node scripts/http-inventory.mjs

inventory-check:
	node scripts/http-inventory.mjs --check

# Dependency audit: npm advisories (high and critical) in the production dependencies of every package, minus the
# reviewed entries in scripts/dep-audit-allow.json. Needs the network; not a push gate (dep-audit.yml runs it).
.PHONY: dep-audit
dep-audit:
	node --test scripts/dep-audit.test.mjs
	node scripts/dep-audit.mjs

# Golden evals (extension/evals): `make eval MODEL=<id> [SET=small|full]` runs the cases against a real model (costs money); `eval-check` only validates the cases (no model call) and is part of `make regression`.
.PHONY: eval eval-check
eval:
	node scripts/eval.mjs --model "$(MODEL)" --set "$(or $(SET),small)"
eval-check:
	node --test scripts/eval.test.mjs
	node scripts/eval.mjs --dry-run --set full

# Third-party notices: regenerate THIRD-PARTY-NOTICES.md from the lockfiles (names, versions, declared licences).
# `cargo metadata` may need the network. Run it after a dependency change; `notices-check` says when it is stale.
.PHONY: notices notices-check
notices:
	node scripts/third-party-notices.mjs

notices-check:
	node --test scripts/third-party-notices.test.mjs
	node scripts/third-party-notices.mjs --check

# Third-party licence texts: regenerate THIRD-PARTY-LICENSES.md from the packages on disk (run `npm ci` in each
# NPM_DIRS directory first; this runs `cargo fetch --locked`). `licenses-check` says when it is stale.
.PHONY: licenses licenses-check
licenses:
	node scripts/third-party-licenses.mjs

licenses-check:
	node --test scripts/third-party-licenses.test.mjs
	node scripts/third-party-licenses.mjs --check

# Feature matrix: every removable feature switched off, one row at a time,
# server side (feature_disabled 404s, /health features and endpoints, extension
# REQUIRED_ENDPOINTS, live contract in assert mode). Not in `regression`: it boots
# a server per row (~40 s), so the nightly job runs it (.github/workflows/feature-matrix.yml).
#   make feature-matrix                       every row
#   make feature-matrix FM_ARGS="--key doc_gen"
.PHONY: feature-matrix
feature-matrix:
	node scripts/feature-matrix.mjs $(FM_ARGS)

# Design tokens: schema/design/tokens.json -> schema/design/tokens.css (and the ui-kit copies).
# Regenerate after editing tokens.json; `contract-gates` fails while the outputs are stale.
.PHONY: design-tokens
design-tokens:
	node scripts/gen-design-tokens.mjs

# Generated TypeScript types for the HTTP contract (extension/src/lib/api-types.ts).
# Regenerate after changing schema/http; `contract-gates` fails while it is stale.
.PHONY: api-types
api-types:
	node scripts/gen-api-types.mjs

# Generated OpenAPI 3.1 document (docs/reference/api/openapi.yaml) from schema/http,
# merged with docs/reference/api/openapi.overlay.json. Regenerate after changing
# schema/http or the overlay; `contract-gates` fails while it is stale.
.PHONY: openapi
openapi:
	node scripts/gen-openapi.mjs

# Token & speed gate (Phase 1 P17). NOT in `regression`: a real run spends
# tokens (one short turn per scenario on the cheapest model). Run on demand or
# nightly; `token-bench-fake` exercises the same pipeline with no model calls.
# See docs/how-to/run-the-token-bench.md.
.PHONY: token-bench token-bench-fake
token-bench:
	node scripts/token-bench.mjs

token-bench-fake:
	node scripts/token-bench.mjs --fake

# Enable the repo's git hooks (.githooks/). Run once per clone.
.PHONY: hooks
hooks:
	git config core.hooksPath .githooks
	@# The gates can run 10+ minutes while SSH waits: without keepalives the push dies (exit 141) after a green gate.
	@git config --get core.sshCommand >/dev/null || git config core.sshCommand "ssh -o ServerAliveInterval=15 -o ServerAliveCountMax=60 -o TCPKeepAlive=yes"
	@echo "✓ git hooks enabled (.githooks). pre-push runs the gates for what changed (see .githooks/pre-push); bypass with --no-verify. SSH keepalives are set for pushes from this clone."

# --- docs --------------------------------------------------------------------

VENV_DOCS := .venv-docs
PY        := $(VENV_DOCS)/bin/python
MKDOCS    := $(VENV_DOCS)/bin/mkdocs

.PHONY: docs-deps docs-serve docs-build docs-lint docs-refresh-reference docs-check

docs-deps:
	python3 -m venv $(VENV_DOCS)
	$(VENV_DOCS)/bin/pip install --upgrade pip
	$(VENV_DOCS)/bin/pip install -r docs-requirements.txt

docs-serve:
	$(MKDOCS) serve -a 127.0.0.1:8000

docs-build:
	$(MKDOCS) build --strict

docs-lint:
	@command -v markdownlint-cli2 >/dev/null || { echo "Install: npm i -g markdownlint-cli2@0.24.2"; exit 1; }
	@command -v lychee            >/dev/null || { echo "Install: brew install lychee or cargo install lychee"; exit 1; }
	markdownlint-cli2 "docs/**/*.md" "!docs/superpowers/**"
	lychee --no-progress --max-retries 3 --retry-wait-time 2 \
	  --exclude-path docs/superpowers \
	  --exclude '^https://github\.com/ORG/REPO' \
	  'docs/**/*.md' README.md
	$(PY) docs/_scripts/check_frontmatter.py

docs-refresh-reference:
	$(PY) docs/_scripts/extract_env_vars.py
	$(PY) docs/_scripts/extract_schema.py
	$(PY) docs/_scripts/extract_error_codes.py
	$(PY) docs/_scripts/extract_guardrails.py
	$(PY) docs/_scripts/extract_messages.py
	$(PY) docs/_scripts/extract_rate_limit.py
	$(PY) docs/_scripts/extract_agent_skills.py

docs-check:
	$(PY) -m pytest docs/_scripts/ -q
	$(PY) docs/_scripts/check_api_coverage.py
	$(PY) docs/_scripts/check_rate_limit_mapping.py
	$(PY) docs/_scripts/check_spec_citations.py
	$(PY) docs/_scripts/check_spec_values.py
	node scripts/user-needs.mjs --check
