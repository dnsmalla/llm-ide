import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { validGitPluginUrl, validGitPluginRef } from '../plugins/git-install.mjs';

test('git plugin URLs: public https/scp only, no credentials, query, local or private hosts', () => {
  for (const ok of ['https://github.com/owner/repo', 'https://gitlab.com/a/b.git', 'git@github.com:owner/repo.git']) {
    assert.equal(validGitPluginUrl(ok), true, ok);
  }
  for (const bad of ['http://github.com/a/b', 'https://user:pass@github.com/a/b', 'https://github.com/a/b?x=1', 'https://127.0.0.1/a/b', 'https://localhost/a', 'git@localhost:a/b', 'git@192.168.1.2:a/b', 'not a url', '']) {
    assert.equal(validGitPluginUrl(bad), false, bad);
  }
});

test('git plugin refs: safe branch/tag names only', () => {
  assert.equal(validGitPluginRef('main'), true);
  assert.equal(validGitPluginRef('v1.2.3'), true);
  assert.equal(validGitPluginRef('feature/x'), true);
  assert.equal(validGitPluginRef(null), true);
  for (const bad of ['--upload-pack=evil', 'a b', '..', 'a;b']) assert.equal(validGitPluginRef(bad), false, bad);
});

test('the clone never sees the core\'s secrets', async () => {
  const { clonePluginZip } = await import('../plugins/git-install.mjs');
  process.env.LLMIDE_JWT_SECRET = 'jwt-secret-value';
  process.env.LLMIDE_VAULT_KEY = 'vault-key-value';
  let seen = null;
  const runCommand = async (cmd, args, opts) => { if (cmd === 'git' && args.includes('clone')) { seen = opts.env; throw new Error('stop after the clone call'); } return { stdout: '' }; };
  await assert.rejects(clonePluginZip({ url: 'https://github.com/owner/repo', ref: null, runCommand }));
  assert.ok(seen, 'the clone was attempted');
  assert.equal(seen.GIT_TERMINAL_PROMPT, '0');
  assert.ok(!Object.keys(seen).some((k) => k.startsWith('LLMIDE_')), 'no LLMIDE_* variable reaches git');
  assert.ok(seen.PATH, 'git still gets PATH');
});

test('the clone never runs git-lfs for the plugin repository', async () => {
  const { clonePluginZip } = await import('../plugins/git-install.mjs');
  let cloneCall = null;
  const runCommand = async (cmd, args, opts) => {
    if (cmd === 'git' && args.includes('clone')) { cloneCall = { args, env: opts.env }; throw new Error('stop after the clone call'); }
    return { stdout: '' };
  };
  await assert.rejects(clonePluginZip({ url: 'https://github.com/owner/repo', ref: null, runCommand }));
  assert.ok(cloneCall, 'the clone was attempted');
  const cloneAt = cloneCall.args.indexOf('clone');
  const before = cloneCall.args.slice(0, cloneAt);
  for (const opt of ['filter.lfs.smudge=', 'filter.lfs.process=', 'filter.lfs.required=false']) {
    assert.ok(before.includes(`${opt}`), `${opt} comes before clone: ${cloneCall.args.join(' ')}`);
  }
  assert.equal(cloneCall.env.GIT_LFS_SKIP_SMUDGE, '1');
});

test('the clone is zipped with -y so a symbolic link is never followed', async () => {
  const { clonePluginZip } = await import('../plugins/git-install.mjs');
  let zipArgs = null;
  const runCommand = async (cmd, args) => {
    if (cmd === 'zip') { zipArgs = args; throw new Error('stop after the zip call'); }
    if (cmd === 'git' && args[0] === 'rev-parse') return { stdout: `${'a'.repeat(40)}\n` };
    return { stdout: '' };
  };
  await assert.rejects(clonePluginZip({ url: 'https://github.com/owner/repo', ref: null, runCommand }));
  assert.ok(zipArgs, 'zip was attempted');
  assert.ok(zipArgs.includes('-y'), `zip argv must include -y: ${zipArgs.join(' ')}`);
});

const hasZip = spawnSync('sh', ['-c', 'command -v zip && command -v unzip'], { stdio: 'ignore' }).status === 0;
test('a real zip keeps a symbolic link as a link entry', { skip: !hasZip && 'zip or unzip is not installed' }, async () => {
  const { ZIP_ARGS } = await import('../plugins/git-install.mjs');
  const root = mkdtempSync(join(tmpdir(), 'llmide-zip-link-'));
  try {
    writeFileSync(join(root, 'secret.txt'), 'outside the repo');
    mkdirSync(join(root, 'repo'));
    symlinkSync('../secret.txt', join(root, 'repo', 'link.txt'));
    const zipPath = join(root, 'plugin.zip');
    const made = spawnSync('zip', ZIP_ARGS(zipPath), { cwd: join(root, 'repo'), encoding: 'utf8' });
    assert.equal(made.status, 0, made.stderr);
    const listing = spawnSync('unzip', ['-Z', zipPath], { encoding: 'utf8' }).stdout;
    const line = listing.split('\n').find((l) => l.endsWith(' link.txt'));
    assert.ok(line, `link.txt is in the archive: ${listing}`);
    assert.ok(line.startsWith('l'), `link.txt is a link entry: ${line}`);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
