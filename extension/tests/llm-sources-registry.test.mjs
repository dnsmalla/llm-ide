import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { slugifyId, SLUG_RE } from '../core/values.mjs';

process.env.LLMIDE_JWT_SECRET = 'a'.repeat(48);
process.env.LLMIDE_VAULT_KEY  = 'b'.repeat(48);
process.env.NODE_ENV = 'test';

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ss-reg-'));
process.env.LLMIDE_PLUGIN_DIR = path.join(tmpRoot, 'plugins');
// A fake "builtin" skills repo so seeding resolves without the real submodule.
const fakeRepo = path.join(tmpRoot, 'fake-skills');
fs.mkdirSync(path.join(fakeRepo, 'skills', 'demo'), { recursive: true });
fs.writeFileSync(path.join(fakeRepo, 'registry.yaml'), 'registryVersion: "3.0.0"\n');
fs.writeFileSync(path.join(fakeRepo, 'skills', 'demo', 'SKILL.md'),
  '---\nname: demo\ndescription: d\n---\n\n# demo\n');
process.env.SKILLS_REPO = fakeRepo;

const { readRegistry, writeRegistry, isValidLlmSource, seedBuiltinOnce,
  listSources, getSource, BUILTIN_ID, LEGACY_DEFAULT_SOURCES_ID, countDiscoverySkills,
  countDiscoveryAgents, listDiscoveryAgents, countDiscoveryHooks, listDiscoveryHooks,
  countDiscoveryCommands, listDiscoveryCommands, countDiscoveryTemplates, listDiscoveryTemplates,
  countDiscoveryMcpServers, listDiscoveryMcpServers,
  sourceDiscoveryDetail, invalidDiscoverySkills, findSkills, _resetSkillScanCache } =
  await import('../llm-sources/registry.mjs');
const { listEnabled } = await import('../llm-sources/state.mjs');

test('isValidLlmSource accepts registry.yaml or plugin.json+skills/', () => {
  assert.ok(isValidLlmSource(fakeRepo));
  const cp = path.join(tmpRoot, 'cp');
  fs.mkdirSync(path.join(cp, 'skills', 'x'), { recursive: true });
  fs.mkdirSync(path.join(cp, '.claude-plugin'), { recursive: true });
  fs.writeFileSync(path.join(cp, '.claude-plugin', 'plugin.json'), '{"name":"x"}');
  assert.ok(isValidLlmSource(cp));
  assert.ok(!isValidLlmSource(fs.mkdtempSync(path.join(tmpRoot, 'none-')))); // no markers
});

test('isValidLlmSource also accepts an agents/-only or hooks-manifest-only directory', () => {
  const agentsOnly = path.join(tmpRoot, 'agents-only');
  fs.mkdirSync(path.join(agentsOnly, 'agents'), { recursive: true });
  assert.ok(isValidLlmSource(agentsOnly));

  const hooksOnly = path.join(tmpRoot, 'hooks-only');
  fs.mkdirSync(path.join(hooksOnly, 'hooks'), { recursive: true });
  fs.writeFileSync(path.join(hooksOnly, 'hooks', 'hooks.json'), '{}');
  assert.ok(isValidLlmSource(hooksOnly));

  const mcpOnly = path.join(tmpRoot, 'mcp-only');
  fs.mkdirSync(mcpOnly, { recursive: true });
  fs.writeFileSync(path.join(mcpOnly, '.mcp.json'), '{}');
  assert.ok(isValidLlmSource(mcpOnly));
});

test('seedBuiltinOnce seeds exactly one entry (BUILTIN_ID), not removable', () => {
  writeRegistry([]); // start clean
  seedBuiltinOnce();
  const list = readRegistry();
  assert.equal(list.length, 1);
  assert.equal(list[0].id, BUILTIN_ID);
  assert.equal(list[0].builtin, true);
  const rm = removeSource(BUILTIN_ID);
  assert.ok(rm.error, 'builtin (.skills) must not be removable — there is no fallback copy any more');
});

test('seedBuiltinOnce adds exactly one builtin source pointing at the resolved repo', () => {
  writeRegistry([]); // start clean
  seedBuiltinOnce();
  const src = getSource(BUILTIN_ID);
  assert.ok(src, 'builtin source must exist');
  assert.equal(src.origin, 'builtin');
  assert.equal(src.builtin, true);
  assert.equal(src.location, fakeRepo);
  // Idempotent.
  seedBuiltinOnce();
  const builtins = readRegistry().filter((s) => s.id === BUILTIN_ID);
  assert.equal(builtins.length, 1);
});

