// Review of learned knowledge that came from another project (plan 2026-11-19, phase 5). Items wait in
// `<project>/system/self-improvement/inbox/<source>/` (moved there by ensureOwnFolder, or copied there by the user);
// nothing in the inbox is ever read into a prompt. This module lists and decides the two kinds the core owns, memory
// facts and Self-Heal notes; the Loop page decides lessons and Loop changes itself (ui/screens/loop/native/improve).
// Adopt writes the item into this project's own file through the same writer (and caps) as a local one; both Adopt
// and Dismiss then remove it from the inbox file.
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { selfImprovementDir } from './paths.mjs';
import { ensureOwnFolder, INBOX, MANIFEST, noteAppWrite, SOURCE_RE } from './self-improvement-folder.mjs';
import { appendChatMemory, factIndex, parseChatMemoryFacts, readChatMemoryFacts, renderChatMemoryFile } from './memory-writer.mjs';
import { appendNotes } from '../core/self-heal-batch.mjs';

const NOTE_MAX = 4000;
const readText = (p) => { try { return readFileSync(p, 'utf8'); } catch { return null; } };

function writeAtomic(path, text) {
  const tmp = `${path}.tmp-${process.pid}`;
  try { writeFileSync(tmp, text, 'utf8'); renameSync(tmp, path); } catch (err) { try { unlinkSync(tmp); } catch { /* gone */ } throw err; }
}

/** The `## …` sections of a notes file, each trimmed and capped. */
export function noteSections(text) {
  return String(text ?? '').split('\n## ').slice(1).map((s) => `## ${s.trim()}`.slice(0, NOTE_MAX));
}

const CHECK_FILE_RE = /^[A-Za-z0-9._-]{1,100}\.md$/;
const field = (text, name) => {
  const v = new RegExp(`^${name}:\\s*(.*)$`, 'm').exec(text)?.[1]?.trim() ?? '';
  if (v.startsWith('"')) { try { return String(JSON.parse(v)); } catch { return v.slice(1, -1); } }
  return v;
};

/** The regression checks a source brings (`regressions/*.md`): file, title and the command it would run. */
function inboxChecks(dir) {
  let names = [];
  try { names = readdirSync(join(dir, 'regressions')).filter((n) => CHECK_FILE_RE.test(n)).sort().slice(0, 100); } catch { return []; }
  return names.flatMap((file) => {
    const text = (readText(join(dir, 'regressions', file)) ?? '').slice(0, 20_000);
    const verify = field(text, 'verify').slice(0, 2000);
    return verify ? [{ file, title: field(text, 'title').slice(0, 200) || file, verify }] : [];
  });
}

function sourceDirs(root) {
  const dir = join(selfImprovementDir(root), INBOX);
  try {
    return readdirSync(dir, { withFileTypes: true }).filter((d) => d.isDirectory() && SOURCE_RE.test(d.name)).map((d) => d.name).sort();
  } catch { return []; }
}

/**
 * The inbox after making sure the folder is this project's own: per source, its project name, memory facts and
 * Self-Heal notes, and how many lessons and Loop changes wait for the Loop page.
 */
export function readInbox(root) {
  const { moved } = ensureOwnFolder(root);
  const base = join(selfImprovementDir(root), INBOX);
  const sources = sourceDirs(root).map((name) => {
    const dir = join(base, name);
    let projectName = name;
    try { const m = JSON.parse(readText(join(dir, MANIFEST)) ?? '{}'); if (typeof m.projectName === 'string' && m.projectName) projectName = m.projectName.slice(0, 100); } catch { /* the folder name */ }
    let lessons = 0;
    try { lessons = (JSON.parse(readText(join(dir, 'lessons.json')) ?? '{}').lessons ?? []).length; } catch { /* none readable */ }
    const changes = (readText(join(dir, 'changes.jsonl')) ?? '').split('\n').filter((l) => l.trim() !== '').length;
    return {
      name, projectName,
      memory: parseChatMemoryFacts(readText(join(dir, 'memory.md')) ?? ''),
      notes: noteSections(readText(join(dir, 'self-heal.md'))),
      lessons, changes,
      regressions: inboxChecks(dir),
    };
  });
  return { moved, sources };
}

/**
 * Adopt or dismiss one memory fact or Self-Heal note of `source`. Returns false when the source or item is unknown
 * (already decided, or a stale screen). The item leaves the inbox only after an adopt was written.
 */
export function decideInboxItem(root, { source, kind, key, action }) {
  if (typeof source !== 'string' || !SOURCE_RE.test(source) || !sourceDirs(root).includes(source)) return false;
  const dir = join(selfImprovementDir(root), INBOX, source);
  noteAppWrite(selfImprovementDir(root));
  if (kind === 'memory') {
    const file = join(dir, 'memory.md');
    const facts = parseChatMemoryFacts(readText(file) ?? '');
    const fact = facts.find((f) => factIndex(f) === factIndex(String(key ?? '')));
    if (!fact) return false;
    if (action === 'adopt') {
      appendChatMemory({ root, facts: [fact] });
      // appendChatMemory is best effort: the fact leaves the inbox only once it is really in this project's memory.
      const kept = readChatMemoryFacts(root).some((f) => factIndex(f) === factIndex(fact));
      if (!kept) throw Object.assign(new Error('The fact could not be written to project memory'), { code: 'WRITE_FAILED' });
    }
    writeAtomic(file, renderChatMemoryFile(facts.filter((f) => f !== fact)));
    return true;
  }
  if (kind === 'regression') {
    // key = the check's file name. Adopt moves it into this project's regressions/ (never over an existing check);
    // from then on the Loop's Regression step offers its command for approval like any other check.
    const name = String(key ?? '');
    const file = join(dir, 'regressions', name);
    let regular = false;
    try { regular = lstatSync(file).isFile(); } catch { /* gone */ }
    if (!CHECK_FILE_RE.test(name) || !regular) return false; // never a symlink
    if (action === 'adopt') {
      const own = join(selfImprovementDir(root), 'regressions');
      mkdirSync(own, { recursive: true });
      let target = join(own, name);
      for (let k = 2; existsSync(target); k++) target = join(own, name.replace(/\.md$/, `-${k}.md`));
      renameSync(file, target);
    } else {
      unlinkSync(file);
    }
    return true;
  }
  if (kind === 'note') {
    const file = join(dir, 'self-heal.md');
    const sections = noteSections(readText(file));
    const at = sections.indexOf(String(key ?? ''));
    if (at < 0) return false;
    if (action === 'adopt') {
      const own = join(selfImprovementDir(root), 'self-heal.md');
      writeAtomic(own, appendNotes(readText(own) ?? '', [`\n${sections[at]}\n`]));
    }
    const rest = sections.filter((_, k) => k !== at);
    writeAtomic(file, appendNotes('', rest.map((s) => `\n${s}\n`)));
    return true;
  }
  return false;
}

