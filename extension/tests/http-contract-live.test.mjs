// Live HTTP contract: replays schema/http fixtures against a real server and
// validates the LIVE response against the endpoint's declared schema for that
// status. The static gate (scripts/conformance-http.mjs) checks the fixtures;
// this test checks that the server still answers the way the schema says, so a
// server change that breaks the contract fails `npm test`.
//
// What runs: extension/server.mjs on a free loopback port, a temp DB, the
// stub Claude CLI (tests/fixtures/stub-claude-cli.mjs, no model call), and no
// network beyond 127.0.0.1. The server is killed in `after`, even on failure.
//
// Users: the server rate-limits per user (LLM and write buckets) and per IP
// (sign-up allows 3 a minute). So each replayed fixture gets its own user,
// seeded into the temp DB before the server starts, with a token minted by the
// server's own signAccessToken. Nothing is registered over HTTP except the
// register fixtures themselves.
//
// Coverage: the share of (method, path, status) pairs that have a fixture and
// were replayed live with a passing response. Asserted at >= COVERAGE_TARGET (57 %). The last
// test prints the skip table with reasons, and the known drifts.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { createServer } from 'node:net';
import { mkdtempSync, rmSync, readdirSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readJson, loadJson, listJson, makeSchemaWalker, validateNode } from '../../scripts/lib/conformance.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '../..');
const SCHEMA_DIR = join(ROOT, 'schema/http');
const FIXTURE_DIR = join(SCHEMA_DIR, 'fixtures');
const SERVER = join(ROOT, 'extension/server.mjs');
const STUB_CLI = join(HERE, 'fixtures/stub-claude-cli.mjs');
// 0.57 since v149 removed 31 client-less routes, 108 fixtures and their skip rules
// (474/818 = 57.9% after); raise it as fixtures land. 0.569 since v182 added the folder-trust 403, which only a
// host-started core answers and so cannot be replayed here (503/883 = 56.97%).
const COVERAGE_TARGET = 0.569;
// Assert mode (feature matrix, scripts/feature-matrix.mjs): CONTRACT_FEATURES is
// the LLMIDE_FEATURES value the server boots with, and CONTRACT_EXPECT_DISABLED=1
// turns the skip of disabled-feature routes into an assertion: a fixture whose
// path belongs to a feature the server reports disabled must answer
// 404 { error: 'feature_disabled', feature } (401 fixtures still answer 401 first).
const EXPECT_DISABLED = process.env.CONTRACT_EXPECT_DISABLED === '1';
const CONTRACT_FEATURES = process.env.CONTRACT_FEATURES;
const BOOT_TIMEOUT_MS = 20_000;
// Generous: the pre-push gate runs this under heavy parallel load, where a 10 s cap timed out real answers.
const REQUEST_TIMEOUT_MS = 30_000;
const PASSWORD = 'example-password';

// ---------------------------------------------------------------- schemas and fixtures

const failLoad = (msg) => { throw new Error(msg); };
const common = loadJson(join(SCHEMA_DIR, '_common.schema.json'), '_common.schema.json', failLoad);
const endpoints = new Map(); // "<METHOD> <path>" -> { spec, walker }
for (const file of readdirSync(SCHEMA_DIR).filter((f) => f.endsWith('.schema.json') && !f.startsWith('_')).sort()) {
  const doc = readJson(join(SCHEMA_DIR, file));
  const walker = makeSchemaWalker(doc, { externals: { _common: common } });
  for (const [key, spec] of Object.entries(doc.endpoints ?? {})) endpoints.set(key, { spec, walker });
}

const fixtures = [];
for (const group of readdirSync(FIXTURE_DIR).sort()) {
  for (const name of listJson(join(FIXTURE_DIR, group))) {
    fixtures.push({ ...readJson(join(FIXTURE_DIR, group, name)), file: `${group}/${name}` });
  }
}
// Register first: the login fixture logs in as the user the register fixture creates.
fixtures.sort((a, b) => (a.endpoint === 'POST /auth/register' ? 0 : 1) - (b.endpoint === 'POST /auth/register' ? 0 : 1));

const pairOf = (ep, status) => `${ep} ${status}`;
// Fixture groups whose routes exist only behind a switch this replay server never sets (the debug-only
// LLMIDE_SELF_HEAL=1 plus the bus host proof, schema/http/self-heal.schema.json) cannot be replayed here at all: the
// server answers 404 feature_disabled before the handler; the project routes need a registered project row and
// two users' grants, which the id-addressed fixtures cannot assume. Their fixtures stay in the skip table below and
// their pairs stay in `declaredPairs`, but they must not push the replay ratio down, because no fixture of such a
// group can replay unchanged. tests/self-heal-runs.test.mjs, tests/self-heal-server.test.mjs and
// tests/project-e2e.test.mjs cover the handlers live.
const NOT_REPLAYABLE_GROUPS = new Set(['self-heal', 'projects']);
const withFixturePairs = new Set(fixtures.filter((fx) => !NOT_REPLAYABLE_GROUPS.has(fx.file.split('/')[0]))
  .map((fx) => pairOf(fx.endpoint, fx.status)));
