#!/usr/bin/env node
// Writes THIRD-PARTY-LICENSES.md (make licenses): the licence texts of every package THIRD-PARTY-NOTICES.md lists,
// read from the package's own files (npm: node_modules/<name>; cargo: the crate's source dir). A text shared by several
// packages is written once. `--check` exits 1 when the file is out of date. Run `npm ci` in each NPM_DIRS directory
// and fetch the crates first (this script runs `cargo fetch --locked`).
import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { CARGO_DIRS, ROOT, collect } from './third-party-notices.mjs';

const OUT = join(ROOT, 'THIRD-PARTY-LICENSES.md');
// The spec's pattern plus `LICENSE-MIT` / `LICENSE-APACHE`, which many dual-licensed crates ship instead of `LICENSE`.
const LICENCE_FILE = /^(LICEN[CS]E|COPYING|NOTICE)([.-].*)?$/i;
const TEMPLATES = join(dirname(fileURLToPath(import.meta.url)), 'licence-templates');
// Standard texts for packages that ship no licence file, in the order one is elected from an OR expression.
// MIT/ISC/BSD-3-Clause templates start after the copyright line; Apache-2.0 and MPL-2.0 are the full canonical texts.
const TEMPLATE_IDS = ['MIT', 'ISC', 'BSD-3-Clause', 'Apache-2.0', 'MPL-2.0'];
// Optional packages are never read from disk (it would differ per machine), so their copyright holder is written here.
// Brian White: read from the packages' LICENSE on 2026-12-03 (see CONFIRMED_LICENCES). The others are the holders the
// upstream projects name; confirm against the package when it is next on disk.
const OPTIONAL_HOLDERS = {
  buildcheck: 'Brian White', 'cpu-features': 'Brian White', nan: 'NAN contributors',
  '@rollup/rollup-darwin-arm64': 'Rollup contributors', '@types/trusted-types': 'Microsoft Corporation',
};
// A platform package carries the licence file of its main package (identical LICENSE.md, checked 2026-12-04).
const SIBLING_OF = [['@anthropic-ai/claude-agent-sdk-', '@anthropic-ai/claude-agent-sdk']];
const byCodePoint = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

/** The normalised text of the licence files directly in `dir`, or null when there are none. */
export function packageLicenceText(dir) {
  let names;
  try { names = readdirSync(dir, { withFileTypes: true }).filter((e) => e.isFile() && LICENCE_FILE.test(e.name)).map((e) => e.name).sort(byCodePoint); } catch { return null; }
  if (!names.length) return null;
  return names.map((n) => readFileSync(join(dir, n), 'utf8').replace(/\r\n?/g, '\n').trim()).join('\n\n');
}

