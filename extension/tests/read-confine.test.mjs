// v2 chat auto-allows Read/Glob/Grep, so read-confine.mjs keeps them inside the turn's roots and off secret files,
// and the bash gate asks before an auto-safe read of a path outside the trusted roots.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  LOOP_GREP_SECRET_EXCLUSIONS, readConfineHook, readToolRefusal, withReadConfine, withSecretExclusions,
} from '../llm_agent/sdk/read-confine.mjs';
import { runBashGate } from '../llm_agent/tools/gates.mjs';

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'read-confine-')));
const outside = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'read-confine-out-')));
fs.writeFileSync(path.join(root, 'a.txt'), 'a');
fs.writeFileSync(path.join(outside, 'secret.txt'), 's');

test('Read inside the roots runs; outside, or a secret file inside, is refused', () => {
  assert.equal(readToolRefusal('Read', { file_path: path.join(root, 'a.txt') }, [root]), null);
  assert.match(readToolRefusal('Read', { file_path: path.join(outside, 'secret.txt') }, [root]), /outside/);
  assert.match(readToolRefusal('Read', { file_path: path.join(root, '.env') }, [root]), /refused/);
  assert.match(readToolRefusal('Read', { file_path: path.join(root, 'a.txt') }, []), /refused/, 'no roots: nothing to read');
});

test('Glob/Grep need a search root inside and a pattern that stays in and names no secret', () => {
  assert.equal(readToolRefusal('Grep', { path: root, pattern: 'x' }, [root]), null);
  assert.match(readToolRefusal('Grep', { path: outside, pattern: 'x' }, [root]), /outside/);
  assert.match(readToolRefusal('Glob', { pattern: '../**/*' }, [root]), /reaches outside/);
  assert.match(readToolRefusal('Glob', { pattern: '**/.env*' }, [root]), /secret/);
  assert.equal(readToolRefusal('WebFetch', { url: 'https://x' }, [root]), null, 'other tools are not judged here');
});