const declaredPairs = new Set();
for (const [key, { spec }] of endpoints) for (const s of Object.keys(spec.responses ?? {})) declaredPairs.add(pairOf(key, s));

// ---------------------------------------------------------------- skip table

// Only 2xx fixtures are skipped by most rules. Error fixtures (400, 401, 404)
// fail before any external or model call, so they are replayed even on
// endpoints whose success path is skipped.
const SKIP_RULES = [
  {
    // Local owner sign-in: host-session needs the bus host proof (the 401 replays; 404/409 depend on the server mode),
    // pair and pair-code need a live owner-minted code. Covered by tests/auth-host-session.test.mjs.
    why: 'local owner sign-in and extension pairing: need the host proof or a live code; covered by tests/auth-host-session.test.mjs',
    when: (fx) => /^POST \/auth\/(host-session|pair-code|pair)$/.test(fx.endpoint) && fx.status !== 401 && fx.status !== 403,
  },
  {
    // Extension health check (API 156): the 200 rows need an extension already installed for the replay user.
    // Covered with real handlers and fake servers by tests/extensions-health.test.mjs and tests/extensions-catalog-routes.test.mjs.
    why: 'extension health check: needs an installed extension; covered by tests/extensions-health.test.mjs',
    when: (fx) => fx.endpoint === 'POST /auth/me/extensions/check' && fx.status === 200,
  },
  {
    // Task registry runs: the route needs the desktop's bus host proof, which a replayed fixture cannot send.
    // The 403 (no proof) replays live; the catalog and the run result are covered by tests/task-routes.test.mjs
    // and tests/task-runner-*.test.mjs with the real handler.
    why: 'task registry run: needs the desktop host proof; covered by tests/task-routes.test.mjs',
    when: (fx) => fx.endpoint === 'POST /kb/tasks/:id/run' && fx.status !== 401 && fx.status !== 403,
  },
  {
    // LLM updates (API 172-173): decide and evaluate address an update the replay user does not have (it comes from a
    // scan of the live model list) and the busy/not-evaluable/unavailable answers need a running evaluation, an SDK
    // update or a bundled core. Covered with the real handlers by tests/llm-updates.test.mjs, which recorded the
    // fixtures; the 401 and the 404 for an unknown id still replay.
    why: 'LLM updates: needs a scanned update or a running evaluation; covered by tests/llm-updates.test.mjs',
    when: (fx) => /^POST \/kb\/llm-updates\/:id\/(decide|evaluate)$/.test(fx.endpoint) && fx.status !== 401 && fx.status !== 404,
  },
  {
    // Project roles: the replay user has no registered project row, so every id-addressed project route
    // answers 404 before its own status. Covered end to end by tests/project-e2e.test.mjs (a real server
    // that registers a project and grants roles); GET /projects itself still replays.
    why: 'project roles: needs a registered project row; covered by tests/project-e2e.test.mjs',
    when: (fx) => /^(GET|POST|PATCH|DELETE) \/projects\//.test(fx.endpoint),
  },
  {
    // Plan-task assignment (API 130): the replay user owns no registered project and no seeded plan task, so
    // the assignment routes answer 403/404 before their success path. The rule, audit and notification are
    // covered end to end by tests/plan-task-assignments.test.mjs (a temp DB with projects and plans).
    why: 'plan-task assignment: needs a project and a seeded plan task; covered by tests/plan-task-assignments.test.mjs',
    when: (fx) => /^(GET \/kb\/plan-task\/assignments|POST \/kb\/plan-task\/(assign|unassign))$/.test(fx.endpoint),
  },
  {
    // Command bus: the replay sends no x-llmide-client header, so the host resolves the class `extension` (the cap for an
    // unproven caller). What that class can reproduce is replayed: validation, auth, TIER_DENIED, the read routes and the
    // unknown-id 404s. Everything else needs the desktop class (host nonce), a command seeded through POST /bus/commands, or an
    // engine, and is covered with the real handlers by tests/command-bus.test.mjs (the fixtures were recorded from them).
    // Schedules: only 401 and the extension's 403 replay; the rest need the desktop class (tests/bus-schedules.test.mjs).
    why: 'command bus: needs the desktop client class, a seeded command or an engine; covered by tests/command-bus.test.mjs',
    when: (fx) => /^(GET|POST|PUT|DELETE) \/bus\//.test(fx.endpoint) && !(
      fx.status === 401
      || (fx.status === 400 && fx.endpoint !== 'PUT /bus/kinds/:kind' && !fx.endpoint.includes('/bus/schedules'))
      || (fx.status === 403 && fx.response?.error?.code === 'TIER_DENIED' && !/\/(approve|deny)$/.test(fx.endpoint) && fx.endpoint !== 'GET /bus/approvals')
      // B5: the replay server is not started by the Tauri host, so the four desktop-claim routes answer
      // HOST_PROOF_REQUIRED; that row replays live, the success rows are covered by tests/bus-desktop-claim.test.mjs.
      || (fx.status === 403 && fx.response?.error?.code === 'HOST_PROOF_REQUIRED' && /^(GET \/bus\/claimable|POST \/bus\/commands\/:id\/(claim|events|finish))$/.test(fx.endpoint))
      || (fx.status === 200 && /^GET \/bus\/(kinds|commands)$/.test(fx.endpoint))
      || (fx.status === 404 && /^(GET|POST) \/bus\/commands\/:id(\/(events|cancel))?$/.test(fx.endpoint))
    ),
  },
  {
    // Google connectors: the replay user has no connected account and owns no OAuth flow, and a connect needs the real
    // loopback flow with Google answering. The 403 (another user's flow) and the 409s (product not granted, reconnect needed,
    // run in flight, unknown batch) need that state; they were recorded from the real handlers (tests/google-routes.test.mjs).
    why: 'Google connectors: needs a connected account or another user\'s flow; covered by tests/google-routes.test.mjs',
    when: (fx) => /^(GET|POST) \/kb\/google\//.test(fx.endpoint) && (fx.status === 403 || fx.status === 409),
  },
  {
    // iCal feed connector: every success, and every error that needs a stored feed or the feed host, was recorded from the
    // real handlers (tests/ical-routes.test.mjs). The replay user owns no feed, and a replayed add would store a secret.
    why: 'iCal feeds: needs a stored feed or the feed host; covered by tests/ical-routes.test.mjs',
    when: (fx) => /\/kb\/calendar-ical\//.test(fx.endpoint)
      && !(fx.status === 400 && /sources-400|options-400|id-400/.test(fx.file)) && !(fx.status === 404 && /unknown|other-users-source/.test(fx.file))
      && !/get-kb-calendar-ical-sources-200-empty/.test(fx.file),
  },
  {
    // Hosted issue writes check the bus host proof first; the replay server has no LLMIDE_HOST_APPROVAL_KEY, so only
    // the HOST_PROOF_REQUIRED row replays. The rest (create, comment, close, update, and the detail read) are covered with a faked
    // provider by tests/issue-writes.test.mjs.
    why: 'hosted issue writes: needs the bus host proof and a vault token; covered by tests/issue-writes.test.mjs',
    when: (fx) => /^(POST \/kb\/issues\/(create|comment|close|update)|GET \/kb\/issues\/detail)$/.test(fx.endpoint) && fx.response?.error?.code !== 'HOST_PROOF_REQUIRED',
  },
  {
    // Factory Ship checks the bus host proof first; the replay server has no LLMIDE_HOST_APPROVAL_KEY, so only the
    // HOST_PROOF_REQUIRED row replays. The rest need a Factory worktree, a bare origin and a faked provider.
    why: 'Factory Ship: needs the bus host proof, a Factory worktree and a faked provider; covered by tests/factory-ship.test.mjs',
    when: (fx) => fx.endpoint === 'POST /kb/loop/ship' && fx.response?.error?.code !== 'HOST_PROOF_REQUIRED',
  },
  {
    // Same gate as Ship: only the HOST_PROOF_REQUIRED row replays without the bus host proof.
    why: 'Factory lint-commit: needs the bus host proof and a Factory worktree; covered by tests/factory-ship.test.mjs and tests/factory-lint-commit.test.mjs',
    when: (fx) => fx.endpoint === 'POST /kb/loop/lint-commit' && fx.response?.error?.code !== 'HOST_PROOF_REQUIRED',
  },
  {
    // Same gate as Ship: only the HOST_PROOF_REQUIRED row replays without the bus host proof.
    why: 'Loop sync-base: needs the bus host proof and a loop worktree with an origin; covered by tests/factory-ship.test.mjs',
    when: (fx) => fx.endpoint === 'POST /kb/loop/sync-base' && fx.response?.error?.code !== 'HOST_PROOF_REQUIRED',
  },
  {
    // Same gate as Ship: only the HOST_PROOF_REQUIRED row replays without the bus host proof.
    why: 'Loop close-superseded: needs the bus host proof and a provider token; covered by tests/factory-status.test.mjs',
    when: (fx) => fx.endpoint === 'POST /kb/loop/close-superseded' && fx.response?.error?.code !== 'HOST_PROOF_REQUIRED',
  },
  {
    // A channel exists only while an agent step that sent it runs (a real model turn), so a pending ask, an answer and a
    // second run on a channel in use cannot be replayed; the 400 and 404 rows replay live.
    why: 'Loop in-step checks: need a running agent step with a check channel; covered by tests/loop-agent.test.mjs',
    when: (fx) => (fx.endpoint === 'POST /kb/loop/checks/next' && fx.status === 200)
      || (fx.endpoint === 'POST /kb/loop/checks/result' && fx.status === 200)
      || (fx.endpoint === 'POST /kb/loop/agent-run' && fx.response?.error?.code === 'CHECK_CHANNEL_IN_USE'),
  },
  {
    // Host API pairing routes check the bus host proof first; the replay server has no LLMIDE_HOST_APPROVAL_KEY and sends
    // no proof, so only the 403 rows replay live. The rest were transcribed from the handler (tests/host-api-routes.test.mjs,
    // and for the push routes tests/host-api-push-routes.test.mjs).
    why: 'Host API pairing: needs the bus host proof and LLMIDE_HOST_API_DEV; covered by tests/host-api-routes.test.mjs and tests/host-api-e2e.test.mjs',
    when: (fx) => /^(GET|POST|PUT|DELETE) \/host-api\//.test(fx.endpoint) && fx.status !== 403,
  },
  {
    // Encrypted sync routes check the bus host proof first and then log in to MEGA; the replay server has neither.
    // Covered by tests/sync-routes.test.mjs with a fake store.
    why: 'Sync: needs the bus host proof and a MEGA session; covered by tests/sync-routes.test.mjs',
    when: (fx) => /^(GET|POST) \/kb\/sync\//.test(fx.endpoint) && fx.status !== 403,
  },
  {
    // Self-Heal routes exist only with LLMIDE_SELF_HEAL=1 (debug desktop builds) and then need the bus host proof; the
    // replay server has neither and answers 404 feature_disabled. The rows were recorded from the handler
    // (tests/self-heal-routes.test.mjs) and the real server (tests/self-heal-server.test.mjs).
    why: 'Self-Heal: needs LLMIDE_SELF_HEAL=1 and the bus host proof; covered by tests/self-heal-routes.test.mjs and tests/self-heal-server.test.mjs',
    when: (fx) => /\/kb\/self-heal\//.test(fx.endpoint),
  },
  {
    why: 'token check: needs a vault token seeded for the fixture user; covered by tests/kb-repo-token.test.mjs',
    when: (fx) => fx.endpoint === 'POST /kb/repos/check-token' && (fx.status === 200 || fx.status === 403),
  },
  {
    why: 'rate limit (429): needs a bucket exhausted by earlier calls',
    when: (fx) => fx.status === 429,
  },
  {
    why: 'upstream failure (5xx): needs a failing dependency injected',
    when: (fx) => fx.status >= 500,
  },
  {
    why: 'streaming or live engine: agent v2 SSE, agent SDK, Loop run, live stream, System view stream',
    when: (fx) => fx.status < 300 && /^(POST \/agent\/v2|GET \/agent\/v2\/turns\/stream|POST \/agent-sdk|POST \/kb\/loop\/agent-run|GET \/kb\/live\/:id\/stream|GET \/kb\/os\/stream|POST \/kb\/agent\/(ask|dispatch|stop|feedback))/.test(fx.endpoint),
  },
  {
    why: 'external service: OAuth provider, email/Slack/Box/MCP/git host, plugin marketplace',
    when: (fx) => fx.status < 300 && /\/(google|slack|box|email|mcp-connector|connect-git|connect-github-issues|connect-qa|install-skills|notify)\b|\/marketplace|\/updates|\/(import|refresh|update)$|\/auth\/me\/(connectors|llm-sources|mcp-plugins)\/(add|update|resync)|\/auth\/me\/plugins\/(install|reload)|\/auth\/me\/codex-plugins|\/auth\/me\/claude-plugins|\/kb\/ingest$/.test(fx.endpoint),
  },
  {
    why: 'needs an archive receipt recorded through /kb/archive-receipts (or a commit) for the fixture user, so the purge can answer 200',
    when: (fx) => fx.status < 300 && fx.endpoint === 'POST /agent/v2/sessions/purge',
  },
  {
    why: 'needs a finalized capture seeded through the live append and finalize routes, so the archivist read can answer 200; covered by tests/live-capture-archivist.test.mjs',
    when: (fx) => fx.status === 200 && fx.endpoint === 'GET /kb/live/:id/capture',
  },
  {
    why: 'needs a finalized capture seeded through the live append and finalize routes, so the ack can answer 409',
    when: (fx) => fx.status === 409 && /^POST \/kb\/live\/:id\/ack$/.test(fx.endpoint),
  },
  {
    why: 'the live replay percent-encodes the path parameter, so a malformed escape cannot reach the server; the 400 is covered by tests/index-routes.http.test.mjs',
    when: (fx) => fx.status === 400 && fx.endpoint === 'DELETE /kb/index/notes/:key',
  },
  {
    why: 'needs an archiving chat row owned by the fixture user (begun through /archive/begin), so the fence check can answer 409',
    when: (fx) => fx.status === 409 && /^POST \/kb\/chat\/sessions\/:id\/archive\/(begin|commit)$/.test(fx.endpoint),
  },
  {
    why: 'needs an existing chat with a non-interrupted row seeded through /kb/chat/sessions, so the retry-repair route can answer 409; covered by tests/chat-message-drop.test.mjs',
    when: (fx) => fx.status === 409 && fx.endpoint === 'DELETE /kb/chat/sessions/:id/messages/:seq',
  },
  {
    why: 'provider catalog: needs a connection seeded through POST /kb/providers/catalog/connect (and, for models and test, a reachable provider; for the turn, the tools switch on); the replay user starts with none. Covered with a stand-in for fetch by tests/provider-catalog-route.test.mjs',
    when: (fx) => (/^POST \/kb\/providers\/catalog\/(models|test)$/.test(fx.endpoint) && fx.status < 300)
      || (fx.endpoint === 'POST /kb/providers/catalog/models' && fx.status === 403)
      || (fx.endpoint === 'POST /kb/providers/catalog/connect' && fx.status === 409),
  },
  {
    why: 'session router (K1 P6b): the replay server runs with LLMIDE_ROUTER off, where PUT answers 409 ROUTER_DISABLED and a stream is never capped, and a turn lock needs a turn in flight. The rows are covered with the router on by tests/agent-v2-router-turn.test.mjs',
    when: (fx) => fx.endpoint === 'PUT /agent/v2/session/route'
      || (fx.endpoint === 'POST /agent/v2/stream' && (fx.status === 503 || fx.status === 402 || (fx.status === 409 && fx.response?.error?.code === 'TURN_IN_PROGRESS'))),
  },
  {
    why: 'host approval (API 101): the replay server is not started by the Tauri host (no LLMIDE_HOST_APPROVAL_KEY), where Bypass is the legacy path and never answers 403. Covered with the key set by tests/host-approval-bypass.test.mjs',
    when: (fx) => fx.endpoint === 'POST /agent/v2/stream' && fx.status === 403,
  },
  {
    why: 'host approval (API 182): the replay server is not started by the Tauri host (no LLMIDE_HOST_APPROVAL_KEY), where folder trust needs no token and never answers 403. Covered with the key set by tests/workspace-trust-routes.test.mjs',
    when: (fx) => fx.endpoint === 'PUT /auth/me/workspace-trust' && fx.status === 403,
  },
  {
    why: 'needs state from a dry run of the same server (a previewId signed in this process) or a run in flight',
    when: (fx) => /^POST \/kb\/agent-history\/(clear|compact)$/.test(fx.endpoint) && (fx.status < 300 || fx.status === 409),
  },
  {
    why: 'needs a row seeded through another route (a :id or body id that must exist)',
    when: (fx) => fx.status < 300 && (/:id|:name/.test(fx.endpoint) || /^(POST \/kb\/code-sync|POST \/kb\/plan\/save|POST \/kb\/review\/|POST \/kb\/summarize|POST \/kb\/generate-code|POST \/kb\/generate-plan|POST \/kb\/analyze-risks|POST \/kb\/conflict-questions|POST \/kb\/dispatch|POST \/kb\/providers\/verify)/.test(fx.endpoint)),
  },
  {
    // docs-kit K1: every project-scoped success, every folder-level 400 (the
    // folder is checked after the project resolves) and every 409 (an ingest
    // layout in the folder, or the 200-project cap) needs a project folder
    // registered through POST /kb/projects/register, which needs a real folder on
    // the host. The 404 (unregistered project) and missing-project 400 replays stand.
    why: 'needs a project folder registered through POST /kb/projects/register (a real folder on the host)',
    when: (fx) => (/^(GET|PUT|DELETE|POST) \/kb\/docs\//.test(fx.endpoint)
      && (fx.status < 300 || fx.status === 409 || (fx.status === 400 && fx.request?.params !== undefined)))
      || (fx.endpoint === 'POST /kb/projects/register' && (fx.status === 200 || fx.status === 409)),
  },
  {
    // Loop self-improvement: every success and every 409 needs a registered project (a real folder on the host,
    // POST /kb/projects/register) and, for proposals/decide, rows and a review cursor left by earlier calls of
    // the same user; the replay gives each fixture its own fresh account. The 400 (checked before the project
    // lookup) and 404 PROJECT_UNKNOWN replays stand. tests/loop-improve-routes.test.mjs runs the same exchanges.
    why: 'needs a registered project folder and earlier improvement rows (covered by tests/loop-improve-routes.test.mjs)',
    when: (fx) => /^POST \/kb\/loop\/improve\//.test(fx.endpoint) && (fx.status === 200 || fx.status === 409),
  },
  {
    // Self-improvement inbox decide: a 200 needs an allow-listed repo whose inbox holds the named item, which a fresh
    // replay account cannot have. The GET, the 400 and the 404 replay live; tests/self-improvement-inbox.test.mjs
    // runs the adopt and dismiss exchanges through the real handler.
    why: 'needs an allow-listed repo with an item in its inbox (covered by tests/self-improvement-inbox.test.mjs)',
    when: (fx) => (fx.endpoint === 'POST /kb/agent/self-improvement/inbox' || fx.endpoint === 'POST /kb/agent/self-improvement/claim') && fx.status === 200,
  },
  {
    // Hand-edited memory (API 166): a 200 means the fact is on disk, and the fixture's `/example/workspace` cannot be
    // written (an add there is an honest 500, no longer a 200 that saved nothing); a replace also needs the fact it
    // replaces. The 400 and 404 replay live; tests/project-memory.test.mjs runs the add, the replace and a failed write.
    why: 'a saved fact needs a writable project folder on the server host (covered by tests/project-memory.test.mjs)',
    when: (fx) => fx.endpoint === 'POST /kb/agent/project-memory' && fx.status === 200,
  },
  {
    // The core reads <root>/system/graph/graph-code.json itself, so a 200 needs an allow-listed project folder holding a
    // generated graph (or a broken one), which a fresh replay account does not have. The 400, 401 and 403 replay live.
    why: 'needs an allow-listed project folder (covered by tests/project-code-graph.test.mjs)',
    when: (fx) => fx.endpoint === 'POST /kb/ingest-code-graph' && (fx.status === 200 || String(fx.response?.error?.code ?? '').startsWith('GRAPH_')),
  },
  {
    why: 'handler parses structured JSON from the model; the canned stub replies in plain text',
    when: (fx) => fx.status === 200 && (fx.endpoint === 'POST /extract-entities' || fx.endpoint === 'POST /generate-docx'),
  },
  {
    why: 'feature-gated 404: needs LLMIDE_FEATURES with the owning feature turned off',
    when: (fx) => fx.status === 404 && /feature_disabled/.test(JSON.stringify(fx.response)),
  },
  {
    why: 'team authority (ADR 0021): the replay seeds every fixture account as an admin, so a member refusal cannot be replayed, and a PATCH body validation needs a member id this DB does not have. Covered by tests/team-routes.test.mjs',
    when: (fx) => fx.file.startsWith('team/') && (fx.status === 403
      || (fx.endpoint.startsWith('PATCH /admin/members/') && fx.status !== 401 && fx.status !== 404)),
  },
  {
    why: 'registration closed by config (this server runs with registration open)',
    when: (fx) => fx.endpoint === 'POST /auth/register' && fx.status === 403,
  },
  {
    why: 'needs a pending review row seeded through the review flow',
    when: (fx) => /^POST \/kb\/review\/approve$/.test(fx.endpoint) && [200, 409, 422].includes(fx.status),
  },
  {
    why: 'needs an installed plugin with a managed source (seeded)',
    when: (fx) => fx.status === 400 && /\/resync$/.test(fx.endpoint),
  },
  {
    why: 'needs consent granted by an earlier call (MCP plugin toggle)',
    when: (fx) => fx.status < 300 && fx.endpoint === 'POST /auth/me/mcp-plugins/toggle',
  },
  {
    why: 'extensions catalog (P4/P5): installs and updates need a GitHub archive (fixture fetch in tests/extensions-*.test.mjs) and every item route needs an item installed by an earlier call; the rows are covered by tests/extensions-catalog-routes.test.mjs',
    when: (fx) => /^POST \/auth\/me\/extensions\/(install|update|update\/preview|rollback|repair|toggle|uninstall)$/.test(fx.endpoint) && fx.status !== 401,
  },
  {
    why: 'fixture folder must exist on the server host (workspace trust stores the real path); covered by tests/workspace-trust-routes.test.mjs',
    when: (fx) => fx.status < 300 && fx.endpoint === 'PUT /auth/me/workspace-trust',
  },
  {
    why: 'fixture path must exist on the server host (project install-skills)',
    when: (fx) => fx.status === 400 && fx.endpoint === 'POST /kb/project/install-skills',
  },
  {
    why: 'needs a live refresh token from an earlier login (refresh rotates it)',
    when: (fx) => fx.status < 300 && fx.endpoint === 'POST /auth/refresh',
  },
  {
    why: 'needs the reset token mailed to the user (time- and mail-bound)',
    when: (fx) => fx.status < 300 && /^POST \/auth\/reset-(confirm|request)$/.test(fx.endpoint),
  },
];

