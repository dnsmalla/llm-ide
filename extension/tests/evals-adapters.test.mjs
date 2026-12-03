// Eval adapters: each calls the real feature with a forced model, and the seed cases are satisfiable.
// Every model call is a fake runClaude; nothing touches a provider or the network.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

process.env.LLMIDE_JWT_SECRET = 'a'.repeat(48);
process.env.LLMIDE_VAULT_KEY = 'b'.repeat(48);
process.env.NODE_ENV = 'test';

const { loadCases } = await import('../evals/cases.mjs');
const { runEval } = await import('../evals/run.mjs');
const { makeAdapters, FAMILIES } = await import('../evals/adapters.mjs');

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CASES_DIR = path.join(__dirname, '..', 'evals', 'cases');
const USER = 'eval-test-user';
const FORCED = 'forced-test-model';

// Canned JSON answer per seed case, matched by a distinctive string in the prompt.
const TODO = (title, detail = 'follow up', due = null) => ({ title, detail, due, priority: 'med' });
const EMAIL_NO = (category) => ({ category, noteWorthy: false, summary: '', todos: [] });
const SUMMARY = (over) => ({
  gist: 'Team check-in.', tldr: ['Point one', 'Point two'], full: '## Summary\nNotes.',
  actions: [], decisions: [], blockers: [], ...over,
});
const CANNED = [
  { needle: 'one-time passcode is 418293', answer: EMAIL_NO('otp') },
  { needle: 'Receipt for your order #88213', answer: EMAIL_NO('receipt') },
  { needle: 'Flash sale', answer: EMAIL_NO('marketing') },
  { needle: 'Q3 budget draft by Friday', answer: {
    category: 'action_request', noteWorthy: true, summary: 'Review the Q3 budget draft by Friday.',
    todos: [TODO('Review the Q3 budget draft', 'Send comments by Friday', '2026-11-27')],
  } },
  { needle: 'Dinner Saturday?', answer: {
    category: 'personal', noteWorthy: true, summary: 'Dinner invite for Saturday.', todos: [TODO('Reply about Saturday dinner')],
  } },
  { needle: 'Design sync, Tue Dec 8', answer: { category: 'meeting', noteWorthy: true, summary: 'Design sync on Dec 8.', todos: [] } },
  { needle: 'rotate the staging API keys', answer: {
    category: 'action_request', noteWorthy: true, summary: 'Rotate the staging keys before the release.',
    todos: [TODO('Rotate the staging API keys', 'Blocks the deploy', null)],
  } },
  { needle: 'Daily digest bot', answer: { category: 'noise', noteWorthy: false, summary: '', todos: [] } },
  { needle: 'payment step moves before', answer: {
    category: 'design', noteWorthy: true, summary: 'Payment step moves before the address form.', todos: [],
  } },
  { needle: 'We decided to ship on the 12th', answer: SUMMARY({
    gist: 'Release go-live is set for the 12th.', tldr: ['Beta is stable', 'Rollback is a feature flag', 'Ship on the 12th'],
    actions: [{ owner: 'Marco', text: 'Submit to the store on the 10th', due: 'the 10th' }],
    decisions: [{ text: 'Ship on the 12th' }],
  }) },
  { needle: 'Let\'s go through the documentation backlog', answer: SUMMARY({
    gist: 'Docs backlog review.', actions: [{ owner: 'Alice', text: 'Update the API reference docs', due: 'Monday' }],
  }) },
  { needle: 'blocked on the vendor sandbox', answer: SUMMARY({
    gist: 'Import feature blocked on a vendor key.', blockers: [{ text: 'Waiting on the vendor sandbox API key' }],
  }) },
  { needle: 'Q4計画書', answer: {
    category: 'work', noteWorthy: true, summary: 'Review the Q4 plan and reply by December 2.',
    todos: [TODO('Review the Q4 plan and reply', 'Reply by 2026-12-02', '2026-12-02')],
  } },
  { needle: 'This week in data engineering', answer: EMAIL_NO('newsletter') },
  { needle: 'order #55102 has shipped', answer: EMAIL_NO('notification') },
  { needle: 'Decision: we keep the annual plan', answer: {
    category: 'decision', noteWorthy: true, summary: 'Annual plan stays at 10 percent off.', todos: [],
  } },
  { needle: 'great photo from the team lunch', answer: { category: 'chatter', noteWorthy: false, summary: '', todos: [] } },
  { needle: 'We agreed to approve two engineering hires', answer: SUMMARY({
    gist: 'Hiring budget approved for two engineering hires.',
    actions: [{ owner: 'Erin', text: 'Send the revised plan to finance', due: 'December 18' }],
    decisions: [{ text: 'Approve the hiring budget' }],
  }) },
  { needle: 'Yesterday I finished the login page', answer: SUMMARY({ gist: 'Login page done, invoice export in progress.' }) },
  { needle: 'Sort out the thing', answer: { risks: [{ idx: 0, risk: 'high', reason: 'No owner and no estimate on a vague task.' }] } },
  { needle: 'Update the README install section', answer: { risks: [{ idx: 0, risk: 'low', reason: 'Small docs change with an owner and estimate.' }] } },
  { needle: 'Switch checkout to the new billing API', answer: { risks: [
    { idx: 0, risk: 'high', reason: 'Billing migration with no owner or estimate.' },
    { idx: 1, risk: 'med', reason: 'Depends on the high-risk billing migration.' },
  ] } },
];