test('seedBuiltinOnce drops the pre-v44 default-sources entry from a persisted registry', () => {
  // A registry file written before v44 removed default_sources: the entry
  // points at a directory that no longer exists and must not keep showing
  // up in the Library as a dead "Default Sources" row.
  writeRegistry([
    { id: LEGACY_DEFAULT_SOURCES_ID, name: 'Default Sources', origin: 'local',
      location: path.join(tmpRoot, 'gone', 'llm_default_sources'), builtin: true },
  ]);
  seedBuiltinOnce();
  assert.deepEqual(readRegistry().map((s) => s.id), [BUILTIN_ID],
    'legacy entry removed, builtin seeded in its place');
  seedBuiltinOnce(); // idempotent once clean
  assert.deepEqual(readRegistry().map((s) => s.id), [BUILTIN_ID]);
});

test('seedBuiltinOnce repairs per-user enable state itself, before dropping the legacy row', () => {
  // The state repair is folded into the seed so no seed site (boot, the list
  // route, the skill-library builder) can read a user's enabled set before it
  // is mapped — and it runs BEFORE the registry write so a pruneOrphans()
  // racing in between cannot strip the legacy id unmapped.
  fs.writeFileSync(path.join(tmpRoot, 'llm-sources-state.json'), JSON.stringify({
    __defaultsSeeded: true,
    'legacy-user': { enabled: ['default-sources'] },
  }));
  writeRegistry([
    { id: LEGACY_DEFAULT_SOURCES_ID, name: 'Default Sources', origin: 'local',
      location: path.join(tmpRoot, 'gone', 'llm_default_sources'), builtin: true },
  ]);
  seedBuiltinOnce();
  assert.deepEqual([...listEnabled('legacy-user')], [BUILTIN_ID]);
  assert.deepEqual(readRegistry().map((s) => s.id), [BUILTIN_ID]);
});

test('listSources returns the registered sources', () => {
  seedBuiltinOnce();
  const ids = listSources().map((s) => s.id);
  assert.ok(ids.includes(BUILTIN_ID));
});

test('countDiscoverySkills counts skills/ + runtime/ SKILL.md', () => {
  fs.mkdirSync(path.join(fakeRepo, 'runtime', 'rt'), { recursive: true });
  fs.writeFileSync(path.join(fakeRepo, 'runtime', 'rt', 'SKILL.md'),
    '---\nname: rt\ndescription: r\n---\n\n# rt\n');
  assert.equal(countDiscoverySkills(fakeRepo), 2);
});

test('skills are found anywhere from the repository root (a git URL is all a kit needs)', () => {
  const kit = path.join(tmpRoot, 'kit-anywhere');
  const skill = (rel, name = path.basename(rel), body = `---\nname: ${name}\ndescription: d\n---\n`) => {
    fs.mkdirSync(path.join(kit, rel), { recursive: true });
    fs.writeFileSync(path.join(kit, rel, 'SKILL.md'), body);
  };
  skill('.claude/skills/modeling');
  skill('.cursor/skills/modeling'); // the same skill shipped twice: counted once
  skill('plugins/art/skills/rigging');
  skill('top-level');
  skill('top-level/references/inner'); // inside a skill: not a skill of its own
  skill('node_modules/pkg/skills/vendored'); // dependencies are never searched
  skill('.claude/skills/director', 'director', '---\nname: director\ndescription: d\nmetadata:\n  role: a\n  role: b\n---\n');
  skill('.claude/skills/broken', 'broken', 'no frontmatter');
  const outside = path.join(tmpRoot, 'outside-skills');
  fs.mkdirSync(path.join(outside, 'leak'), { recursive: true });
  fs.writeFileSync(path.join(outside, 'leak', 'SKILL.md'), '---\nname: leak\ndescription: d\n---\n');
  fs.symlinkSync(outside, path.join(kit, 'linked')); // symbolic links are never followed
  assert.ok(isValidLlmSource(kit), 'skills alone make a kit valid');
  assert.deepEqual(findSkills(kit).map((s) => s.name).sort(), ['broken', 'director', 'modeling', 'rigging', 'top-level']);
  assert.equal(findSkills(kit).find((s) => s.name === 'modeling').dir, path.join(kit, '.claude', 'skills', 'modeling'));
  assert.equal(countDiscoverySkills(kit), 5);
  assert.deepEqual(invalidDiscoverySkills(kit), ['.claude/skills/broken/SKILL.md']);

  const single = path.join(tmpRoot, 'single-skill-repo');
  fs.mkdirSync(single, { recursive: true });
  fs.writeFileSync(path.join(single, 'SKILL.md'), '---\nname: solo\ndescription: d\n---\n');
  assert.deepEqual(findSkills(single).map((s) => s.name), ['single-skill-repo']);
});