function skipReason(fx) {
  for (const rule of SKIP_RULES) if (rule.when(fx)) return rule.why;
  return null;
}

// Replayed fixtures that the live server does not yet answer as their schema
// says. Each is a finding, reported here and asserted to still reproduce, so a
// fix (or a changed schema) makes the test fail until this entry is removed.
// Server code is not changed by this test.
const KNOWN_DRIFT = new Map([]);

// ---------------------------------------------------------------- server

let child;
let baseUrl;
let tmpDir;
let serverLog = '';
let healthFeatures = null;   // /health `features` of the booted server (null = all)
let featureGate = null;      // routes/feature-routes.mjs, assert mode only
const tokenFor = new Map(); // fixture -> access token (unique user per fixture)

function freePort() {
  return new Promise((resolvePort, reject) => {
    const srv = createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolvePort(port));
    });
  });
}

// Env for the server child: inherited vars minus the LLMIDE_ and ANTHROPIC_ prefixes, plus this test's own.
function childEnv(port, secrets) {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (/^(LLMIDE_|ANTHROPIC_)/.test(k) || k === 'NODE_TEST_CONTEXT' || k === 'NODE_ENV') continue;
    env[k] = v;
  }
  return {
    ...env,
    LLMIDE_HOST: '127.0.0.1',
    LLMIDE_PORT: String(port),
    LLMIDE_DB_PATH: join(tmpDir, 'kb.db'),
    // Connector/plugin/MCP selection state otherwise writes the developer's real
    // ~/Library/.../plugins directory (and a restricted session cannot write it, turning
    // /auth/me/connectors into a 500). Keep every piece of state in the temp dir.
    LLMIDE_PLUGIN_DIR: join(tmpDir, 'plugins'),
    LLMIDE_ENGINE_PREWARM: '0',
    LLMIDE_BACKUP_INTERVAL_HOURS: '0',
    LLMIDE_JWT_SECRET: secrets.jwt,
    LLMIDE_VAULT_KEY: secrets.vault,
    LLMIDE_BCRYPT_COST: '10',
    LLMIDE_ANTHROPIC_CLI: STUB_CLI,
    ...(CONTRACT_FEATURES !== undefined ? { LLMIDE_FEATURES: CONTRACT_FEATURES } : {}),
  };
}