test('the hook denies a refused read and adds the secret exclusions to a Grep', async () => {
  const [run] = readConfineHook([root]).hooks;
  const denied = await run({ tool_name: 'Read', tool_input: { file_path: path.join(outside, 'secret.txt') } });
  assert.equal(denied.hookSpecificOutput.permissionDecision, 'deny');
  const grep = await run({ tool_name: 'Grep', tool_input: { path: root, pattern: 'x' } });
  assert.match(grep.hookSpecificOutput.updatedInput.glob, /!\*\*\//);
  assert.deepEqual(await run({ tool_name: 'Read', tool_input: { file_path: path.join(root, 'a.txt') } }), {});
  const hooks = withReadConfine({ PreToolUse: [{ matcher: 'Bash', hooks: [] }] }, [root]);
  assert.equal(hooks.PreToolUse[0].matcher, 'Read|Glob|Grep', 'the confinement runs first');
  assert.equal(hooks.PreToolUse.length, 2);
});

test('an auto-safe shell read of a path outside the trusted roots asks first', () => {
  assert.equal(runBashGate(`cat ${path.join(root, 'a.txt')}`, root, { trustedRoots: [root] }), 'auto');
  assert.equal(runBashGate(`cat ${path.join(outside, 'secret.txt')}`, root, { trustedRoots: [root] }), 'prompt');
  assert.equal(runBashGate('cat ../x', root, { trustedRoots: [root] }), 'prompt');
  assert.equal(runBashGate('ls -la', root, { trustedRoots: [root] }), 'auto', 'flags and plain names are not paths');
});

test('credential and state files are refused for Read, Glob and Grep, in any letter case', () => {
  const names = ['.git-credentials', '.pypirc', 'credentials.json', 'credentials.toml', 'AuthKey_ABC.p8',
    'terraform.tfstate', 'terraform.tfstate.backup', '.npmrc', '.netrc'];
  for (const name of names) {
    assert.match(readToolRefusal('Read', { file_path: path.join(root, name) }, [root]), /refused/, name);
    assert.match(readToolRefusal('Read', { file_path: path.join(root, name.toUpperCase()) }, [root]), /refused/, name);
    assert.match(readToolRefusal('Glob', { pattern: `**/${name}` }, [root]), /secret/, name);
  }
  assert.match(readToolRefusal('Grep', { path: root, glob: '**/*.p8' }, [root]), /secret/);
  assert.equal(readToolRefusal('Read', { file_path: path.join(root, 'credentials.md') }, [root]), null, 'only exact names');
});

test('a Grep carries the new credential exclusions in ripgrep form', () => {
  const globs = withSecretExclusions({ glob: '' }).glob.split(' ');
  assert.ok(globs.includes('!**/.[gG][iI][tT]-[cC][rR][eE][dD][eE][nN][tT][iI][aA][lL][sS]'));
  assert.ok(globs.includes('!**/.[pP][yY][pP][iI][rR][cC]'));
  assert.ok(globs.includes('!**/[tT][eE][rR][rR][aA][fF][oO][rR][mM].[tT][fF][sS][tT][aA][tT][eE].[bB][aA][cC][kK][uU][pP]'));
  assert.ok(globs.includes('!**/*.[pP]8'));
});

// A bare `credentials` exclusion is a directory glob in ripgrep, so it would hide whole Go/Java/Rails
// `credentials/` packages from Grep. Only the secret file names may be excluded.
test('a Go-style credentials/ package stays searchable; credentials.json stays excluded', async () => {
  const pkgDir = path.join(root, 'pkg', 'credentials');
  fs.mkdirSync(pkgDir, { recursive: true });
  fs.writeFileSync(path.join(pkgDir, 'a.go'), 'package credentials\n');
  assert.equal(readToolRefusal('Grep', { path: pkgDir, pattern: 'package' }, [root]), null);
  assert.equal(readToolRefusal('Glob', { pattern: 'pkg/credentials/*.go' }, [root]), null);
  assert.equal(readToolRefusal('Read', { file_path: path.join(pkgDir, 'a.go') }, [root]), null);
  const bareCredentials = '/[cC][rR][eE][dD][eE][nN][tT][iI][aA][lL][sS]';
  assert.ok(!LOOP_GREP_SECRET_EXCLUSIONS.some((g) => g.endsWith(bareCredentials)), 'a bare credentials glob hides directories');
  assert.ok(LOOP_GREP_SECRET_EXCLUSIONS.some((g) => g.endsWith('[jJ][sS][oO][nN]') && g.includes('[cC][rR][eE][dD]')));
  assert.ok(LOOP_GREP_SECRET_EXCLUSIONS.some((g) => g.endsWith('[tT][oO][mM][lL]') && g.includes('[cC][rR][eE][dD]')));
  const [run] = readConfineHook([root]).hooks;
  const grep = await run({ tool_name: 'Grep', tool_input: { path: pkgDir, pattern: 'package' } });
  assert.doesNotMatch(grep.hookSpecificOutput.updatedInput.glob, /(^|\s)!\*\*\/credentials(\s|$)/);
  assert.match(readToolRefusal('Read', { file_path: path.join(root, 'credentials.json') }, [root]), /refused/);
});

test('broad globs stay allowed (names are listed by design; contents are what is denied), CLI token paths are refused', () => {
  for (const pattern of ['**/gh/hosts.yml', '**/.config/gh/*', '**/.azure/**']) {
    assert.match(readToolRefusal('Glob', { pattern }, [root]) ?? '', /secret/, pattern);
  }
  for (const pattern of ['src/**/*.ts', '*.md', '**/*', '**/*.json', '**/*.toml', '**/.*', '**/*rc', 'credentials/**/*.js']) {
    assert.equal(readToolRefusal('Glob', { pattern }, [root]), null, pattern);
  }
});

test('CLI token folders are denied to Read and excluded from Grep', () => {
  assert.match(readToolRefusal('Read', { file_path: path.join(root, '.config', 'gh', 'hosts.yml') }, [root]), /refused/);
  assert.match(readToolRefusal('Read', { file_path: path.join(root, '.azure', 'x') }, [root]), /refused/);
  assert.equal(readToolRefusal('Read', { file_path: path.join(root, 'credentials', 'a.js') }, [root]), null);
  assert.ok(LOOP_GREP_SECRET_EXCLUSIONS.includes('!**/gh/hosts.yml'));
  // gh on Windows: %AppData%\GitHub CLI\hosts.yml, any case.
  assert.match(readToolRefusal('Read', { file_path: path.join(root, 'AppData', 'Roaming', 'GitHub CLI', 'hosts.yml') }, [root]), /refused/);
  assert.match(readToolRefusal('Read', { file_path: path.join(root, 'github cli', 'config.yml') }, [root]), /refused/);
  assert.ok(LOOP_GREP_SECRET_EXCLUSIONS.some((g) => g.includes('[bB]?[cC][lL][iI]/**')));
  // Grep's glob is space-separated: a space would split an exclusion into a positive glob.
  assert.ok(LOOP_GREP_SECRET_EXCLUSIONS.every((g) => !/\s/.test(g)));
});