test('countDiscoveryAgents + listDiscoveryAgents read agents/*.md frontmatter', () => {
  fs.mkdirSync(path.join(fakeRepo, 'agents'), { recursive: true });
  fs.writeFileSync(path.join(fakeRepo, 'agents', 'reviewer.md'),
    '---\nname: reviewer\ndescription: reviews code\n---\n\nbody\n');
  fs.writeFileSync(path.join(fakeRepo, 'agents', 'not-an-agent.txt'), 'ignored, not .md');
  assert.equal(countDiscoveryAgents(fakeRepo), 1);
  const agents = listDiscoveryAgents(fakeRepo);
  assert.equal(agents.length, 1);
  assert.equal(agents[0].name, 'reviewer');
  assert.equal(agents[0].description, 'reviews code');
});

test('countDiscoveryCommands + listDiscoveryCommands read commands/*.md frontmatter', () => {
  fs.mkdirSync(path.join(fakeRepo, 'commands'), { recursive: true });
  fs.writeFileSync(path.join(fakeRepo, 'commands', 'ship-it.md'),
    '---\nname: ship-it\ndescription: runs the release checklist\n---\n\nbody\n');
  fs.writeFileSync(path.join(fakeRepo, 'commands', 'not-a-command.txt'), 'ignored, not .md');
  assert.equal(countDiscoveryCommands(fakeRepo), 1);
  const commands = listDiscoveryCommands(fakeRepo);
  assert.equal(commands.length, 1);
  assert.equal(commands[0].name, 'ship-it');
  assert.equal(commands[0].description, 'runs the release checklist');
});

test('countDiscoveryTemplates + listDiscoveryTemplates read templates/*.md frontmatter', () => {
  fs.mkdirSync(path.join(fakeRepo, 'templates'), { recursive: true });
  fs.writeFileSync(path.join(fakeRepo, 'templates', 'incident-report.md'),
    '---\nname: incident-report\ndescription: post-incident template\n---\n\nbody\n');
  assert.equal(countDiscoveryTemplates(fakeRepo), 1);
  const templates = listDiscoveryTemplates(fakeRepo);
  assert.equal(templates.length, 1);
  assert.equal(templates[0].name, 'incident-report');
});

test('isValidLlmSource also accepts a commands/-only or templates/-only directory', () => {
  const commandsOnly = path.join(tmpRoot, 'commands-only');
  fs.mkdirSync(path.join(commandsOnly, 'commands'), { recursive: true });
  assert.ok(isValidLlmSource(commandsOnly));

  const templatesOnly = path.join(tmpRoot, 'templates-only');
  fs.mkdirSync(path.join(templatesOnly, 'templates'), { recursive: true });
  assert.ok(isValidLlmSource(templatesOnly));
});

test('countDiscoveryHooks + listDiscoveryHooks read the Claude-plugin hooks manifest — discovery only', () => {
  fs.mkdirSync(path.join(fakeRepo, '.claude-plugin', 'hooks'), { recursive: true });
  fs.writeFileSync(path.join(fakeRepo, '.claude-plugin', 'hooks', 'hooks.json'), JSON.stringify({
    PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'echo pre' }] }],
    SessionStart: [{ hooks: [{ type: 'command', command: 'echo start' }] }],
  }));
  assert.equal(countDiscoveryHooks(fakeRepo), 2);
  const hooks = listDiscoveryHooks(fakeRepo);
  assert.equal(hooks.length, 2);
  assert.ok(hooks.some((h) => h.event === 'PreToolUse' && h.matcher === 'Bash' && h.command === 'echo pre'));
  assert.ok(hooks.some((h) => h.event === 'SessionStart' && h.command === 'echo start'));
});

