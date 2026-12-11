// The desktop writes the project's code graph to <project>/system/graph/graph-code.json; nothing loaded it into
// the code index after the Mac app (and its upload route) went away, so find-code, code-relations, the planner and
// code-sync always saw an empty graph. These tests cover the core reading that file itself: the refresh, the
// POST /kb/ingest-code-graph route the Graph screen calls, and find-code loading it lazily.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

process.env.LLMIDE_JWT_SECRET = 'a'.repeat(48);
process.env.LLMIDE_VAULT_KEY = 'b'.repeat(48);
process.env.NODE_ENV = 'test';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const tmpDb = path.join(__dirname, '_project-code-graph-test.db');
process.env.LLMIDE_DB_PATH = tmpDb;
for (const f of [tmpDb, `${tmpDb}-wal`, `${tmpDb}-shm`]) fs.rmSync(f, { force: true });

const db = await import('../kb/db.mjs');
const users = await import('../server/users.mjs');
const { addUserRepo } = await import('../kb/user.mjs');
const { refreshProjectCodeGraph, MAX_NODES_PER_REQUEST } = await import('../graphkit/structure-graph.mjs');
const { handleCodeGraphRoutes } = await import('../routes/code-graph.mjs');
const { handleFindCode, staleGraphs } = await import('../llm_agent/tools/handlers/find-code.mjs');
const { execFileSync } = await import('node:child_process');
const { getCodeGraphMeta } = await import('../kb/code-graph.mjs');

const TMP = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'llmide-pcg-')));
test.after(() => { fs.rmSync(TMP, { recursive: true, force: true }); db.closeDb?.(); for (const f of [tmpDb, `${tmpDb}-wal`, `${tmpDb}-shm`]) fs.rmSync(f, { force: true }); });

function newUser() {
  return users.registerUser(db.getDb(), {
    email: `pcg-${Date.now()}-${Math.random().toString(36).slice(2, 7)}@example.test`, password: 'CorrectHorseBattery', displayName: 'p',
  }).id;
}

/** A project with one code/<child> repo holding `files`, and (unless `graph` is null) its graph file. */
function project(name, { files = ['src/app.js'], graph } = {}) {
  const root = path.join(TMP, name);
  const repo = path.join(root, 'code', 'app');
  for (const f of files) { fs.mkdirSync(path.dirname(path.join(repo, f)), { recursive: true }); fs.writeFileSync(path.join(repo, f), '//'); }
  fs.mkdirSync(path.join(root, 'system', 'graph'), { recursive: true });
  fs.writeFileSync(path.join(root, 'system', 'project.json'), '{}');
  if (graph !== null) writeGraph(root, graph ?? graphOf(files));
  return { root, repo };
}
function graphOf(files, extra = []) {
  const nodes = files.flatMap((f) => [
    { id: `file:${f}`, kind: 'file', title: path.basename(f), metadata: { path: f, source_file: f } },
    { id: `symbol:${f}#startServer`, kind: 'function', title: 'startServer', metadata: { path: f, source_file: f } },
  ]).concat(extra);
  const edges = files.map((f) => ({ fromId: `file:${f}`, toId: `symbol:${f}#startServer`, kind: 'contains', confidence: 'EXTRACTED' }));
  return { schemaVersion: 1, nodes, edges, layers: [], tour: [] };
}
function writeGraph(root, graph, mtimeSec) {
  const f = path.join(root, 'system', 'graph', 'graph-code.json');
  fs.writeFileSync(f, JSON.stringify(graph));
  if (mtimeSec) fs.utimesSync(f, mtimeSec, mtimeSec);
}
const nodeCount = (u, repo) => db.getDb().prepare('SELECT COUNT(*) n FROM code_graph_nodes WHERE user_id=? AND repo_id=?').get(u, repo).n;

test('a project not on the allow-list is refused and nothing is stored', async () => {
  const u = newUser();
  const { root, repo } = project('refused');
  assert.equal((await refreshProjectCodeGraph(u, root)).status, 'not_allowed');
  assert.equal(nodeCount(u, repo), 0);
});

test('the graph is stored under the code/<child> it was scanned from, with its file time', async () => {
  const u = newUser();
  const { root, repo } = project('stored');
  addUserRepo(u, root); addUserRepo(u, repo);
  const r = await refreshProjectCodeGraph(u, root);
  assert.equal(r.status, 'ingested');
  assert.equal(r.repo, repo);
  assert.equal(r.nodes, 2);
  assert.equal(r.edges, 1);
  assert.equal(nodeCount(u, repo), 2);
  assert.equal(getCodeGraphMeta(u, [repo])[0].generated_at, fs.statSync(path.join(root, 'system/graph/graph-code.json')).mtime.toISOString());
});

