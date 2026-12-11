// Structural code-graph ingest: a generated structure graph (file + symbol
// nodes, contains/imports/inherits/implements/calls edges) lands in the
// code_graph_* tables, tagged `source='structure'` (migration 0027) so the SCIP
// producer and this one replace only their own rows. Those tables are what
// find-code, code-relations, the planner and code-sync read.
//
// The desktop's Graph section writes the graph to
// `<project>/system/graph/graph-code.json` (desktop/workspace-core graph_gen).
// refreshProjectCodeGraph reads that file ON THE CORE'S SIDE, so the client never
// uploads it (no body cap, no batching over HTTP, and an SSH core reads the
// server's own copy). It runs after a generation (POST /kb/ingest-code-graph,
// routes/code-graph.mjs) and lazily before find-code / code-relations read, so a
// timer refresh or a graph generated before this existed is picked up too.
//
// Unlike a SCIP index this writes ONLY the graph tables, no `sources` rows. The
// git connector already indexes the same repo's file contents for FTS, and a
// second symbol-level row per file would duplicate hits inside
// findRelatedCode's per-file rollup.

import path from 'node:path';
import { existsSync, lstatSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { getDb } from '../kb/db.mjs';
import {
  writeCodeGraph, clearCodeGraph, setCodeGraphMeta, getCodeGraphMeta, removeCaseVariantRepos, GRAPH_SOURCE_STRUCTURE,
  upsertCodeGraphSlice, sweepCodeGraphPage, codeGraphEdgeKey,
} from '../kb/code-graph.mjs';
import { filteredRepoAllowlist } from '../kb/projects.mjs';
import { canonicalPathCase } from '../core/path-case.mjs';
import { projectRootOf, codeChildNames } from './paths.mjs';

// Per-request ceilings. The Mac client batches, so these bound ONE batch, not a
// repo — a graph larger than this arrives across several calls. Sized well under
// the 8 MB body limit for a typical node/edge payload.
export const MAX_NODES_PER_REQUEST = 5000;
const MAX_EDGES_PER_REQUEST = 20000;

const MAX_ID_CHARS = 512;
const MAX_TITLE_CHARS = 256;
const MAX_DOC_CHARS = 2000;

function str(v, max) {
  // Well-formed: SQLite stores a lone surrogate (or a pair cut at `max`) as U+FFFD, so the load's sweep would not
  // recognise the stored key and would delete the row on every load.
  return typeof v === 'string' ? v.slice(0, max).toWellFormed() : '';
}

/**
 * Normalise one client-supplied node. Returns null when it can't be stored.
 *
 * `source_file` is forced to a repo-relative path with no `..` segment: it is
 * echoed back to agents by hydrateSymbols and joined against repo_id to build an
 * absolute path, so a hostile or buggy client must not be able to smuggle a
 * traversal or an absolute path through it.
 */
export function normalizeNode(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const id = str(raw.id, MAX_ID_CHARS);
  if (!id) return null;
  const m = (raw.metadata && typeof raw.metadata === 'object') ? raw.metadata : {};
  let sourceFile = str(m.source_file, MAX_ID_CHARS).replace(/\\/g, '/');
  if (path.isAbsolute(sourceFile) || sourceFile.split('/').includes('..')) sourceFile = '';
  return {
    id,
    title: str(raw.title, MAX_TITLE_CHARS) || id,
    kind: str(raw.kind, 64) || 'symbol',
    metadata: {
      source_file: sourceFile,
      // writeCodeGraph parses "L12"; accept a bare number too.
      line: `L${String(m.line ?? '').replace(/^L/, '').replace(/\D/g, '') || '0'}`,
      language: str(m.language, 64),
      doc: str(m.doc, MAX_DOC_CHARS),
    },
  };
}

/** Normalise one edge. Returns null when either endpoint or the kind is absent. */
export function normalizeEdge(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const fromId = str(raw.fromId, MAX_ID_CHARS);
  const toId = str(raw.toId, MAX_ID_CHARS);
  const kind = str(raw.kind, 64);
  if (!fromId || !toId || !kind) return null;
  return { fromId, toId, kind, confidence: str(raw.confidence, 32) || 'EXTRACTED' };
}

/**
 * Write one batch of a repo's structural graph.
 *
 * `replace` clears this producer's existing rows for the repo first — the Mac
 * client sets it on the FIRST batch only, so a multi-batch upload replaces the
 * previous generation exactly once instead of wiping its own earlier batches.
 *
 * Caller MUST have already gated `repoPath` against the user's repo allow-list.
 * Returns counts of what was actually stored (post-normalisation), plus how many
 * malformed entries were dropped, so a client can tell a partial write from a
 * clean one instead of assuming success.
 */
export function ingestStructureGraph(userId, repoPath, graph, opts = {}) {
  // On-disk letter case: one repo_id per directory (core/path-case.mjs).
  const repoId = canonicalPathCase(repoPath);
  const rawNodes = Array.isArray(graph?.nodes) ? graph.nodes : [];
  const rawEdges = Array.isArray(graph?.edges) ? graph.edges : [];
  if (rawNodes.length > MAX_NODES_PER_REQUEST) {
    throw new Error(`too many nodes in one request (${rawNodes.length} > ${MAX_NODES_PER_REQUEST})`);
  }
  if (rawEdges.length > MAX_EDGES_PER_REQUEST) {
    throw new Error(`too many edges in one request (${rawEdges.length} > ${MAX_EDGES_PER_REQUEST})`);
  }

  const nodes = rawNodes.map(normalizeNode).filter(Boolean);
  const edges = rawEdges.map(normalizeEdge).filter(Boolean);
  const replace = opts.replace === true;

  // One transaction over the clear + write so a mid-write failure can't leave
  // the repo with its previous graph deleted and no replacement.
  return getDb().transaction(() => {
    if (replace) {
      clearCodeGraph(userId, repoId, { source: GRAPH_SOURCE_STRUCTURE });
      removeCaseVariantRepos(userId, repoId);
    }
    const written = writeCodeGraph(userId, repoId, { nodes, edges },
      { source: GRAPH_SOURCE_STRUCTURE });
    if (replace && (opts.commitSha || opts.generatedAt)) {
      setCodeGraphMeta(userId, repoId, { commitSha: opts.commitSha, generatedAt: opts.generatedAt });
    }
    return {
      repo: repoId,
      nodes: written.nodes,
      edges: written.edges,
      droppedNodes: rawNodes.length - nodes.length,
      droppedEdges: rawEdges.length - edges.length,
      replaced: replace,
    };
  })();
}

// ---- the project's generated graph file --------------------------------------------------------

/** Project-relative file the desktop's code-mode generation writes (graph_gen::graph_rel("code")). */
export const PROJECT_CODE_GRAPH = path.join('system', 'graph', 'graph-code.json');
// The Graph screen reads up to 128 MB; ingesting is heavier (parse + rows), so stop at half.
const GRAPH_FILE_MAX_BYTES = 64 * 1024 * 1024;
const OWNER_SAMPLE = 50;
// Per graph file, the last load that stored nothing (invalid, not_for_repo): find-code calls this on every search, so an
// unchanged file that cannot load must not be read and parsed again. The key holds what decides the outcome.
const failedLoads = new Map();
// Rows per write transaction in a load. About 7 µs a row (four indexes per table), so a slice holds the event loop
// for under 10 ms and a large graph no longer stalls every other request for seconds.
const SLICE_ROWS = 1000;
// `${userId}\0${file}` → the running load, so the route and the chat tools never load one file twice at once.
const inflight = new Map();
const nextTick = () => new Promise((resolve) => setImmediate(resolve));

/** True while a graph load for this user runs: find-code says the index is loading instead of "no index". */
export function codeGraphLoading(userId) {
  for (const key of inflight.keys()) if (key.startsWith(`${userId}\0`)) return true;
  return false;
}
export const CODE_GRAPH_LOADING_HINT = 'The code index is still loading from the project\'s graph; search again shortly, or fall back to run-bash grep.';

/** Repo-relative paths of the first file nodes: what tells which folder the graph was scanned from. */
function sampledFilePaths(nodes) {
  const out = [];
  for (const n of nodes) {
    if (out.length >= OWNER_SAMPLE) break;
    // source_file is graph-kit's field; path is its legacy alias.
    const p = n?.metadata?.source_file || n?.metadata?.path;
    if (n?.kind === 'file' && typeof p === 'string' && p !== '' && !path.isAbsolute(p) && !p.split(/[\\/]/).includes('..')) out.push(p);
  }
  return out;
}

/** True when at least 80% of the sampled paths exist under `repo`. */
function graphIsOf(repo, samples) {
  if (samples.length === 0) return false;
  const hits = samples.filter((p) => existsSync(path.join(repo, p))).length;
  return hits * 5 >= samples.length * 4;
}

/**
 * The commit the graph was generated at: the newest commit on HEAD dated no later than the file. HEAD at load time
 * would hide staleness from a graph loaded after later commits. Null when there is none (no git, or no older commit).
 */
async function commitAt(repo, fileTime) {
  try {
    // Async: rev-list walks back through history, which can take a while on a long one.
    const { stdout } = await promisify(execFile)('git', ['-C', repo, 'rev-list', '-1', `--before=${fileTime}`, 'HEAD'],
      { encoding: 'utf8', timeout: 1500 });
    const sha = stdout.trim();
    return /^[0-9a-f]{7,64}$/i.test(sha) ? sha : null;
  } catch { return null; }
}

/**
 * Bring the code_graph_* rows up to date with `<project>/system/graph/graph-code.json`.
 * `root` is the project or one of its `code/<child>` repos. The graph is stored under the folder it was
 * scanned from (a `code/<child>`, else the project), and only when that folder is on the user's repo
 * allow-list: the repo path is the storage key and is echoed to agents.
 *
 * Resolves to `{ status }`: `ingested` (with the counts), `fresh` (the file has not changed since the last
 * ingest), `missing`, `not_allowed`, `too_large`, `invalid`, or `not_for_repo` (no allowed folder holds
 * the graph's files). Never rejects for a file problem.
 *
 * The rows are written a slice per transaction with the event loop free in between, so a reader can see a mix of
 * the old and the new graph while a load runs. The meta row (the file time) is written last: a load that stops
 * part-way is not `fresh`, and the next refresh finishes it.
 */
export async function refreshProjectCodeGraph(userId, root, { force = false } = {}) {
  if (typeof root !== 'string' || root.trim() === '') return { status: 'missing' };
  const project = projectRootOf(root);
  const allowed = new Set(filteredRepoAllowlist(getDb(), userId).map((p) => canonicalPathCase(path.resolve(p))));
  // A real project (it has system/project.json) need not be allowed itself: the desktop registers a cloned
  // `code/<child>`, never the project folder the chat opens. The gate is the candidates below, and a graph is stored
  // only under one whose files it names. Any other folder must be allowed, or its system/graph would be read just
  // because it holds an allowed `code/<child>`.
  if (!allowed.has(canonicalPathCase(project)) && !existsSync(path.join(project, 'system', 'project.json'))) return { status: 'not_allowed' };
  const candidates = [...codeChildNames(project).map((c) => path.join(project, 'code', c)), project]
    .filter((c) => allowed.has(canonicalPathCase(c)));
  if (candidates.length === 0) return { status: 'not_allowed' };

  const file = path.join(project, PROJECT_CODE_GRAPH);
  let st;
  try { st = lstatSync(file); } catch { return { status: 'missing' }; }
  if (!st.isFile()) return { status: 'missing' };
  if (st.size > GRAPH_FILE_MAX_BYTES) return { status: 'too_large' };
  const generatedAt = st.mtime.toISOString();
  if (!force) {
    const done = getCodeGraphMeta(userId, candidates.map(canonicalPathCase)).find((m) => m.generated_at === generatedAt);
    if (done) return { status: 'fresh', repo: done.repo_id };
  }
  const loadKey = `${userId}\0${st.mtimeMs}\0${st.size}\0${candidates.join('\0')}`;
  const failed = failedLoads.get(file);
  if (!force && failed?.key === loadKey) return { status: failed.status };

  const flight = `${userId}\0${file}`;
  if (inflight.has(flight)) return inflight.get(flight);
  const load = loadGraphFile(userId, file, candidates, generatedAt, (status) => {
    failedLoads.set(file, { key: loadKey, status });
    return { status };
  }).finally(() => inflight.delete(flight));
  inflight.set(flight, load);
  return load;
}

async function loadGraphFile(userId, file, candidates, generatedAt, fail) {
  let graph;
  // shortcut: JSON.parse runs on the event loop (about 2 ms a MB, so up to ~130 ms at the 64 MB cap); move it to a
  // worker if graphs that large become common.
  try { graph = JSON.parse(await readFile(file, 'utf8')); } catch { return fail('invalid'); }
  if (!graph || typeof graph !== 'object' || !Array.isArray(graph.nodes) || !Array.isArray(graph.edges)) return fail('invalid');
  const samples = sampledFilePaths(graph.nodes);
  const repo = candidates.find((c) => graphIsOf(c, samples));
  if (!repo) return fail('not_for_repo');
  failedLoads.delete(file);

  const repoId = canonicalPathCase(repo);
  const commitSha = await commitAt(repo, generatedAt);
  const nodes = graph.nodes.map(normalizeNode).filter(Boolean);
  const edges = graph.edges.map(normalizeEdge).filter(Boolean);
  const opts = { source: GRAPH_SOURCE_STRUCTURE };
  for (let i = 0; i < nodes.length; i += SLICE_ROWS) {
    upsertCodeGraphSlice(userId, repoId, { nodes: nodes.slice(i, i + SLICE_ROWS) }, opts);
    await nextTick();
  }
  for (let i = 0; i < edges.length; i += SLICE_ROWS) {
    upsertCodeGraphSlice(userId, repoId, { edges: edges.slice(i, i + SLICE_ROWS) }, opts);
    await nextTick();
  }
  // Remove what the new graph no longer has.
  const keep = { nodes: new Set(nodes.map((n) => n.id)), edges: new Set(edges.map(codeGraphEdgeKey)) };
  for (const kind of ['nodes', 'edges']) {
    for (let after = 0; after !== null; await nextTick()) {
      after = sweepCodeGraphPage(userId, repoId, kind, keep[kind], { ...opts, after, limit: SLICE_ROWS });
    }
  }
  getDb().transaction(() => {
    removeCaseVariantRepos(userId, repoId);
    setCodeGraphMeta(userId, repoId, { commitSha, generatedAt });
  })();
  return {
    status: 'ingested', repo: repoId, commitSha, generatedAt,
    nodes: nodes.length, edges: edges.length,
    droppedNodes: graph.nodes.length - nodes.length, droppedEdges: graph.edges.length - edges.length,
  };
}
