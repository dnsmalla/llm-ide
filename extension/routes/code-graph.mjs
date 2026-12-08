// POST /kb/ingest-code-graph { root } — load the project's generated code graph
// (`<project>/system/graph/graph-code.json`, written by the desktop's Graph section)
// into the code_graph_* tables that find-code, code-relations, the planner and
// code-sync read. The Graph screen calls it after a code-mode generation.
//
// The core reads the file itself: the client names only the project (or one of its
// `code/<child>` repos), which must be on the user's repo allow-list, and never a
// file path. Own module so the code_graph_3d feature group in
// routes/feature-routes.mjs leaves it unloaded when the Graph feature is off.
//
// Contract (mirrors the sibling route modules):
//   handleCodeGraphRoutes(req, res, { userId, url }) → Promise<boolean>

import { refreshProjectCodeGraph } from '../graphkit/structure-graph.mjs';
import { sendJSON, readBody, parseJSON } from '../core/utils.mjs';

// status → [http, error code, message]; `ingested` and `fresh` are 200.
const REFUSALS = {
  not_allowed: [403, 'PATH_NOT_APPROVED', 'The project is not on your repo allow-list'],
  missing: [404, 'GRAPH_NOT_FOUND', 'The project has no system/graph/graph-code.json; generate the code graph first'],
  not_for_repo: [409, 'GRAPH_NOT_FOR_REPO', 'The graph was generated for a folder that is not on your repo allow-list'],
  too_large: [413, 'GRAPH_TOO_LARGE', 'The code graph is larger than 64 MB'],
  invalid: [422, 'GRAPH_INVALID', 'The code graph file is not a graph (nodes[] and edges[])'],
};

export async function handleCodeGraphRoutes(req, res, { userId, url }) {
  if (!(req.method === 'POST' && url === '/kb/ingest-code-graph')) return false;
  const body = parseJSON(await readBody(req, 16 * 1024));
  if (typeof body?.root !== 'string' || body.root.trim() === '' || body.root.length > 4096) {
    sendJSON(res, 400, { error: { code: 'VALIDATION_FAILED', message: 'root is required' } });
    return true;
  }
  const result = await refreshProjectCodeGraph(userId, body.root, { force: body.force === true });
  const refused = REFUSALS[result.status];
  if (refused) {
    sendJSON(res, refused[0], { error: { code: refused[1], message: refused[2] } });
    return true;
  }
  sendJSON(res, 200, { ok: true, ...result });
  return true;
}
