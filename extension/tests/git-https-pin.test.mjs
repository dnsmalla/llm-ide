import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { httpsPinArgs } from '../core/git-https-pin.mjs';

test('httpsPinArgs pins a plain https origin to itself and nothing else', () => {
  assert.deepEqual(httpsPinArgs('https://github.com/o/r.git'), ['-c', 'url.https://github.com/o/r.git.insteadOf=https://github.com/o/r.git']);
  assert.deepEqual(httpsPinArgs('https://gitlab.com/g/sub/p'), ['-c', 'url.https://gitlab.com/g/sub/p.insteadOf=https://gitlab.com/g/sub/p']);
  assert.deepEqual(httpsPinArgs('git@github.com:o/r.git'), [], 'an SSH origin needs no pin');
  assert.deepEqual(httpsPinArgs('http://example.com/r.git'), [], 'plain http is not pinned');
  assert.deepEqual(httpsPinArgs(''), []);
  assert.deepEqual(httpsPinArgs(undefined), []);
  assert.deepEqual(httpsPinArgs('https://github.com/o/r.git\nx'), [], 'a control character is refused');
  assert.deepEqual(httpsPinArgs('https://github.com/o/my repo'), [], 'a space is refused');
});

test('the pin keeps an https origin on https under a user rule that sends https to SSH', () => {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'llmide-https-pin-')));
  try {
    fs.mkdirSync(path.join(home, '.config'));
    fs.writeFileSync(path.join(home, '.gitconfig'), '[url "git@github.com:"]\n\tinsteadOf = https://github.com/\n');
    const env = { ...process.env, HOME: home, XDG_CONFIG_HOME: path.join(home, '.config') };
    delete env.GIT_CONFIG_GLOBAL;
    const repo = path.join(home, 'repo');
    fs.mkdirSync(repo);
    const origin = 'https://github.com/o/r.git';
    execFileSync('git', ['init', '-q'], { cwd: repo, env });
    execFileSync('git', ['remote', 'add', 'origin', origin], { cwd: repo, env });
    const getUrl = (pin) => execFileSync('git', [...pin, 'ls-remote', '--get-url', 'origin'], { cwd: repo, env, encoding: 'utf8' }).trim();
    assert.equal(getUrl([]), 'git@github.com:o/r.git', 'without the pin the user rule rewrites the URL');
    assert.equal(getUrl(httpsPinArgs(origin)), origin, 'with the pin the URL stays https');
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});