// The kit declares hooks the SETTINGS way, not the plugin way, which is why
// it reported zero hooks while shipping two (a SessionStart memory loader and
// a PreToolUse Write|Edit check). Both conventions must be read.
test('listDiscoveryHooks reads a settings.json `hooks` block, including the kit config/tool/claude layout', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'llmide-hooks-settings-'));
  fs.mkdirSync(path.join(dir, 'config', 'tool', 'claude'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'config', 'tool', 'claude', 'settings.json'), JSON.stringify({
    // A real settings.json is mostly NOT hooks — everything else must be
    // ignored rather than mistaken for an event.
    permissions: { deny: ['**/.env'] },
    env: { PYTHONPATH: '.' },
    hooks: {
      SessionStart: [{ hooks: [{ type: 'command', command: './load-memory.sh' }] }],
      PreToolUse: [{ matcher: 'Write|Edit', hooks: [{ type: 'command', command: './tier-a-check.sh' }] }],
    },
  }));
  const hooks = listDiscoveryHooks(dir);
  assert.equal(countDiscoveryHooks(dir), 2);
  assert.ok(hooks.some((h) => h.event === 'SessionStart' && h.command === './load-memory.sh'));
  assert.ok(hooks.some((h) => h.event === 'PreToolUse' && h.matcher === 'Write|Edit'));
  fs.rmSync(dir, { recursive: true, force: true });
});

test('listDiscoveryHooks unions both conventions and de-duplicates a hook declared twice', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'llmide-hooks-both-'));
  fs.mkdirSync(path.join(dir, 'hooks'), { recursive: true });
  fs.mkdirSync(path.join(dir, '.claude'), { recursive: true });
  // Same hook in the plugin manifest and in settings — counted once…
  const shared = { Stop: [{ hooks: [{ type: 'command', command: './done.sh' }] }] };
  fs.writeFileSync(path.join(dir, 'hooks', 'hooks.json'), JSON.stringify(shared));
  fs.writeFileSync(path.join(dir, '.claude', 'settings.json'), JSON.stringify({
    hooks: { ...shared, SessionEnd: [{ hooks: [{ type: 'command', command: './bye.sh' }] }] },
  }));
  // …and the settings-only hook is not lost to the plugin manifest winning.
  assert.equal(countDiscoveryHooks(dir), 2);
  const events = listDiscoveryHooks(dir).map((h) => h.event).sort();
  assert.deepEqual(events, ['SessionEnd', 'Stop']);
  fs.rmSync(dir, { recursive: true, force: true });
});

// The NAMED per-item shape ("same hierarchy as skills/commands/templates"):
// hooks/<name>/hook.json instead of one flat manifest. Still discovery-only —
// merges into the SAME output/dedup as the other two conventions.
test('listDiscoveryHooks also reads the named hooks/<name>/hook.json convention, deduped against the others', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'llmide-hooks-named-'));
  fs.mkdirSync(path.join(dir, 'hooks', 'lint-on-write'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'hooks', 'lint-on-write', 'hook.json'), JSON.stringify({
    event: 'PreToolUse', matcher: 'Write|Edit', command: './lint.sh', description: 'lints on write',
  }));
  // A flat hooks/hooks.json can coexist in the same folder (a directory entry
  // vs. a file entry under hooks/ — no collision) and a duplicate across the
  // two conventions must still count once.
  fs.writeFileSync(path.join(dir, 'hooks', 'hooks.json'), JSON.stringify({
    Stop: [{ hooks: [{ type: 'command', command: './done.sh' }] }],
    PreToolUse: [{ matcher: 'Write|Edit', hooks: [{ type: 'command', command: './lint.sh' }] }],
  }));
  const hooks = listDiscoveryHooks(dir);
  assert.equal(countDiscoveryHooks(dir), 2, 'the duplicate PreToolUse/lint.sh hook counts once');
  assert.ok(hooks.some((h) => h.event === 'Stop' && h.command === './done.sh'));
  assert.ok(hooks.some((h) => h.event === 'PreToolUse' && h.matcher === 'Write|Edit' && h.command === './lint.sh'));
  fs.rmSync(dir, { recursive: true, force: true });
});