/** The licence from a declared SPDX expression that we can write out: the first of TEMPLATE_IDS among its OR/`/` options. */
export function electLicence(declared) {
  const ids = String(declared).split(/\s+OR\s+|\//).map((x) => x.replace(/\s+WITH\s+.*$/, '').replace(/^\(|\)$/g, '').trim());
  return TEMPLATE_IDS.find((id) => ids.includes(id)) ?? null;
}

/** "Copyright (c) <holder>" from a package.json (`author`, else the repository) or from crate metadata. */
function holder(p) {
  if (OPTIONAL_HOLDERS[p.name] && p.optional) return OPTIONAL_HOLDERS[p.name];
  let who = null;
  let repo = p.repository ?? null;
  if (Array.isArray(p.authors) && p.authors.length) who = p.authors.join(', ');
  else if (!p.optional) {
    for (const dir of p.dirs) {
      try {
        const j = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
        const a = j.author;
        who = typeof a === 'string' ? a : a?.name ? `${a.name}${a.email ? ` <${a.email}>` : ''}` : null;
        repo = typeof j.repository === 'string' ? j.repository : j.repository?.url ?? repo;
        if (who || repo) break;
      } catch { /* no package.json: crate or bare directory */ }
    }
  }
  return who ?? (repo ? `the authors of ${p.name} (${repo})` : `the authors of ${p.name}`);
}

/** The generated text for a package with no licence file: the elected standard text under its copyright line. */
export function standardText(p, id) {
  const body = readFileSync(join(TEMPLATES, `${id}.txt`), 'utf8').replace(/\r\n?/g, '\n').trim();
  const line = `Copyright (c) ${holder(p)}`;
  if (id === 'MPL-2.0') return `${line}\n(source: ${p.repository ?? 'see the package'})\n\n${body}`;
  return `${line}${id === 'BSD-3-Clause' ? '\n' : '\n\n'}${body}`;
}

/**
 * The licence file of `sections` (from `collect`): each distinct text once, under the `name@version` list of the packages
 * that carry it, then the packages with no licence file and their declared licence. No date: same inputs, same text.
 */
export function licenceFile(sections) {
  const packages = new Map();
  for (const s of sections) {
    for (const e of s.entries) {
      const key = `${e.name}@${e.version}`;
      if (!packages.has(key)) packages.set(key, { key, name: e.name, version: e.version, licence: e.licence, dirs: [], optional: true, authors: e.authors, repository: e.repository });
      packages.get(key).dirs.push(e.dir);
      if (!e.optional) packages.get(key).optional = false;
    }
  }
  const groups = new Map(); // text -> keys
  const missing = [];
  const optional = []; // unresolved optional packages
  const generated = []; // no file in the package: standard text of the declared licence
  const fileText = new Map();
  const isSibling = (p) => SIBLING_OF.some(([prefix]) => p.name.startsWith(prefix));
  // Platform packages last: they take their main package's text.
  for (const p of [...packages.values()].sort((a, b) => (isSibling(a) - isSibling(b)) || byCodePoint(a.key, b.key))) {
    // An optional package is on disk only on some systems: reading it would make this file differ between machines.
    let text = null;
    if (!p.optional) {
      for (const dir of [...p.dirs].sort(byCodePoint)) {
        text = packageLicenceText(dir);
        if (text !== null) break;
      }
    }
    if (text !== null) { fileText.set(p.key, text); groups.set(text, [...(groups.get(text) ?? []), p.key]); continue; }
    // No file (or optional): the main package's file for a platform package, else the standard text of the declared licence.
    const sib = SIBLING_OF.find(([prefix]) => p.name.startsWith(prefix));
    const sibText = sib && fileText.get(`${sib[1]}@${p.version}`);
    if (sibText) { groups.set(sibText, [...(groups.get(sibText) ?? []), p.key]); generated.push(p); continue; }
    const id = electLicence(p.licence);
    if (!id) { (p.optional ? optional : missing).push(p); continue; }
    const std = standardText(p, id);
    groups.set(std, [...(groups.get(std) ?? []), p.key]);
    generated.push(p);
  }
  const texts = [...groups.entries()].map(([text, keys]) => ({ text, keys: keys.sort(byCodePoint) })).sort((a, b) => byCodePoint(a.keys[0], b.keys[0]));
  const count = [...packages.values()].length;
  const withFile = count - missing.length - optional.length - generated.length;
  const head = [
    '# Third-party licence texts',
    '',
    `The ${count} packages in [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md): ${withFile} have a licence file, which is`,
    `written here once per distinct text (${texts.length} texts). ${generated.length} ship no licence file (or are optional packages not`,
    'installed everywhere): their text is the standard text of the licence they declare (the first of MIT, ISC, BSD-3-Clause, Apache-2.0,',
    'MPL-2.0 that an OR expression offers), under the copyright holder named in the package or the crate; a platform package carries',
    `the licence file of its main package. ${missing.length + optional.length} could not be resolved and are listed at the end.`,
    'This file is generated by `make licenses`',
    '(`scripts/third-party-licenses.mjs`); do not edit it by hand. Line endings are normalised to LF.',
    '',
  ];
  const body = texts.map(({ text, keys }, i) => {
    const longest = Math.max(2, ...[...text.matchAll(/`+/g)].map((m) => m[0].length));
    const fence = '`'.repeat(Math.max(3, longest + 1));
    return `## Licence text ${i + 1} of ${texts.length}\n\nUsed by ${keys.length} package${keys.length === 1 ? '' : 's'}:\n\n${keys.map((k) => `- ${k}`).join('\n')}\n\n${fence}text\n${text}\n${fence}\n`;
  });
  const none = missing.length
    ? ['## No licence text could be written (needs a decision)', '', '| Package | Version | Declared licence |', '|---|---|---|', ...missing.map((p) => `| ${p.name} | ${p.version} | ${p.licence.replaceAll('|', '\\|')} |`), '']
    : [];
  const opt = optional.length
    ? ['## Optional packages without a resolvable licence', '', '| Package | Version | Declared licence |', '|---|---|---|', ...optional.map((p) => `| ${p.name} | ${p.version} | ${p.licence.replaceAll('|', '\\|')} |`), '']
    : [];
  return [...head, ...body, ...none, ...opt].join('\n');
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  for (const dir of CARGO_DIRS) execFileSync('cargo', ['fetch', '--locked'], { cwd: join(ROOT, dir), stdio: 'inherit' });
  const text = licenceFile(collect());
  if (process.argv.includes('--check')) {
    let current = '';
    try { current = readFileSync(OUT, 'utf8'); } catch { /* missing counts as out of date */ }
    if (current !== text) { console.error('third-party-licenses: THIRD-PARTY-LICENSES.md is out of date; run `make licenses`.'); process.exit(1); }
    console.log('third-party-licenses: up to date');
  } else {
    writeFileSync(OUT, text);
    console.log(`third-party-licenses: wrote ${OUT}`);
  }
}
