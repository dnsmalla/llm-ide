// Who answers a question in the interactive status meeting. Pure: no I/O, no model. The user calls an agent by name
// ("Docs agent, ...", "@code ..."), or asks about its area; when nobody is clearly meant, nobody is picked and the
// Moderator asks the user, because a wrong agent answering confidently is worse than a question back.

/** Words that belong to a built-in agent's area. The agent's own short name ("docs", "code", "graph") is a name, not a keyword. */
const KEYWORDS = Object.freeze({
  docs: ['documentation', 'document', 'documents', 'readme', 'link', 'links', 'markdown', 'guide', 'guides'],
  code: ['commit', 'commits', 'committed', 'uncommitted', 'branch', 'push', 'pushed', 'unpushed', 'pull', 'merge', 'conflict', 'conflicts', 'git', 'change', 'changes', 'changed', 'upstream'],
  graph: ['node', 'nodes', 'edge', 'edges'],
  selfHeal: ['heal', 'healing', 'incident', 'incidents', 'error', 'errors', 'crash', 'crashes', 'bug', 'bugs'],
});
const EXTRA_NAMES = Object.freeze({ selfHeal: ['self-heal', 'self heal', 'selfheal'] });

const escape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
/** Position of `phrase` in `text` as whole words (an optional @ in front), or -1. Both are lower case. */
function find(text, phrase) {
  const m = new RegExp(`(^|[^\\p{L}\\p{N}])@?${escape(phrase)}(?![\\p{L}\\p{N}])`, 'u').exec(text);
  return m ? m.index + m[1].length : -1;
}

/** The names an attendee answers to, its full name first: then the name without " agent", and a built-in area's other spellings. */
function namesOf(attendee) {
  const full = attendee.speaker.toLowerCase();
  return [...new Set([full, full.replace(/ agent$/, ''), ...(EXTRA_NAMES[attendee.area] ?? [])])];
}

/**
 * The attendee that answers, or null when nobody is clearly meant.
 * `attendees` is the meeting's list in order: { speaker, area, folder? } (area is docs | code | graph | selfHeal | folder).
 *  1. `to` is the name of an attendee the user picked (a button): that one.
 *  2. The question names an attendee: the one named first.
 *  3. The question is about exactly one attendee's area: that one. A tie is nobody.
 */
export function routeQuestion(question, to, attendees) {
  const picked = typeof to === 'string' ? to.trim().toLowerCase() : '';
  if (picked) return attendees.find((a) => a.speaker.toLowerCase() === picked) ?? null;
  const text = String(question ?? '').toLowerCase().normalize('NFKC');
  // A built-in's short name ("docs") is not its name while another attendee is called exactly that (a folder agent "Docs").
  const full = new Set(attendees.map((a) => a.speaker.toLowerCase()));
  let named = null;
  for (const attendee of attendees) {
    for (const name of namesOf(attendee).filter((n, i) => i === 0 || !full.has(n))) {
      const at = find(text, name);
      // The one named first; at the same place the longer name wins ("docs agent" over "docs").
      if (at >= 0 && (named === null || at < named.at || (at === named.at && name.length > named.name.length))) named = { at, name, attendee };
    }
  }
  if (named) return named.attendee;
  const scored = attendees.map((attendee) => {
    const words = attendee.area === 'folder'
      ? [attendee.folder, attendee.folder?.split('/').at(-1)].filter((w) => typeof w === 'string' && w.length > 1 && w !== '.')
      : KEYWORDS[attendee.area] ?? [];
    return { attendee, score: words.filter((w) => find(text, w.toLowerCase()) >= 0).length };
  }).filter((s) => s.score > 0).sort((a, b) => b.score - a.score);
  if (scored.length === 0 || (scored.length > 1 && scored[0].score === scored[1].score)) return null;
  return scored[0].attendee;
}