test('listDiscoveryHooks tolerates a settings.json with no hooks block, and a malformed one', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'llmide-hooks-edge-'));
  fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({ permissions: { deny: [] } }));
  assert.deepEqual(listDiscoveryHooks(dir), []);
  fs.writeFileSync(path.join(dir, 'settings.json'), '{ not json');
  assert.deepEqual(listDiscoveryHooks(dir), []);
  // A hooks key of the wrong type must not throw either.
  fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({ hooks: 'nope' }));
  assert.deepEqual(listDiscoveryHooks(dir), []);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('countDiscoveryMcpServers + listDiscoveryMcpServers read .mcp.json — discovery only, never spawned', () => {
  fs.writeFileSync(path.join(fakeRepo, '.mcp.json'), JSON.stringify({
    mcpServers: {
      filesystem: { command: 'npx', args: ['-y', '@modelcontextprotocol/server-filesystem', '/tmp'] },
      broken: { notACommandField: true }, // must be skipped, not throw
    },
  }));
  assert.equal(countDiscoveryMcpServers(fakeRepo), 1);
  const servers = listDiscoveryMcpServers(fakeRepo);
  assert.equal(servers.length, 1);
  assert.equal(servers[0].name, 'filesystem');
  assert.equal(servers[0].command, 'npx');
  assert.deepEqual(servers[0].args, ['-y', '@modelcontextprotocol/server-filesystem', '/tmp']);
});

test('sourceDiscoveryDetail returns the skills+agents+hooks+mcpServers for a registered, installed source', () => {
  writeRegistry([]); seedBuiltinOnce(); // re-seed after writeRegistry([]) above cleared it
  const detail = sourceDiscoveryDetail(BUILTIN_ID);
  assert.ok(detail);
  // Skills were the one discoverable kind the detail endpoint never listed —
  // the Mac detail pane could show a skill COUNT but no skills, which read as
  // "update did nothing" whenever the user went looking for them.
  assert.ok(Array.isArray(detail.skills));
  // fakeRepo holds skills/demo (setup) + runtime/rt (added by the count test
  // above) — both families must be listed, and frontmatter feeds name/desc.
  assert.equal(detail.skills.length, countDiscoverySkills(fakeRepo),
    'the list must never contradict its own count');
  const demo = detail.skills.find((s) => s.name === 'demo');
  assert.ok(demo, 'skills/demo must be listed');
  assert.equal(demo.description, 'd');
  assert.ok(Array.isArray(detail.agents));
  assert.ok(Array.isArray(detail.commands));
  assert.ok(Array.isArray(detail.templates));
  assert.ok(Array.isArray(detail.hooks));
  assert.ok(Array.isArray(detail.mcpServers));
  assert.equal(sourceDiscoveryDetail('not-a-real-id'), null);
});

test('discovery readers skip an oversize manifest and cap entry count', () => {
  // Oversize manifest (>1 MB) is skipped via statSync, never parsed — guards
  // the list/discovery endpoints against a hostile admin-registered source
  // OOM'ing the single-threaded server for every tenant.
  const big = path.join(tmpRoot, `big-manifest-${process.pid}`);
  fs.mkdirSync(path.join(big, 'hooks'), { recursive: true });
  fs.writeFileSync(path.join(big, 'hooks', 'hooks.json'),
    JSON.stringify({ PreToolUse: [] }) + '\n' + 'x'.repeat(1_100_000));
  assert.equal(listDiscoveryHooks(big).length, 0, 'oversize manifest is skipped');

  // Many-entry manifest is capped at MAX_DISCOVERY_ENTRIES, not iterated fully.
  const many = path.join(tmpRoot, `many-hooks-${process.pid}`);
  fs.mkdirSync(path.join(many, 'hooks'), { recursive: true });
  fs.writeFileSync(path.join(many, 'hooks', 'hooks.json'), JSON.stringify({
    PreToolUse: Array.from({ length: 5000 }, (_, i) => ({ hooks: [{ type: 'command', command: `echo ${i}` }] })),
  }));
  assert.equal(listDiscoveryHooks(many).length, 1000, 'listing capped at 1000 entries');
});

import { normalizeGitUrl, addSource, removeSource, __setGitRunner } from '../llm-sources/registry.mjs';

