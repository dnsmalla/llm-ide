import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { collect } from './third-party-notices.mjs';
import { electLicence, licenceFile, packageLicenceText } from './third-party-licenses.mjs';

// A fake tree: extension/node_modules/{a,b,c,d} and one crate g-1.0.0 under cargo/. a (CRLF) and b (LF) and g share
// one text; c has another; d has no licence file.
function fakeTree() {
  const root = mkdtempSync(join(tmpdir(), 'third-party-licenses-'));
  const put = (rel, body) => { mkdirSync(join(root, rel, '..'), { recursive: true }); writeFileSync(join(root, rel), body); };
  put('extension/node_modules/a/LICENSE', 'MIT text\r\nline two\r\n');
  put('extension/node_modules/b/LICENSE', 'MIT text\nline two\n');
  put('extension/node_modules/c/LICENSE.md', 'Other text\n');
  put('extension/node_modules/d/package.json', '{}');
  put('cargo/g-1.0.0/LICENSE-MIT', 'MIT text\nline two\n');
  put('cargo/g-1.0.0/Cargo.toml', '');
  const lock = { packages: {
    'node_modules/a': { version: '1.0.0', license: 'MIT' },
    'node_modules/b': { version: '2.0.0', license: 'MIT' },
    'node_modules/c': { version: '1.0.0', license: 'Apache-2.0' },
    'node_modules/d': { version: '1.0.0', license: 'ISC' },
  } };
  const metadata = { packages: [{ name: 'g', version: '1.0.0', license: 'MIT', source: 'registry+x', manifest_path: join(root, 'cargo/g-1.0.0/Cargo.toml') }] };
  const sections = collect({
    root,
    readLock: (file) => (file.includes(join('extension', 'package-lock.json')) ? lock : { packages: {} }),
    cargoMetadata: () => metadata,
  });
  return { root, sections, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

test('identical texts merge: CRLF and LF copies are written once, under every package that carries them', () => {
  const t = fakeTree();
  try {
    const text = licenceFile(t.sections);
    assert.equal(text.match(/^## Licence text /gm).length, 3);
    assert.match(text, /Used by 3 packages:\n\n- a@1\.0\.0\n- b@2\.0\.0\n- g@1\.0\.0\n/);
    assert.match(text, /Used by 1 package:\n\n- c@1\.0\.0\n/);
    assert.equal(text.includes('\r'), false);
    assert.equal(text.split('MIT text').length - 1, 1);
  } finally { t.cleanup(); }
});

test('the order is deterministic: same inputs give the same text, whatever the section order', () => {
  const t = fakeTree();
  try {
    const a = licenceFile(t.sections);
    assert.equal(a, licenceFile(t.sections));
    assert.equal(a, licenceFile([...t.sections].reverse()));
    assert.ok(a.indexOf('## Licence text 1 of 3') < a.indexOf('## Licence text 2 of 3'));
  } finally { t.cleanup(); }
});

test('a package with no licence file gets the standard text of its declared licence under its copyright line', () => {
  const t = fakeTree();
  try {
    writeFileSync(join(t.root, 'extension/node_modules/d/package.json'), '{"author":"Dee Dee <d@example.com>"}');
    const text = licenceFile(t.sections);
    assert.match(text, /Copyright \(c\) Dee Dee <d@example\.com>\n\nPermission to use, copy, modify, and\/or distribute/);
    assert.match(text, /- d@1\.0\.0\n/);
    assert.equal(text.includes('## No licence text could be written'), false);
    assert.equal(packageLicenceText(join(t.root, 'extension/node_modules/d')), null);
  } finally { t.cleanup(); }
});

test('electLicence takes the first writable option of an OR expression and nothing for copyleft-only or unknown ids', () => {
  assert.equal(electLicence('MIT OR Apache-2.0'), 'MIT');
  assert.equal(electLicence('Apache-2.0/MIT'), 'MIT');
  assert.equal(electLicence('Zlib OR Apache-2.0 OR MIT'), 'MIT');
  assert.equal(electLicence('Apache-2.0 WITH LLVM-exception OR Apache-2.0'), 'Apache-2.0');
  assert.equal(electLicence('MPL-2.0'), 'MPL-2.0');
  assert.equal(electLicence('LGPL-2.1-or-later'), null);
  assert.equal(electLicence('SEE LICENSE IN LICENSE.md'), null);
  assert.equal(electLicence('not declared'), null);
});

test('an optional package is never read from disk, so the file is the same where it is installed and where not', () => {
  const t = fakeTree();
  try {
    const opt = (sections) => sections.map((s) => ({ ...s, entries: s.entries.map((e) => (e.name === 'c' ? { ...e, optional: true } : e)) }));
    const text = licenceFile(opt(t.sections));
    assert.equal(text.includes('Other text'), false, "c's text is on disk here, but c is optional");
    assert.match(text, /Copyright \(c\) the authors of c\n\s+Apache License/, 'written from the standard text instead');
    assert.match(text, /- c@1\.0\.0\n/);
    rmSync(join(t.root, 'extension/node_modules/c'), { recursive: true });
    assert.equal(licenceFile(opt(t.sections)), text, 'not installed: the same file');
  } finally { t.cleanup(); }
});
