#!/usr/bin/env node
// Dependency audit (make dep-audit, .github/workflows/dep-audit.yml): `npm audit` over each package's lockfile,
// production dependencies only. A high or critical advisory fails the run unless scripts/dep-audit-allow.json lists it
// with a reason and an expiry date that has not passed. It reports; it never changes a dependency or opens a pull
// request. Needs the network (the npm registry's advisory endpoint).
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
export const PACKAGES = ['extension', 'desktop', 'web', 'ui/kit'];
const BLOCKING = new Set(['high', 'critical']);

/** The advisories of one `npm audit --json` report: `{ id, severity, name, url }`, one per advisory id. */
export function advisoriesOf(report) {
  const out = new Map();
  for (const [name, v] of Object.entries(report?.vulnerabilities ?? {})) {
    for (const via of Array.isArray(v?.via) ? v.via : []) {
      if (!via || typeof via !== 'object' || typeof via.url !== 'string') continue; // a string names the parent package
      const id = via.url.split('/').pop();
      if (id && !out.has(id)) out.set(id, { id, severity: String(via.severity ?? v.severity ?? 'unknown'), name: via.name ?? name, url: via.url });
    }
  }
  return [...out.values()];
}

/**
 * Splits advisories into `blocking` (high/critical and not allowed) and `allowed`. An allow entry is
 * `{ id, reason, until: 'YYYY-MM-DD' }`; one without a reason, or past its date, allows nothing.
 */
export function judge(advisories, allow, today) {
  const live = new Map((Array.isArray(allow) ? allow : [])
    .filter((a) => a && typeof a.id === 'string' && typeof a.reason === 'string' && a.reason.trim() && typeof a.until === 'string' && a.until >= today)
    .map((a) => [a.id, a]));
  const blocking = [];
  const allowed = [];
  for (const a of advisories) {
    if (!BLOCKING.has(a.severity)) continue;
    (live.has(a.id) ? allowed : blocking).push(a);
  }
  return { blocking, allowed };
}

function audit(dir) {
  try {
    return JSON.parse(execFileSync('npm', ['audit', '--package-lock-only', '--omit=dev', '--json'], { cwd: join(ROOT, dir), encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }));
  } catch (err) {
    // npm exits 1 when it found something; the report is still on stdout. Anything else is a failed audit.
    if (err?.stdout) {
      try { return JSON.parse(err.stdout); } catch { throw new Error(`npm audit failed in ${dir}: ${String(err.stderr || err.stdout).trim().slice(0, 500)}`); }
    }
    throw err;
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const allow = JSON.parse(readFileSync(join(ROOT, 'scripts', 'dep-audit-allow.json'), 'utf8')).allow;
  const today = new Date().toISOString().slice(0, 10);
  let failed = false;
  for (const dir of PACKAGES) {
    const report = audit(dir);
    if (report?.error) { console.error(`dep-audit: ${dir}: npm audit failed: ${report.error.summary ?? report.error.code}`); failed = true; continue; }
    const { blocking, allowed } = judge(advisoriesOf(report), allow, today);
    for (const a of allowed) console.log(`dep-audit: ${dir}: allowed ${a.severity} ${a.id} in ${a.name} (${a.url})`);
    for (const a of blocking) console.error(`dep-audit: ${dir}: ${a.severity.toUpperCase()} ${a.id} in ${a.name}: ${a.url}`);
    if (blocking.length > 0) failed = true;
    else console.log(`dep-audit: ${dir}: ok`);
  }
  if (failed) {
    console.error('dep-audit: FAILED. Update the dependency, or add a reviewed entry (id, reason, until) to scripts/dep-audit-allow.json.');
    process.exit(1);
  }
}