/**
 * Seed one active user per replayed non-401 fixture into the temp DB, through
 * the server's own schema and token signer. Must run before the server starts
 * (the DB is single-writer). Returns nothing; fills `tokenFor`.
 */
async function seedUsers(toReplay, secrets) {
  // Config reads these at import time; set them before importing the server modules.
  process.env.LLMIDE_DB_PATH = join(tmpDir, 'kb.db');
  process.env.LLMIDE_JWT_SECRET = secrets.jwt;
  process.env.LLMIDE_VAULT_KEY = secrets.vault;
  process.env.LLMIDE_BCRYPT_COST = '10';
  const { default: bcrypt } = await import('bcryptjs');
  const { getDb, closeDb } = await import('../kb/db.mjs');
  const { signAccessToken } = await import('../server/jwt.mjs');
  const db = getDb();
  try {
    const hash = bcrypt.hashSync(PASSWORD, 10);
    const insert = db.prepare('INSERT INTO users (id, email, display_name, password_hash, role) VALUES (?, ?, ?, ?, ?)');
    // ADR 0021: the admin-gated routes read the `members` row, so the replay account is this install's
    // operator (admin, execute, no cap) — the fixtures that exercise those routes still replay live.
    // The FIRST account is the owner: team.yaml is generated from these rows on the server's first boot
    // and a file that leaves zero owners with accounts present now refuses the boot (R-012#2). Owner is
    // at least admin, so every admin-gated fixture still replays.
    const insertMember = db.prepare('INSERT INTO members (user_id, team_role, max_mode, usd_cap_month) VALUES (?, ?, \'execute\', 0)');
    const seed = (email, teamRole = 'admin') => {
      const id = randomBytes(8).toString('hex');
      insert.run(id, email, 'Contract', hash, 'user');
      insertMember.run(id, teamRole);
      return signAccessToken({ userId: id, role: 'user' });
    };
    db.transaction(() => {
      toReplay.forEach((fx, i) => {
        if (fx.status !== 401) tokenFor.set(fx, seed(`contract-${i}@example.com`, i === 0 ? 'owner' : 'admin'));
      });
    })();
  } finally {
    closeDb();
  }
}