function fakeRunClaude(calls = []) {
  return async (prompt, opts = {}) => {
    calls.push({ prompt, opts });
    const hit = CANNED.find((c) => prompt.includes(c.needle));
    if (!hit) throw new Error(`no canned answer for prompt: ${prompt.slice(0, 80)}`);
    return JSON.stringify(hit.answer);
  };
}

test('FAMILIES matches the adapter keys in order', () => {
  assert.deepEqual(Object.keys(makeAdapters({ runClaude: fakeRunClaude(), userId: USER })), FAMILIES);
});

test('each adapter returns the feature output with the normal shape', async () => {
  const adapters = makeAdapters({ runClaude: fakeRunClaude(), userId: USER });
  const email = await adapters['email-classify'](
    { from: 'a@b.test', date: '2026-11-20', subject: 'Your one-time passcode', body: 'Your one-time passcode is 418293.' },
    { model: FORCED },
  );
  assert.equal(email.category, 'otp');
  assert.equal(email.noteWorthy, false);
  assert.deepEqual(email.todos, []);

  const connector = await adapters['connector-classify'](
    { source: 'slack', title: 't', date: '2026-11-24', text: 'please rotate the staging API keys before Wednesday' },
    { model: FORCED },
  );
  assert.equal(connector.category, 'action_request');
  assert.equal(connector.todos[0].title, 'Rotate the staging API keys');

  const summary = await adapters.summarize(
    { transcript: 'Ana: Let\'s go through the documentation backlog.', title: 'Docs', language: 'en' },
    { model: FORCED },
  );
  assert.equal(summary.gist, 'Docs backlog review.');
  assert.equal(summary.actions[0].owner, 'Alice');
});

test('the forced model reaches runClaude; provider, routeFallback, signal and userId are set by the adapter', async () => {
  const calls = [];
  const adapters = makeAdapters({ runClaude: fakeRunClaude(calls), userId: USER });
  const ac = new AbortController();
  await adapters.summarize(
    { transcript: 'Ana: Let\'s go through the documentation backlog.', title: 'Docs', language: 'en' },
    { model: FORCED, signal: ac.signal },
  );
  assert.ok(calls.length >= 1);
  for (const { opts } of calls) {
    assert.equal(opts.model, FORCED, 'forced model must win over the feature default');
    assert.equal(opts.provider, undefined);
    assert.equal(opts.routeFallback, undefined);
    assert.equal(opts.signal, ac.signal);
    assert.equal(opts.userId, USER);
    assert.equal(typeof opts.onModel, 'function', 'the feature still gets onModel');
  }
});

test('runEval over the small seed set: every case passes with the canned answers', async () => {
  const cases = loadCases(CASES_DIR, { set: 'small' });
  assert.ok(cases.length >= 10, 'seed set should be non-trivial');
  const run = await runEval({ cases, adapters: makeAdapters({ runClaude: fakeRunClaude(), userId: USER }), model: FORCED });
  const failed = run.results.filter((r) => !r.passed).map((r) => `${r.id}: ${r.error ?? r.checks.filter((c) => !c.pass).map((c) => c.detail).join(' | ')}`);
  assert.deepEqual(failed, []);
  assert.equal(run.totals.passRate, 1);
});

test('runEval over the full seed set: every case passes too (full adds the calendar and blocker cases)', async () => {
  const cases = loadCases(CASES_DIR, { set: 'full' });
  assert.ok(cases.length > loadCases(CASES_DIR, { set: 'small' }).length);
  const run = await runEval({ cases, adapters: makeAdapters({ runClaude: fakeRunClaude(), userId: USER }), model: FORCED });
  const failed = run.results.filter((r) => !r.passed).map((r) => r.id);
  assert.deepEqual(failed, []);
});
