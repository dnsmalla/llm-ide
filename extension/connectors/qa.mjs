// QA-result connector.  Parses JUnit-style XML (the lingua franca for
// pytest, jest, go test, mvn surefire, ctest, etc.) into one row per
// failing/erroring test and aggregate rows for passing suites.  We only
// keep the body of failures — passing tests bloat the index and add
// nothing for a planner trying to spot regressions.
//
// Pure regex parsing: we deliberately avoid bundling an XML parser to
// stay zero-dep.  JUnit's flat schema (testsuite > testcase) makes this
// reliable enough for the typical CI dump.

import { ingestSources, deleteSourcesByPrefix, MAX_INGEST_BATCH } from '../kb/db.mjs';

// Two passes — self-closing first, then open/close — so we don't have
// to fight regex alternation greediness when both forms appear in the
// same suite.  Openers are found with indexOf (no regex), so an unclosed
// `<testcase ` run costs one forward search, not one per opener.
const CLOSE_TAG = '</testcase>';
const isWord = (c) => (c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95;

/** Next `<testcase …>` at or after `from`: { start, end (after '>'), attrs }, or null when no '>' remains. */
function nextTestcaseTag(s, from) {
  let i = from;
  while ((i = s.indexOf('<testcase', i)) >= 0) {
    if (isWord(s.charCodeAt(i + 9))) { i += 9; continue; }
    const gt = s.indexOf('>', i + 9);
    if (gt < 0) return null;
    return { start: i, end: gt + 1, attrs: s.slice(i + 9, gt) };
  }
  return null;
}
const FAILURE_RE  = /<(failure|error)\b([^>]*)(?:\/>|>([\s\S]*?)<\/\1>)/;
const ATTR_RE     = /(\w[\w:-]*)\s*=\s*"([^"]*)"/g;

function parseAttrs(s) {
  const out = {};
  ATTR_RE.lastIndex = 0;
  let m;
  while ((m = ATTR_RE.exec(s)) !== null) out[m[1]] = m[2];
  return out;
}

function decodeXml(s) {
  return String(s || '')
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'");
}

function parseJUnit(xml) {
  const cases = [];
  const pushCase = (attrStr, inner) => {
    const attrs = parseAttrs(attrStr || '');
    const name = attrs.name || 'unknown';
    const classname = attrs.classname || attrs.class || '';
    const time = Number(attrs.time || 0) || 0;
    const fail = inner ? inner.match(FAILURE_RE) : null;
    cases.push({
      name,
      classname,
      time,
      status: fail ? fail[1] : 'pass',
      failureType: fail ? parseAttrs(fail[2] || '').type || null : null,
      message:    fail ? parseAttrs(fail[2] || '').message || '' : '',
      detail:     fail ? decodeXml(fail[3] || '') : '',
    });
  };

  // Strip self-closing matches first so the open/close pass can't span
  // across them (a self-closing tag has no body to claim).
  let stripped = '';
  let last = 0;
  for (let t = nextTestcaseTag(xml, 0); t; t = nextTestcaseTag(xml, t.end)) {
    if (!t.attrs.endsWith('/')) continue;
    pushCase(t.attrs.slice(0, -1), '');
    stripped += xml.slice(last, t.start);
    last = t.end;
  }
  stripped += xml.slice(last);

  for (let t = nextTestcaseTag(stripped, 0); t; ) {
    if (!t.attrs) { t = nextTestcaseTag(stripped, t.end); continue; }
    // indexOf from the opener's end: a missing closer means no later opener has one either, so stop (linear).
    const close = stripped.indexOf(CLOSE_TAG, t.end);
    if (close < 0) break;
    pushCase(t.attrs, stripped.slice(t.end, close));
    t = nextTestcaseTag(stripped, close + CLOSE_TAG.length);
  }
  return cases;
}

const MAX_XML_BYTES = 10 * 1024 * 1024; // 10 MB — reject oversized payloads

// Index a JUnit XML payload.  `source` is a label that becomes the ref
// prefix — typically the CI run id or filename — so re-indexing a newer
// run for the same `source` replaces the previous rows.
export function indexJUnit(userId, { xml, source = 'qa-run', type } = {}) {
  // Validate `type` when provided — must be a primitive string, not an object.
  if (type !== undefined && (typeof type !== 'string')) {
    throw new Error('indexJUnit: type must be a string');
  }
  // Validate `source` when provided — must be a string.
  if (source !== undefined && typeof source !== 'string') {
    throw new Error('indexJUnit: source must be a string');
  }
  // XML size cap — a multi-MB blob can stall the sync regex parser and
  // exhaust memory; 10 MB is well above any realistic JUnit report size.
  if (typeof xml === 'string' && xml.length > MAX_XML_BYTES) {
    throw new Error(`indexJUnit: XML input too large (${xml.length} bytes > ${MAX_XML_BYTES} byte limit)`);
  }
  const cases = parseJUnit(xml);
  const safeSource = String(source).slice(0, 200).replace(/[^\w./-]+/g, '_');
  deleteSourcesByPrefix(userId, 'qa', `${safeSource}::`);

  const items = cases.map((c) => {
    const ref = `${safeSource}::${c.classname}::${c.name}`;
    const failed = c.status !== 'pass';
    const title = failed
      ? `FAIL ${c.classname ? `${c.classname}.` : ''}${c.name}`
      : `pass ${c.classname ? `${c.classname}.` : ''}${c.name}`;
    // Indexing every passing case is a lot of noise; we keep them but
    // with empty body so they only surface in stats / aggregate views.
    const body = failed
      ? [c.message, c.detail].filter(Boolean).join('\n').slice(0, 20_000)
      : '';
    return {
      kind: 'qa',
      ref,
      chunkIdx: 0,
      title,
      body,
      meta: {
        source: safeSource,
        classname: c.classname,
        name: c.name,
        status: c.status,
        failureType: c.failureType,
        durationSec: c.time,
      },
    };
  });

  let written = 0;
  for (let i = 0; i < items.length; i += MAX_INGEST_BATCH) {
    written += ingestSources(userId, items.slice(i, i + MAX_INGEST_BATCH));
  }
  const failed = items.filter((i) => i.meta.status !== 'pass').length;
  return { source: safeSource, total: items.length, failed, chunks: written };
}