test('an unchanged file is not read again; a newer one replaces the old graph', async () => {
  const u = newUser();
  const { root, repo } = project('fresh', { files: ['a.js', 'b.js'] });
  addUserRepo(u, root); addUserRepo(u, repo);
  assert.equal((await refreshProjectCodeGraph(u, root)).status, 'ingested');
  assert.equal((await refreshProjectCodeGraph(u, root)).status, 'fresh');
  writeGraph(root, graphOf(['a.js']), Date.now() / 1000 + 60);
  const again = await refreshProjectCodeGraph(u, root);
  assert.equal(again.status, 'ingested');
  assert.equal(nodeCount(u, repo), 2, 'the replaced graph has only a.js and its symbol');
});

test('a graph whose files are not in any allowed folder is refused', async () => {
  const u = newUser();
  const { root, repo } = project('elsewhere', { graph: graphOf(['not/here.js']) });
  addUserRepo(u, root); addUserRepo(u, repo);
  assert.equal((await refreshProjectCodeGraph(u, root)).status, 'not_for_repo');
});

test('a missing or broken file is reported, never thrown', async () => {
  const u = newUser();
  const { root, repo } = project('missing', { graph: null });
  addUserRepo(u, root); addUserRepo(u, repo);
  assert.equal((await refreshProjectCodeGraph(u, root)).status, 'missing');
  fs.writeFileSync(path.join(root, 'system/graph/graph-code.json'), '{"nodes": oops');
  assert.equal((await refreshProjectCodeGraph(u, root)).status, 'invalid');
});

test('a graph larger than one ingest batch is stored whole', async () => {
  const u = newUser();
  const extra = Array.from({ length: MAX_NODES_PER_REQUEST + 10 }, (_, i) => ({ id: `symbol:src/app.js#f${i}`, kind: 'function', title: `f${i}`, metadata: { path: 'src/app.js' } }));
  const { root, repo } = project('big', { graph: graphOf(['src/app.js'], extra) });
  addUserRepo(u, root); addUserRepo(u, repo);
  const r = await refreshProjectCodeGraph(u, root);
  assert.equal(r.status, 'ingested');
  assert.equal(nodeCount(u, repo), MAX_NODES_PER_REQUEST + 12);
});

// ---- the route -----------------------------------------------------------------------------------

function req(body) {
  const chunks = body === undefined ? [] : [Buffer.from(JSON.stringify(body))];
  const r = { method: 'POST', url: '/kb/ingest-code-graph', on(ev, cb) { if (ev === 'data') chunks.forEach((c) => cb(c)); else if (ev === 'end') cb(); return r; } };
  return r;
}
function res() {
  return { statusCode: 0, body: '', headers: {}, writeHead(c, h) { this.statusCode = c; Object.assign(this.headers, h || {}); }, setHeader(k, v) { this.headers[k] = v; }, write(c) { this.body += c; }, end(c) { if (c) this.body += c; } };
}
async function call(u, body) {
  const out = res();
  assert.equal(await handleCodeGraphRoutes(req(body), out, { userId: u, url: '/kb/ingest-code-graph' }), true);
  return { status: out.statusCode, json: JSON.parse(out.body) };
}

test('the route validates, refuses and loads', async () => {
  const u = newUser();
  const { root, repo } = project('route');
  assert.equal((await call(u, {})).status, 400);
  const refused = await call(u, { root });
  assert.equal(refused.status, 403);
  assert.equal(refused.json.error.code, 'PATH_NOT_APPROVED');
  addUserRepo(u, root); addUserRepo(u, repo);
  const ok = await call(u, { root });
  assert.equal(ok.status, 200);
  assert.equal(ok.json.status, 'ingested');
  assert.equal((await call(u, { root })).json.status, 'fresh');
  const empty = project('route-missing', { graph: null });
  addUserRepo(u, empty.root); addUserRepo(u, empty.repo);
  assert.equal((await call(u, { root: empty.root })).json.error.code, 'GRAPH_NOT_FOUND');
  fs.writeFileSync(path.join(empty.root, 'system/graph/graph-code.json'), 'not json');
  const bad = await call(u, { root: empty.root });
  assert.deepEqual([bad.status, bad.json.error.code], [422, 'GRAPH_INVALID']);
  writeGraph(empty.root, graphOf(['nowhere.js']));
  const wrong = await call(u, { root: empty.root });
  assert.deepEqual([wrong.status, wrong.json.error.code], [409, 'GRAPH_NOT_FOR_REPO']);
  const other = await handleCodeGraphRoutes({ method: 'GET', url: '/kb/ingest-code-graph' }, res(), { userId: u, url: '/kb/ingest-code-graph' });
  assert.equal(other, false, 'only POST is served');
});