test('normalizeGitUrl rejects unsafe schemes and localhost, accepts https', () => {
  assert.ok(normalizeGitUrl('https://github.com/o/r.git').ok);
  assert.ok(normalizeGitUrl('https://github.com/o/r').ok);
  assert.ok(!normalizeGitUrl('file:///etc/passwd').ok);
  assert.ok(!normalizeGitUrl('ssh://git@host/o/r').ok);
  assert.ok(!normalizeGitUrl('http://127.0.0.1/x').ok);
  assert.ok(!normalizeGitUrl('http://example.local/x').ok);
  assert.ok(!normalizeGitUrl('not a url').ok);
});

test('normalizeGitUrl takes what a user pastes: owner/repo and browser page links', () => {
  assert.deepEqual(normalizeGitUrl('arjun988/blender-skills'), { ok: true, url: 'https://github.com/arjun988/blender-skills' });
  assert.deepEqual(normalizeGitUrl('https://github.com/o/r/'), { ok: true, url: 'https://github.com/o/r' });
  assert.deepEqual(normalizeGitUrl('https://github.com/o/r.git'), { ok: true, url: 'https://github.com/o/r' });
  assert.deepEqual(normalizeGitUrl('https://github.com/o/r/tree/dev'), { ok: true, url: 'https://github.com/o/r', ref: 'dev' });
  assert.deepEqual(normalizeGitUrl('https://github.com/o/r/tree/dev/'), { ok: true, url: 'https://github.com/o/r', ref: 'dev' });
  assert.deepEqual(normalizeGitUrl('https://gitlab.com/g/sub/r/-/tree/v2'), { ok: true, url: 'https://gitlab.com/g/sub/r', ref: 'v2' });
  assert.deepEqual(normalizeGitUrl('https://gitlab.com/g/sub/r/-/tree/v2/'), { ok: true, url: 'https://gitlab.com/g/sub/r', ref: 'v2' });
});

test('normalizeGitUrl keeps only an unambiguous ref: a slash in the branch or a folder or file after it drops the ref', () => {
  // The remote is not consulted, so tree/feature/x cannot tell branch "feature" + folder "x" from branch "feature/x".
  assert.deepEqual(normalizeGitUrl('https://github.com/o/r/tree/feature/x'), { ok: true, url: 'https://github.com/o/r' });
  assert.deepEqual(normalizeGitUrl('https://github.com/o/r/tree/dev/.claude/skills'), { ok: true, url: 'https://github.com/o/r' });
  assert.deepEqual(normalizeGitUrl('https://github.com/o/r/blob/main/README.md#top'), { ok: true, url: 'https://github.com/o/r' });
  assert.deepEqual(normalizeGitUrl('https://gitlab.com/g/sub/r/-/tree/v2/skills'), { ok: true, url: 'https://gitlab.com/g/sub/r' });
  assert.ok(!normalizeGitUrl('../etc').ok);
});

test('addSource clones a pasted page link at its branch, and records the default branch when none is named', async () => {
  const clones = [];
  __setGitRunner(async (_bin, args) => {
    if (args[0] === 'clone') {
      clones.push(args);
      const dest = args[args.length - 1];
      fs.mkdirSync(path.join(dest, '.claude', 'skills', 'x'), { recursive: true });
      fs.writeFileSync(path.join(dest, '.claude', 'skills', 'x', 'SKILL.md'), '---\nname: x\ndescription: d\n---\n');
      return { stdout: '' };
    }
    if (args[0] === 'rev-parse' && args[1] === '--abbrev-ref') return { stdout: 'master\n' };
    return { stdout: '' };
  });
  try {
    const a = await addSource({ url: 'https://github.com/o/paste-kit/tree/dev' });
    assert.ok(a.source, a.error);
    assert.equal(a.source.ref, 'dev');
    assert.deepEqual(clones[0].slice(-5), ['--branch', 'dev', '--', 'https://github.com/o/paste-kit', clones[0].at(-1)]);
    const b = await addSource({ url: 'o/master-kit' });
    assert.ok(b.source, b.error);
    assert.equal(b.source.ref, 'master');
    assert.ok(!clones[1].includes('--branch'));
    removeSource(a.source.id); removeSource(b.source.id);
  } finally { __setGitRunner(null); }
});

test('addSource rejects a non-valid directory at a local path', async () => {
  const empty = fs.mkdtempSync(path.join(tmpRoot, 'empty-')); // no markers (tmpRoot itself holds other tests' kits)
  const res = await addSource({ path: empty });
  assert.ok(!res.source, 'no source created');
  assert.ok(res.error);
  assert.equal(res.status, 400);
});

