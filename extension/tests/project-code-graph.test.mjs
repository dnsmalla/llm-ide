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
const { handleFindCode } = await import('../llm_agent/tools/handlers/find-code.mjs');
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

test('a project not on the allow-list is refused and nothing is stored', () => {
  const u = newUser();
  const { root, repo } = project('refused');
  assert.equal(refreshProjectCodeGraph(u, root).status, 'not_allowed');
  assert.equal(nodeCount(u, repo), 0);
});

test('the graph is stored under the code/<child> it was scanned from, with its file time', () => {
  const u = newUser();
  const { root, repo } = project('stored');
  addUserRepo(u, root); addUserRepo(u, repo);
  const r = refreshProjectCodeGraph(u, root);
  assert.equal(r.status, 'ingested');
  assert.equal(r.repo, repo);
  assert.equal(r.nodes, 2);
  assert.equal(r.edges, 1);
  assert.equal(nodeCount(u, repo), 2);
  assert.equal(getCodeGraphMeta(u, [repo])[0].generated_at, fs.statSync(path.join(root, 'system/graph/graph-code.json')).mtime.toISOString());
});

test('an unchanged file is not read again; a newer one replaces the old graph', () => {
  const u = newUser();
  const { root, repo } = project('fresh', { files: ['a.js', 'b.js'] });
  addUserRepo(u, root); addUserRepo(u, repo);
  assert.equal(refreshProjectCodeGraph(u, root).status, 'ingested');
  assert.equal(refreshProjectCodeGraph(u, root).status, 'fresh');
  writeGraph(root, graphOf(['a.js']), Date.now() / 1000 + 60);
  const again = refreshProjectCodeGraph(u, root);
  assert.equal(again.status, 'ingested');
  assert.equal(nodeCount(u, repo), 2, 'the replaced graph has only a.js and its symbol');
});

test('a graph whose files are not in any allowed folder is refused', () => {
  const u = newUser();
  const { root, repo } = project('elsewhere', { graph: graphOf(['not/here.js']) });
  addUserRepo(u, root); addUserRepo(u, repo);
  assert.equal(refreshProjectCodeGraph(u, root).status, 'not_for_repo');
});

test('a missing or broken file is reported, never thrown', () => {
  const u = newUser();
  const { root, repo } = project('missing', { graph: null });
  addUserRepo(u, root); addUserRepo(u, repo);
  assert.equal(refreshProjectCodeGraph(u, root).status, 'missing');
  fs.writeFileSync(path.join(root, 'system/graph/graph-code.json'), '{"nodes": oops');
  assert.equal(refreshProjectCodeGraph(u, root).status, 'invalid');
});

test('a graph larger than one ingest batch is stored whole', () => {
  const u = newUser();
  const extra = Array.from({ length: MAX_NODES_PER_REQUEST + 10 }, (_, i) => ({ id: `symbol:src/app.js#f${i}`, kind: 'function', title: `f${i}`, metadata: { path: 'src/app.js' } }));
  const { root, repo } = project('big', { graph: graphOf(['src/app.js'], extra) });
  addUserRepo(u, root); addUserRepo(u, repo);
  const r = refreshProjectCodeGraph(u, root);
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

test('find-code answers from a graph no one loaded yet (timer refresh, older graphs)', async () => {
  const u = newUser();
  const { root, repo } = project('lazy');
  addUserRepo(u, root); addUserRepo(u, repo);
  assert.equal(nodeCount(u, repo), 0);
  const out = await handleFindCode({ query: 'startServer' }, { userId: u, roots: [root], workspaceRoot: root });
  assert.equal(nodeCount(u, repo), 2, 'the file was loaded before the search');
  assert.ok(JSON.stringify(out).includes('startServer'), JSON.stringify(out).slice(0, 400));
});

test('a graph that cannot load is not read again until the file or the allow-list changes', () => {
  const u = newUser();
  const { root, repo } = project('failed-memo', { graph: null });
  addUserRepo(u, root);
  const good = JSON.stringify(graphOf(['src/app.js']));
  const f = path.join(root, 'system', 'graph', 'graph-code.json');
  // Same size and time as the good graph, so only a fresh read could tell them apart.
  fs.writeFileSync(f, 'x'.repeat(good.length)); fs.utimesSync(f, 1_700_000_000, 1_700_000_000);
  assert.equal(refreshProjectCodeGraph(u, root).status, 'invalid');
  fs.writeFileSync(f, good); fs.utimesSync(f, 1_700_000_000, 1_700_000_000);
  assert.equal(refreshProjectCodeGraph(u, root).status, 'invalid', 'the unchanged file is not parsed again');
  // The graph's files live in code/app, which is not allowed yet: not_for_repo, until the user approves it.
  assert.equal(refreshProjectCodeGraph(u, root, { force: true }).status, 'not_for_repo');
  addUserRepo(u, repo);
  assert.equal(refreshProjectCodeGraph(u, root).status, 'ingested', 'a changed allow-list loads again');
});

test('file nodes that carry only source_file (no legacy path) still find their folder', () => {
  const u = newUser();
  const g = graphOf(['src/app.js']);
  for (const n of g.nodes) delete n.metadata.path;
  const { root, repo } = project('source-file-only', { graph: g });
  addUserRepo(u, root); addUserRepo(u, repo);
  assert.equal(refreshProjectCodeGraph(u, root).status, 'ingested');
  assert.equal(nodeCount(u, repo), 2);
});