// ---- find-code loads it on its own -----------------------------------------------------------------

test('find-code starts loading a graph no one loaded yet, and a later search answers from it', async () => {
  const u = newUser();
  const { root, repo } = project('lazy');
  addUserRepo(u, root); addUserRepo(u, repo);
  assert.equal(nodeCount(u, repo), 0);
  const first = handleFindCode({ query: 'startServer' }, { userId: u, roots: [root], workspaceRoot: root });
  assert.match(first.hint, /still loading/, 'an empty index that is loading says so, not "no index"');
  await refreshProjectCodeGraph(u, root); // joins the load find-code started
  assert.equal(nodeCount(u, repo), 2);
  const out = handleFindCode({ query: 'startServer' }, { userId: u, roots: [root], workspaceRoot: root });
  assert.ok(JSON.stringify(out).includes('startServer'), JSON.stringify(out).slice(0, 400));
});

test('a large load leaves the event loop free between slices, and two callers share one load', async () => {
  const u = newUser();
  const extra = Array.from({ length: 5000 }, (_, i) => ({ id: `symbol:src/app.js#g${i}`, kind: 'function', title: `g${i}`, metadata: { source_file: 'src/app.js' } }));
  const { root, repo } = project('sliced', { graph: graphOf(['src/app.js'], extra) });
  addUserRepo(u, root); addUserRepo(u, repo);
  let ticks = 0;
  const timer = setInterval(() => { ticks += 1; }, 0);
  const [a, b] = await Promise.all([refreshProjectCodeGraph(u, root), refreshProjectCodeGraph(u, root)]);
  clearInterval(timer);
  assert.equal(a, b, 'the second call joined the running load');
  assert.equal(a.status, 'ingested');
  assert.ok(ticks > 0, 'timers ran while the graph loaded');
  assert.equal(nodeCount(u, repo), 5002);
});

test('a reload updates changed rows, removes dropped ones and leaves SCIP rows alone', async () => {
  const u = newUser();
  const { root, repo } = project('reload', { files: ['a.js', 'b.js'] });
  addUserRepo(u, root); addUserRepo(u, repo);
  db.getDb().prepare(`INSERT INTO code_graph_nodes (user_id, repo_id, symbol_id, title, kind, source_file, line, source)
    VALUES (?, ?, 'scip-a', 'a', 'function', 'a.js', 1, 'scip')`).run(u, repo);
  assert.equal((await refreshProjectCodeGraph(u, root)).status, 'ingested');
  const g = graphOf(['a.js']);
  g.nodes[1].title = 'renamed';
  writeGraph(root, g, Date.now() / 1000 + 120);
  assert.equal((await refreshProjectCodeGraph(u, root)).status, 'ingested');
  const rows = db.getDb().prepare('SELECT symbol_id, title, source FROM code_graph_nodes WHERE user_id=? AND repo_id=? ORDER BY symbol_id').all(u, repo);
  assert.deepEqual(rows.map((r) => [r.symbol_id, r.title, r.source]), [
    ['file:a.js', 'a.js', 'structure'], ['scip-a', 'a', 'scip'], ['symbol:a.js#startServer', 'renamed', 'structure'],
  ]);
  const edges = db.getDb().prepare('SELECT from_id FROM code_graph_edges WHERE user_id=? AND repo_id=?').all(u, repo);
  assert.deepEqual(edges.map((e) => e.from_id), ['file:a.js']);
});

test('a graph that cannot load is not read again until the file or the allow-list changes', async () => {
  const u = newUser();
  const { root, repo } = project('failed-memo', { graph: null });
  addUserRepo(u, root);
  const good = JSON.stringify(graphOf(['src/app.js']));
  const f = path.join(root, 'system', 'graph', 'graph-code.json');
  // Same size and time as the good graph, so only a fresh read could tell them apart.
  fs.writeFileSync(f, 'x'.repeat(good.length)); fs.utimesSync(f, 1_700_000_000, 1_700_000_000);
  assert.equal((await refreshProjectCodeGraph(u, root)).status, 'invalid');
  fs.writeFileSync(f, good); fs.utimesSync(f, 1_700_000_000, 1_700_000_000);
  assert.equal((await refreshProjectCodeGraph(u, root)).status, 'invalid', 'the unchanged file is not parsed again');
  // The graph's files live in code/app, which is not allowed yet: not_for_repo, until the user approves it.
  assert.equal((await refreshProjectCodeGraph(u, root, { force: true })).status, 'not_for_repo');
  addUserRepo(u, repo);
  assert.equal((await refreshProjectCodeGraph(u, root)).status, 'ingested', 'a changed allow-list loads again');
});