test('addSource registers a local valid source and removeSource deletes it', async () => {
  const res = await addSource({ path: fakeRepo, name: 'fake-local' });
  assert.ok(res.source, 'source created');
  assert.equal(res.source.origin, 'local');
  assert.ok(res.source.location);
  const id = res.source.id;
  assert.ok(getSource(id), 'present in registry');
  // builtin not removable; arbitrary source is.
  const bad = removeSource(BUILTIN_ID);
  assert.ok(bad.error && bad.status === 400);
  const good = removeSource(id);
  assert.ok(good.ok);
  assert.equal(getSource(id), null);
});

test('addSource rejects a ref that looks like a git option (arg-injection guard)', async () => {
  const before = readRegistry().length;
  const res = await addSource({ url: 'https://github.com/o/r.git', ref: '-cCore.fsMonitor=/tmp/x' });
  assert.ok(res.error, 'must return an error');
  assert.equal(res.status, 400);
  assert.equal(readRegistry().length, before, 'must not persist a rejected source');
});

test('addSource surfaces a clone failure instead of throwing (unreachable host)', async () => {
  // No network access assumed reachable in CI/sandboxed environments — a
  // bogus but well-formed https URL exercises the async cloneShallow
  // failure path (previously untested) without needing a real network mock.
  const before = readRegistry().length;
  const res = await addSource({ url: 'https://example.invalid/nonexistent/repo.git' });
  assert.ok(res.error, 'must return an error, not throw');
  assert.equal(res.status, 400);
  assert.equal(readRegistry().length, before, 'must not persist a failed clone');
});

test('addSource does not lose a concurrent add that lands during the clone', async () => {
  // Regression: addSource's git branch used to capture the registry snapshot
  // BEFORE awaiting the clone, then write that stale snapshot afterward —
  // silently dropping any add/remove that landed during the clone. Simulate a
  // slow-but-successful clone via the test-only git-runner seam, interleave a
  // synchronous local-path add while it's "cloning", and assert both survive.
  writeRegistry([]); seedBuiltinOnce(); // [builtin]

  const localSrc = path.join(tmpRoot, `_concurrent-local-${process.pid}`);
  fs.mkdirSync(path.join(localSrc, 'skills', 'demo'), { recursive: true });
  fs.writeFileSync(path.join(localSrc, 'registry.yaml'), 'registryVersion: "3.0.0"\n');
  fs.writeFileSync(path.join(localSrc, 'skills', 'demo', 'SKILL.md'),
    '---\nname: demo\ndescription: d\n---\n\n# demo\n');

  // Stub: a "clone" yields once (letting the sync local add interleave on the
  // event loop), then materializes a valid source dir at the clone dest so the
  // post-clone validity check passes. fetch/checkout/submodule resolve no-op.
  __setGitRunner(async (_bin, args) => {
    if (args[0] === 'clone') {
      const dest = args[args.length - 1];
      await new Promise((r) => setImmediate(r));
      fs.mkdirSync(path.join(dest, 'skills', 'cloned'), { recursive: true });
      fs.writeFileSync(path.join(dest, 'registry.yaml'), 'registryVersion: "9.9.9"\n');
      fs.writeFileSync(path.join(dest, 'skills', 'cloned', 'SKILL.md'),
        '---\nname: cloned\ndescription: c\n---\n\n# cloned\n');
    }
    return { stdout: '', stderr: '' };
  });

  let localId, gitId;
  try {
    // Start the (stubbed, slow) git add — reads [builtin], then awaits clone.
    const gitAddP = addSource({ url: 'https://github.com/example/repo.git', name: 'git-src' });
    // While it's "cloning", run a synchronous local-path add (no await in the
    // local branch → its write lands during the clone window).
    const localRes = await addSource({ path: localSrc, name: 'local-src' });
    localId = localRes.source?.id;
    const gitRes = await gitAddP;
    gitId = gitRes.source?.id;

    const afterIds = readRegistry().map((s) => s.id);
    assert.ok(afterIds.includes(BUILTIN_ID), 'builtin preserved');
    assert.ok(localId && afterIds.includes(localId), 'concurrent local add preserved (was lost pre-fix)');
    assert.ok(gitId && afterIds.includes(gitId), 'git add preserved');
    assert.equal(new Set(afterIds).size, afterIds.length, 'no duplicate ids');
  } finally {
    __setGitRunner(null);
    for (const s of readRegistry()) if (s.id !== BUILTIN_ID) removeSource(s.id);
    fs.rmSync(localSrc, { recursive: true, force: true });
  }
});

