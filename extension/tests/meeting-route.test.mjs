import { test } from 'node:test';
import assert from 'node:assert/strict';
import { routeQuestion } from '../agents/meeting-route.mjs';

const all = [
  { speaker: 'Docs agent', area: 'docs' },
  { speaker: 'Code agent', area: 'code' },
  { speaker: 'Graph agent', area: 'graph' },
  { speaker: 'Self-Heal agent', area: 'selfHeal' },
  { speaker: 'Tests', area: 'folder', folder: 'extension/tests' },
];
const who = (q, to = '', people = all) => routeQuestion(q, to, people)?.speaker ?? null;

test('an agent the user calls by name answers: full name, short name or @name, in any case', () => {
  assert.equal(who('Docs agent, are there dead links?'), 'Docs agent');
  assert.equal(who('@code what is not committed'), 'Code agent');
  assert.equal(who('GRAPH: are you current?'), 'Graph agent');
  assert.equal(who('self-heal, anything open?'), 'Self-Heal agent');
  assert.equal(who('Self heal agent please report'), 'Self-Heal agent');
  assert.equal(who('tests, how are you'), 'Tests');
  assert.equal(who('code and docs, who goes first?'), 'Code agent', 'the one named first');
  assert.equal(who('encode this'), null, 'a name inside another word is not a call');
  assert.equal(who('what about the docstring'), null);
});

test('a folder agent the user named like a built-in agent\'s short name is the one that name calls', () => {
  const people = [...all, { speaker: 'Docs', area: 'folder', folder: 'manual' }];
  assert.equal(who('Docs, how are you?', '', people), 'Docs');
  assert.equal(who('@docs status', '', people), 'Docs');
  assert.equal(who('Docs agent, how are you?', '', people), 'Docs agent', 'the full name still calls the built-in agent');
  assert.equal(who('status?', 'Docs', people), 'Docs');
  assert.equal(who('status?', 'Docs agent', people), 'Docs agent');
});

test('a question about one area goes to its agent; nobody is picked when it is unclear', () => {
  assert.equal(who('how many commits are not pushed?'), 'Code agent');
  assert.equal(who('any open incidents or crashes?'), 'Self-Heal agent');
  assert.equal(who('is the readme full of dead links?'), 'Docs agent');
  assert.equal(who('how many nodes?'), 'Graph agent');
  assert.equal(who('anything new in extension/tests?'), 'Tests');
  assert.equal(who('hello everyone'), null);
  assert.equal(who('are there errors in the commits?'), null, 'two areas tie');
  assert.equal(who(''), null);
});

test('an agent the user picked answers whatever the words say; one that is not in the meeting never does', () => {
  assert.equal(who('how many commits?', 'Docs agent'), 'Docs agent');
  assert.equal(who('status?', 'tests'), 'Tests');
  assert.equal(who('status?', 'Nobody'), null);
  const noGraph = all.filter((a) => a.area !== 'graph');
  assert.equal(who('graph agent, are you there?', '', noGraph), null);
  assert.equal(who('how many nodes?', '', noGraph), null);
});