test('file nodes that carry only source_file (no legacy path) still find their folder', async () => {
  const u = newUser();
  const g = graphOf(['src/app.js']);
  for (const n of g.nodes) delete n.metadata.path;
  const { root, repo } = project('source-file-only', { graph: g });
  addUserRepo(u, root); addUserRepo(u, repo);
  assert.equal((await refreshProjectCodeGraph(u, root)).status, 'ingested');
  assert.equal(nodeCount(u, repo), 2);
});

test('an id with a broken surrogate survives the sweep', async () => {
  const u = newUser();
  const odd = { id: 'symbol:src/app.js#bad\uD800', kind: 'function', title: 'bad', metadata: { source_file: 'src/app.js' } };
  const { root, repo } = project('surrogate', { graph: graphOf(['src/app.js'], [odd]) });
  addUserRepo(u, root); addUserRepo(u, repo);
  assert.equal((await refreshProjectCodeGraph(u, root)).status, 'ingested');
  assert.equal(nodeCount(u, repo), 3);
});

test('the graph records the commit it was generated at, so later commits show it stale', async () => {
  const u = newUser();
  const { root, repo } = project('commit-at', { graph: null });
  const git = (args, date) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.test', '-c', 'commit.gpgsign=false', ...args],
    { cwd: repo, encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date } }).trim();
  git(['init', '-q'], '2020-01-01T00:00:00Z');
  git(['add', '.'], '2020-01-01T00:00:00Z');
  git(['commit', '-q', '-m', 'a'], '2020-01-01T00:00:00Z');
  const generatedAt = git(['rev-parse', 'HEAD'], '2020-01-01T00:00:00Z');
  writeGraph(root, graphOf(['src/app.js']), Date.parse('2021-01-01T00:00:00Z') / 1000);
  git(['commit', '-q', '--allow-empty', '-m', 'b'], '2022-01-01T00:00:00Z');
  addUserRepo(u, root); addUserRepo(u, repo);
  assert.equal((await refreshProjectCodeGraph(u, root)).commitSha, generatedAt, 'not HEAD at load time');
  assert.equal(staleGraphs(u, [repo], 0).length, 1, 'find-code flags the graph as older than HEAD');
});

// ---- the desktop's own flow: only the cloned repo is registered, the chat opens the project ------------

test('a project whose only registered folder is its cloned repo still loads its graph', async () => {
  const u = newUser();
  const { root, repo } = project('clone-only');
  addUserRepo(u, repo); // Settings → Repositories registers the clone, never the project folder
  const r = await refreshProjectCodeGraph(u, root);
  assert.equal(r.status, 'ingested');
  assert.equal(nodeCount(u, repo), 2);
  // A folder that is not a project (no system/project.json) is not read just because it holds an allowed code/<child>.
  fs.rmSync(path.join(root, 'system', 'project.json'));
  writeGraph(root, graphOf(['src/app.js'], [{ id: 'symbol:x', kind: 'function', title: 'x', metadata: { source_file: 'src/app.js' } }]));
  assert.equal((await refreshProjectCodeGraph(u, root)).status, 'not_allowed');
  assert.equal(nodeCount(u, repo), 2);
});

test('find-code gives a repo inside the workspace a workspace-relative path and no line it does not know', async () => {
  const u = newUser();
  const { root, repo } = project('ws-path');
  addUserRepo(u, repo);
  await refreshProjectCodeGraph(u, root);
  const out = handleFindCode({ query: 'startServer' }, { userId: u, roots: [repo, root], workspaceRoot: root });
  const hit = out.symbols.find((s) => s.name === 'startServer');
  assert.equal(hit.path, 'code/app/src/app.js', 'run-bash and read-file start at the workspace');
  assert.equal(hit.outsideWorkspace, undefined, 'the project\'s own repo is not outside it');
  assert.equal('line' in hit, false, 'a graph without line numbers must not claim line 0');
});