import { listSourcesWithState } from '../llm-sources/registry.mjs';
import { setEnabled } from '../llm-sources/state.mjs';

test('listSourcesWithState joins per-user enable + live metadata, including agent/hook/mcp counts', () => {
  writeRegistry([]); seedBuiltinOnce();
  setEnabled('viewer', BUILTIN_ID, true);
  const { sources } = listSourcesWithState('viewer');
  const b = sources.find((s) => s.id === BUILTIN_ID);
  assert.ok(b.enabled);
  assert.equal(b.origin, 'builtin');
  assert.ok(typeof b.skillCount === 'number');
  assert.ok(typeof b.agentCount === 'number');
  assert.ok(typeof b.hookCount === 'number');
  assert.ok(typeof b.mcpCount === 'number');
  // A user who disabled builtin sees enabled=false.
  setEnabled('off', BUILTIN_ID, false);
  const off = listSourcesWithState('off').sources.find((s) => s.id === BUILTIN_ID);
  assert.equal(off.enabled, false);
});

test('cleanup', () => { fs.rmSync(tmpRoot, { recursive: true, force: true }); });

test('a colliding source id stays within SLUG_RE at 40 chars', () => {
  const id = slugifyId('a'.repeat(40), new Set(['a'.repeat(40)]), 'source');
  assert.match(id, SLUG_RE);
  assert.equal(id.length, 40);
});

// A scratch source with SKILL.md files at the given relative folders (body defaults to a one-line skill).
function scratchSource(files) {
  fs.mkdirSync(tmpRoot, { recursive: true }); // an earlier test in this file removes it
  const root = fs.mkdtempSync(path.join(tmpRoot, 'scan-'));
  for (const [rel, body] of Object.entries(files)) {
    fs.mkdirSync(path.join(root, rel), { recursive: true });
    fs.writeFileSync(path.join(root, rel, 'SKILL.md'), body ?? '---\nname: x\ndescription: d\n---\n');
  }
  return root;
}

test('findSkills keeps two different skills that share a folder name, and drops only a true copy', () => {
  const body = (d) => `---\nname: review\ndescription: ${d}\n---\n`;
  const root = scratchSource({
    'plugins/a/skills/review': body('A'),
    'plugins/b/skills/review': body('B'), // a different skill with the same folder name
    '.claude/skills/shared': body('S'),
    '.cursor/skills/shared': body('S'), // the same skill shipped twice: one entry
  });
  _resetSkillScanCache();
  const ids = findSkills(root).map((s) => `${s.family}/${s.name}`).sort();
  assert.deepEqual(ids, ['skills/plugins/b/skills/review', 'skills/review', 'skills/shared']);
  assert.equal(findSkills(root).find((s) => s.name === 'review').dir, path.join(root, 'plugins', 'a', 'skills', 'review'), 'the shallower copy keeps the bare id');
});

test('findSkills serves a root from a short memo until the registry changes or the memo is reset', () => {
  const root = scratchSource({ 'skills/one': null });
  _resetSkillScanCache();
  assert.equal(findSkills(root).length, 1);
  fs.mkdirSync(path.join(root, 'skills', 'two'));
  fs.writeFileSync(path.join(root, 'skills', 'two', 'SKILL.md'), '---\nname: two\ndescription: d\n---\n');
  assert.equal(findSkills(root).length, 1, 'served from the memo');
  writeRegistry(readRegistry()); // every source change goes through writeRegistry
  assert.equal(findSkills(root).length, 2);
});

test('findSkills reads at most 2000 entries of one folder, in name order', () => {
  const root = scratchSource({ 'skills/d2000': null, 'skills/e0001': null }); // e0001 is the 2001st entry in name order
  for (let i = 1; i <= 1999; i += 1) fs.mkdirSync(path.join(root, 'skills', `d${String(i).padStart(4, '0')}`)); // no SKILL.md: not skills
  _resetSkillScanCache();
  const names = findSkills(root).map((s) => s.name);
  assert.deepEqual(names, ['d2000']);
});