async function request(method, path, { token, body, query } = {}) {
  const url = new URL(path, baseUrl);
  if (query) for (const [k, v] of Object.entries(query)) url.searchParams.set(k, String(v));
  const headers = {};
  if (body !== undefined) headers['content-type'] = 'application/json';
  if (token) headers.authorization = `Bearer ${token}`;
  const res = await fetch(url, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
    redirect: 'manual',
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  const text = await res.text();
  let parsed;
  if (text !== '') {
    try { parsed = JSON.parse(text); } catch { parsed = text; }
  }
  return { status: res.status, text, body: parsed };
}

before(async () => {
  chmodSync(STUB_CLI, 0o755);
  tmpDir = mkdtempSync(join(tmpdir(), 'llmide-http-contract-'));
  const secrets = { jwt: randomBytes(48).toString('base64url'), vault: randomBytes(48).toString('base64url') };
  // Assert mode replays the feature-gated fixtures too, so it seeds every fixture's user.
  await seedUsers(EXPECT_DISABLED ? fixtures : fixtures.filter((fx) => !skipReason(fx)), secrets);
  // Imported after seedUsers, which sets LLMIDE_DB_PATH before config is first loaded.
  if (EXPECT_DISABLED) featureGate = await import('../routes/feature-routes.mjs');

  const port = await freePort();
  baseUrl = `http://127.0.0.1:${port}`;
  child = spawn(process.execPath, [SERVER], {
    cwd: join(ROOT, 'extension'),
    env: childEnv(port, secrets),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.on('data', (d) => { serverLog += d; });
  child.stderr.on('data', (d) => { serverLog += d; });

  const deadline = Date.now() + BOOT_TIMEOUT_MS;
  for (;;) {
    if (child.exitCode !== null) throw new Error(`server exited during boot:\n${serverLog}`);
    try {
      const h = await request('GET', '/health');
      if (h.status === 200) { healthFeatures = h.body?.features ?? null; break; }
    } catch { /* not listening yet */ }
    if (Date.now() > deadline) throw new Error(`server did not answer /health within ${BOOT_TIMEOUT_MS} ms:\n${serverLog}`);
    await new Promise((r) => setTimeout(r, 100));
  }
});

after(async () => {
  if (child && child.exitCode === null) {
    const exited = new Promise((r) => child.once('exit', r));
    child.kill('SIGTERM');
    const killTimer = setTimeout(() => child.kill('SIGKILL'), 5_000);
    await exited;
    clearTimeout(killTimer);
  }
  if (tmpDir) rmSync(tmpDir, { recursive: true, force: true });
});

// ---------------------------------------------------------------- validation of a live response

/** Problems in one live response against the declared response for its status. */
function responseProblems(ep, fx, res) {
  const rs = ep.spec.responses[String(res.status)];
  const name = `${fx.endpoint} ${res.status} (${fx.file})`;
  if (!rs) return [`${name}: status ${res.status} is not declared`];
  if (rs['x-unspecified'] !== undefined || rs['x-content'] === 'binary' || rs['x-content'] === 'sse') return [];
  if (rs['x-content'] === 'none') return res.text === '' ? [] : [`${name}: expected no body, got ${res.text.slice(0, 80)}`];
  // A text body is checked on the raw bytes: an NDJSON stream of one line parses as JSON.
  if (rs['x-content'] === 'text') return typeof res.text === 'string' && rs.type === 'string' ? [] : [`${name}: expected a text body`];
  const label = `the ${res.status} response schema of "${fx.endpoint}"`;
  if (Array.isArray(rs.oneOf)) {
    const results = rs.oneOf.map((v) => validateNode(ep.walker, v, res.body, { name, label }));
    if (results.some((r) => r.problems.length === 0)) return [];
    return results.flatMap((r) => r.problems);
  }
  return validateNode(ep.walker, rs, res.body, { name, label }).problems;
}

/** Path with :params replaced by the fixture's own params. */
function pathFor(fx, pathTpl) {
  return pathTpl.replace(/:([A-Za-z0-9_]+)/g, (_, n) => {
    const v = fx.request?.params?.[n];
    if (v === undefined) throw new Error(`${fx.file}: no request.params.${n} for ${fx.endpoint}`);
    return encodeURIComponent(String(v));
  });
}

// ---------------------------------------------------------------- per-fixture tests

const replayed = new Set();     // pairs replayed with a passing live response
const skipped = [];             // { file, endpoint, status, reason }
const drifting = [];            // { file, reason, message } known drifts that still reproduce

for (const fx of fixtures) {
  const reason = skipReason(fx);
  // Normal mode skips here. Assert mode decides per fixture inside the test, once the
  // server's /health features are known, so a disabled route is asserted, not skipped.
  if (reason && !EXPECT_DISABLED) {
    skipped.push({ file: fx.file, endpoint: fx.endpoint, status: fx.status, reason });
    continue;
  }
  const [method, pathTpl] = fx.endpoint.split(' ');
  const ep = endpoints.get(fx.endpoint);
  test(`${fx.endpoint} -> ${fx.status} (${fx.file})`, async (t) => {
    assert.ok(ep, `${fx.endpoint} is not declared`);
    const path = pathFor(fx, pathTpl);
    const token = fx.status === 401 ? undefined : tokenFor.get(fx);
    const owner = EXPECT_DISABLED && fx.status !== 401 && featureGate
      ? featureGate.featureDisabledFor(path, healthFeatures ? new Set(healthFeatures) : null)
      : null;
    if (owner) {
      const off = await request(method, path, { token, body: fx.request?.body, query: fx.request?.query });
      assert.equal(off.status, 404, `${fx.file}: disabled feature ${owner} must answer 404, got ${off.status}: ${off.text.slice(0, 200)}`);
      assert.deepEqual(off.body, { error: 'feature_disabled', feature: owner }, `${fx.file}: wrong feature_disabled body`);
      replayed.add(pairOf(fx.endpoint, fx.status));
      return;
    }
    if (reason) {
      skipped.push({ file: fx.file, endpoint: fx.endpoint, status: fx.status, reason });
      t.skip(reason);
      return;
    }
    const res = await request(method, path, { token, body: fx.request?.body, query: fx.request?.query });
    const problems = [];
    if (res.status !== fx.status) problems.push(`answered ${res.status}, fixture says ${fx.status}: ${res.text.slice(0, 200)}`);
    else problems.push(...responseProblems(ep, fx, res));
    if (KNOWN_DRIFT.has(fx.file)) {
      const expected = KNOWN_DRIFT.get(fx.file);
      assert.ok(problems.length > 0, `${fx.file} is listed as known drift (${expected}) but now matches its schema; remove it from KNOWN_DRIFT`);
      drifting.push({ file: fx.file, reason: expected, message: problems[0] });
      return;
    }
    assert.deepEqual(problems, [], problems.join('\n'));
    replayed.add(pairOf(fx.endpoint, fx.status));
  });
}

test('coverage: replayed (method, path, status) pairs with a fixture', () => {
  const pct = replayed.size / withFixturePairs.size;
  const byReason = new Map();
  for (const s of skipped) byReason.set(s.reason, (byReason.get(s.reason) ?? 0) + 1);
  const lines = [
    `live contract: ${replayed.size}/${withFixturePairs.size} pairs with a fixture replayed (${(100 * pct).toFixed(1)}%); `
      + `${declaredPairs.size} pairs declared; ${fixtures.length} fixtures, ${fixtures.length - skipped.length} replayed, ${skipped.length} skipped`,
    'skipped fixtures by reason:',
    ...[...byReason].sort((a, b) => b[1] - a[1]).map(([why, n]) => `  ${String(n).padStart(4)}  ${why}`),
    `known drift still reproducing: ${drifting.length}`,
    ...drifting.map((d) => `  ${d.file}: ${d.reason}`),
  ];
  console.log(lines.join('\n'));
  assert.ok(
    pct >= COVERAGE_TARGET,
    `replayed ${replayed.size}/${withFixturePairs.size} (${(100 * pct).toFixed(1)}%), target ${100 * COVERAGE_TARGET}%`,
  );
});
