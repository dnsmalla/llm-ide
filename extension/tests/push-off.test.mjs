// Settings → Repositories "Push" switch: the pref, the shell-command detector and the refusal text.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

process.env.LLMIDE_JWT_SECRET = 'a'.repeat(48);
process.env.LLMIDE_VAULT_KEY = 'b'.repeat(48);
process.env.NODE_ENV = 'test';
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'push-off-'));
process.env.LLMIDE_DB_PATH = path.join(tmp, 'push-off.db');

const { isGitPushCommand, pushOffMessage } = await import('../core/git-push-command.mjs');
const { setUserPrefs, getUserPrefs, pushOffProviders } = await import('../kb/user.mjs');
const { registerUser } = await import('../server/users.mjs');
const { getDb } = await import('../kb/db.mjs');

test('detects git push in the shapes an agent writes', () => {
  for (const cmd of [
    'git push',
    'git push origin main',
    'git push -u origin feature/x',
    'cd repo && git push',
    'git -C /tmp/repo push',
    'git -c http.extraHeader=x push --force',
    'bash -c "git add . && git commit -m x && git push"',
    "sh -c 'git push'",
    '/usr/bin/git push',
    'git status; git push\n',
    'GIT_TRACE=1 git push',
    'git -C "my repo" push',
    'git -c "http.extraHeader=A: b" push',
    "bash -lc 'cd \"a b\" && git push'",
    'eval "git push"',
    'git p""ush',
    '(git push)',
    'git "push" origin',
    'git -C x "push"',
    '"git" push',
    'bash --norc -c "git push"',
  ]) assert.equal(isGitPushCommand(cmd), true, cmd);
});

test('leaves other git commands and look-alikes alone', () => {
  for (const cmd of [
    'git status',
    'git stash push -m wip',
    'git log --grep push',
    'git commit -m "push later"',
    'npm run push',
    'gitpush',
    'docker push image',
    'git commit -m "fix git push retry"',
    "echo 'git push' > notes.txt",
    '',
  ]) assert.equal(isGitPushCommand(cmd), false, cmd);
  assert.equal(isGitPushCommand(undefined), false);
});

test('pushOff pref keeps only known providers and clears when empty', () => {
  const { id } = registerUser(getDb(), { email: 'push@example.com', password: 'pw-12345678', displayName: 'P' });
  assert.deepEqual(pushOffProviders(id), [], 'unset means push is on');
  setUserPrefs(id, { pushOff: ['gitlab', 'bitbucket', 'gitlab'] });
  assert.deepEqual(pushOffProviders(id), ['gitlab']);
  setUserPrefs(id, { pushOff: 'gitlab' });
  assert.deepEqual(pushOffProviders(id), ['gitlab'], 'a bad type leaves the value');
  setUserPrefs(id, { pushOff: [] });
  assert.equal(getUserPrefs(id).pushOff, undefined);
  assert.deepEqual(pushOffProviders(id), []);
});

test('an unreadable setting refuses rather than allows', () => {
  assert.deepEqual(pushOffProviders(''), ['github', 'gitlab']);
});

test('the refusal names only the providers that apply', () => {
  assert.equal(pushOffMessage([]), null);
  assert.equal(pushOffMessage(['gitlab'], 'github'), null);
  assert.match(pushOffMessage(['gitlab'], 'gitlab'), /GitLab in Settings → Repositories/);
  assert.match(pushOffMessage(['github', 'gitlab']), /GitHub and GitLab/);
});

test('the Host API terminal commands apply the Push switch, like git.push', () => {
  const src = fs.readFileSync(new URL('../routes/host-api/gateway.mjs', import.meta.url), 'utf8');
  const body = (name) => src.slice(src.indexOf(`case '${name}': {`), src.indexOf('case ', src.indexOf(`case '${name}': {`) + 10));
  assert.match(body('terminal.exec'), /isGitPushCommand\(p\.argv\.map\(String\)\.join\(' '\)\)[\s\S]*pushOffMessage\(pushOffProviders\(userId\)\)/);
  assert.match(body('terminal.shell'), /isGitPushCommand\(p\.command\)[\s\S]*pushOffMessage\(pushOffProviders\(userId\)\)/);
  assert.match(body('git.push'), /pushOffMessage\(pushOffProviders\(userId\)\)/);
});
