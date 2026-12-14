// Help & Support: a searchable guide. Home has paths in, what's new, fixes for common problems and a support card;
// every topic has a one-line answer, a clickable flowchart, tick-off steps, questions and "Read next" links.
// Search ranks topics, shows the matching sentence and marks the matched words. Plain text only: every string comes
// from help.ts and renders as text (matches are <mark> around text runs, never HTML).
import { useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { HELP_FIXES, HELP_FLOWS, HELP_GROUPS, HELP_HOME_QUESTIONS, HELP_TOPICS, HELP_WHATS_NEW, highlightParts, readMinutes, searchHelp, topicFlow, type FlowNode, type HelpGroup, type HelpHit, type HelpTopic } from "./help";
import { DESKTOP_TOURS } from "./tours";
import { isImeKey } from "../../kit/src/ime.ts";
import type { TourFlow } from "../shell/tour-model";

const HOME = "home";
const byId = new Map(HELP_TOPICS.map((t) => [t.id, t]));
const GROUP_GLYPH: Readonly<Record<HelpGroup, string>> = { "Start here": "★", Screens: "▦", Settings: "⚙", Recipes: "✦" };
/** The title without the "Recipe: " prefix, starting with a capital (for the rail, pager and buttons). */
const shortTitle = (t: HelpTopic) => { const s = t.title.replace(/^Recipe: /, ""); return s.charAt(0).toUpperCase() + s.slice(1); };
type Navigate = (target: NonNullable<HelpTopic["target"]>, settingsGroup?: string) => void;

/** `text` with the words of `query` marked. */
function Marked({ text, query }: { text: string; query: string }): ReactNode {
  return <>{highlightParts(text, query).map((p, i) => (p.hit ? <mark key={i} className="help-mark">{p.text}</mark> : <span key={i}>{p.text}</span>))}</>;
}

/** A flowchart of boxes joined by arrows. Clicking a box (or Back/Next, or the arrow keys) shows what happens there. */
export function FlowChart({ nodes, label }: { nodes: readonly FlowNode[]; label: string }): ReactNode {
  const [at, setAt] = useState(0);
  const refs = useRef<(HTMLButtonElement | null)[]>([]);
  const go = (i: number) => { const n = Math.max(0, Math.min(nodes.length - 1, i)); setAt(n); refs.current[n]?.focus(); };
  const onKey = (e: KeyboardEvent<HTMLButtonElement>, i: number) => {
    if (e.key === "ArrowRight" || e.key === "ArrowDown") { e.preventDefault(); go(i + 1); }
    if (e.key === "ArrowLeft" || e.key === "ArrowUp") { e.preventDefault(); go(i - 1); }
  };
  const node = nodes[at];
  return (
    <figure className="help-flow" aria-label={label}>
      <ol className="help-flow-row">
        {nodes.map((n, i) => (
          <li key={n.label} className="help-flow-item">
            <button type="button" ref={(el) => { refs.current[i] = el; }} className="help-flow-node" data-tone={n.tone ?? "step"} data-on={i === at || undefined} data-past={i < at || undefined}
              aria-pressed={i === at} onClick={() => setAt(i)} onKeyDown={(e) => onKey(e, i)}>
              <span className="help-flow-num" aria-hidden="true">{n.tone === "end" ? "✓" : i + 1}</span>
              <span className="help-flow-label">{n.label}</span>
            </button>
            {i < nodes.length - 1 ? <span className="help-flow-arrow" aria-hidden="true" /> : null}
          </li>
        ))}
      </ol>
      {node ? (
        <figcaption className="help-flow-detail" aria-live="polite">
          <p className="help-flow-step">Step {at + 1} of {nodes.length}</p>
          <p className="help-flow-title">{node.label}</p>
          <p className="help-flow-text">{node.detail}</p>
          <div className="help-flow-nav">
            <button type="button" className="help-btn" disabled={at === 0} onClick={() => go(at - 1)}>← Back</button>
            <button type="button" className="help-btn help-btn-primary" disabled={at === nodes.length - 1} onClick={() => go(at + 1)}>Next →</button>
          </div>
        </figcaption>
      ) : null}
    </figure>
  );
}

/** The topic's steps as a list you can tick off while you follow it. */
function TryIt({ steps }: { steps: readonly string[] }): ReactNode {
  const [done, setDone] = useState<ReadonlySet<number>>(() => new Set());
  const flip = (i: number) => setDone((d) => { const n = new Set(d); if (n.has(i)) n.delete(i); else n.add(i); return n; });
  return (
    <section className="help-section" aria-label="Try it">
      <div className="help-section-head"><h4 className="help-h4">Try it</h4><span className="help-progress">{done.size} of {steps.length} done</span></div>
      <div className="help-meter" aria-hidden="true"><span style={{ width: `${(done.size / steps.length) * 100}%` }} /></div>
      <ol className="help-try">
        {steps.map((step, i) => (
          <li key={i}>
            <button type="button" className="help-try-item" aria-pressed={done.has(i)} onClick={() => flip(i)}>
              <span className="help-try-box" aria-hidden="true">{done.has(i) ? "✓" : i + 1}</span>
              <span>{step}</span>
            </button>
          </li>
        ))}
      </ol>
    </section>
  );
}

function Topic({ t, open, onOpen, onStartTour }: { t: HelpTopic; open: (id: string) => void; onOpen?: () => void; onStartTour?: (flow: TourFlow) => void }): ReactNode {
  const flow = topicFlow(t);
  const tour = DESKTOP_TOURS.find((x) => x.id === t.id);
  const siblings = HELP_TOPICS.filter((x) => x.group === t.group);
  const at = siblings.findIndex((x) => x.id === t.id);
  const prev = at > 0 ? siblings[at - 1] : null;
  const next = at >= 0 && at < siblings.length - 1 ? siblings[at + 1] : null;
  return (
    <>
      <nav className="help-crumbs" aria-label="Breadcrumb">
        <button type="button" className="help-crumb" onClick={() => open(HOME)}>Help</button>
        <span aria-hidden="true">›</span>
        <span className="help-kicker">{t.group}</span>
      </nav>
      <div className="help-title-row">
        <span className="help-title-glyph" aria-hidden="true">{GROUP_GLYPH[t.group]}</span>
        <h3 className="help-title">{t.title}</h3>
      </div>
      <p className="help-meta">{t.steps.length} steps · about {readMinutes(t)} min read{tour ? " · guided tour available" : ""}</p>
      {t.oneLine ? <p className="help-oneline"><span className="help-oneline-tag">In one line</span>{t.oneLine}</p> : null}
      <p className="help-what">{t.what}</p>
      {flow ? (
        <section className="help-section" aria-label="How it works">
          <div className="help-section-head"><h4 className="help-h4">How it works</h4><span className="help-progress">Click a step</span></div>
          <FlowChart nodes={flow} label={`${t.title}: how it works`} />
        </section>
      ) : null}
      <TryIt steps={t.steps} />
      {t.example ? <p className="help-example"><strong>Example</strong>{t.example}</p> : null}
      {t.faq && t.faq.length > 0 ? (
        <section className="help-section" aria-label="Good to know">
          <h4 className="help-h4">Good to know</h4>
          <div className="help-faq">
            {t.faq.map((f) => <details key={f.q} className="help-faq-item"><summary>{f.q}</summary><p>{f.a}</p></details>)}
          </div>
        </section>
      ) : null}
      <div className="help-foot">
        {onOpen ? <button type="button" className="help-btn help-btn-primary" onClick={onOpen}>{t.group === "Settings" ? "Open Settings" : t.target ? `Open ${shortTitle(t)}` : "Open"} →</button> : null}
        {tour && onStartTour ? <button type="button" className="help-btn" onClick={() => onStartTour(tour)}>Start tour →</button> : null}
        {t.related && t.related.length > 0 ? (
          <nav className="help-related" aria-label="Read next">
            <span>Read next</span>
            {t.related.map((id) => { const r = byId.get(id); return r ? <button key={id} type="button" className="help-chip" onClick={() => open(id)}>{r.title}</button> : null; })}
          </nav>
        ) : null}
      </div>
      {prev || next ? (
        <nav className="help-pager" aria-label="More in this group">
          {prev ? <button type="button" className="help-pager-link" onClick={() => open(prev.id)}><span>← Previous</span>{shortTitle(prev)}</button> : <span />}
          {next ? <button type="button" className="help-pager-link help-pager-next" onClick={() => open(next.id)}><span>Next →</span>{shortTitle(next)}</button> : null}
        </nav>
      ) : null}
    </>
  );
}

const PATHS: readonly { id: string; title: string; text: string; glyph: string }[] = [
  { id: "start", title: "I'm new here", text: "The first 10 minutes, step by step.", glyph: "★" },
  { id: "factory", title: "Let the AI do an issue", text: "From open issue to a draft merge request.", glyph: "⚙" },
  { id: "chat", title: "Ask about my project", text: "Questions, answers and sources.", glyph: "?" },
  { id: "recipe-iphone", title: "Use it on my iPhone", text: "Talk, chat and follow runs from your phone.", glyph: "◉" },
];

/** Where to go when the guide does not answer it: the assistant, a problem report, the core's state and the version. */
function Support({ onNavigate, open }: { onNavigate?: Navigate; open: (id: string) => void }): ReactNode {
  const items: readonly { title: string; text: string; act: () => void; label: string }[] = [
    { title: "Ask the assistant", text: "Chat knows this app and your project. Ask in plain words.", label: "Open Chat", act: () => (onNavigate ? onNavigate("chat") : open("chat")) },
    { title: "Report a problem", text: "Describe what went wrong in Chat, with the steps that led to it. Running from source? Type /self-heal to record it for a fix.", label: "How Self-Heal works", act: () => open("set-selfheal") },
    { title: "Check the core", text: "Most problems show up in the core's log: start, restart or read it.", label: "Server & Backend", act: () => (onNavigate ? onNavigate("settings", "server") : open("set-server")) },
    { title: "Version and updates", text: "See which version you run and install updates after you confirm.", label: "Updates & About", act: () => (onNavigate ? onNavigate("settings", "updates") : open("set-updates")) },
  ];
  return (
    <section className="help-section help-support" aria-label="Still need help?">
      <h4 className="help-h4">Still need help?</h4>
      <div className="help-support-grid">
        {items.map((s) => (
          <div key={s.title} className="help-support-item">
            <p className="help-support-title">{s.title}</p>
            <p className="help-support-text">{s.text}</p>
            <button type="button" className="help-chip" onClick={s.act}>{s.label} →</button>
          </div>
        ))}
      </div>
    </section>
  );
}

function Home({ open, onNavigate }: { open: (id: string) => void; onNavigate?: Navigate }): ReactNode {
  // A curated list (help.ts): the first questions of every topic included ones that only make sense on their own page.
  const questions = HELP_HOME_QUESTIONS.flatMap(({ topic, q }) => {
    const f = byId.get(topic)?.faq?.find((x) => x.q === q);
    return f ? [{ ...f, id: topic }] : [];
  });
  return (
    <>
      <div className="help-hero">
        <p className="help-kicker">Help &amp; Support</p>
        <h3 className="help-title">How can we help?</h3>
        <p className="help-what">Pick where you want to go, or search above. Every page has a one-line answer, a flowchart you can click through, and steps you can tick off.</p>
      </div>
      <div className="help-paths">
        {PATHS.map((p) => (
          <button key={p.id} type="button" className="help-path" onClick={() => open(p.id)}>
            <span className="help-path-glyph" aria-hidden="true">{p.glyph}</span>
            <span className="help-path-title">{p.title}</span>
            <span className="help-path-text">{p.text}</span>
          </button>
        ))}
      </div>
      <div className="help-home-grid">
        <section className="help-section help-panel" aria-label="What's new">
          <h4 className="help-h4">What's new</h4>
          <ul className="help-news">
            {HELP_WHATS_NEW.filter((n) => byId.has(n.topic)).map((n) => (
              <li key={n.title}>
                <button type="button" className="help-news-item" onClick={() => open(n.topic)}>
                  <span className="help-news-date">{n.date}</span>
                  <span className="help-news-title">{n.title}</span>
                  <span className="help-news-text">{n.text}</span>
                </button>
              </li>
            ))}
          </ul>
        </section>
        <section className="help-section help-panel" aria-label="Fix a problem">
          <h4 className="help-h4">Fix a problem</h4>
          <ul className="help-fixes">
            {HELP_FIXES.filter((f) => byId.has(f.topic)).map((f) => (
              <li key={f.problem}>
                <button type="button" className="help-fix" onClick={() => open(f.topic)}><span>{f.problem}</span><span aria-hidden="true">→</span></button>
              </li>
            ))}
          </ul>
        </section>
      </div>
      <section className="help-section" aria-label="How it all fits together">
        <div className="help-section-head"><h4 className="help-h4">How it all fits together</h4><span className="help-progress">Click a step</span></div>
        <FlowChart nodes={HELP_FLOWS.map} label="How LLM-IDE fits together" />
      </section>
      <section className="help-section" aria-label="Common questions">
        <h4 className="help-h4">Common questions</h4>
        <div className="help-faq">
          {questions.map((f) => (
            <details key={f.q} className="help-faq-item">
              <summary>{f.q}</summary>
              <p>{f.a}</p>
              <button type="button" className="help-chip" onClick={() => open(f.id)}>More: {byId.get(f.id)?.title}</button>
            </details>
          ))}
        </div>
      </section>
      <Support onNavigate={onNavigate} open={open} />
    </>
  );
}

/** The ranked search results: title, group and the sentence that matched, with the words marked. */
function Results({ hits, query, cursor, open }: { hits: readonly HelpHit[]; query: string; cursor: number; open: (id: string) => void }): ReactNode {
  if (hits.length === 0) {
    return (
      <div className="help-noresult">
        <p className="help-title">No results for “{query.trim()}”</p>
        <p className="help-what">Try a shorter word, a screen name such as “Loop”, or one of these:</p>
        <div className="help-related">{HELP_FIXES.slice(0, 3).map((f) => <button key={f.topic} type="button" className="help-chip" onClick={() => open(f.topic)}>{f.problem}</button>)}</div>
      </div>
    );
  }
  return (
    <>
      <p className="help-kicker">Search</p>
      <h3 className="help-title">{hits.length} {hits.length === 1 ? "result" : "results"} for “{query.trim()}”</h3>
      <ol className="help-results" aria-label="Search results">
        {hits.map((h, i) => (
          <li key={h.topic.id}>
            <button type="button" className="help-result" data-on={i === cursor || undefined} aria-current={i === cursor ? "true" : undefined} onClick={() => open(h.topic.id)}>
              <span className="help-result-group"><span aria-hidden="true">{GROUP_GLYPH[h.topic.group]}</span> {h.topic.group}</span>
              <span className="help-result-title"><Marked text={h.topic.title} query={query} /></span>
              <span className="help-result-snippet"><Marked text={h.snippet} query={query} /></span>
            </button>
          </li>
        ))}
      </ol>
    </>
  );
}

export function GuideDialog({ onClose, onNavigate, onStartTour, initialTopic, closeLabel = "Close" }: { onClose: () => void; onNavigate?: Navigate; onStartTour?: (flow: TourFlow) => void; /** Open on this topic id instead of Home. */ initialTopic?: string; closeLabel?: string }): ReactNode {
  const close = useRef<HTMLButtonElement>(null);
  const search = useRef<HTMLInputElement>(null);
  const content = useRef<HTMLElement>(null);
  const [query, setQuery] = useState("");
  const [cursor, setCursor] = useState(0);
  // A result picked while searching shows its topic; typing again goes back to the result list.
  const [showResults, setShowResults] = useState(true);
  const [activeId, setActiveId] = useState(initialTopic && byId.has(initialTopic) ? initialTopic : HOME);
  // The caller may pass a new arrow on every render: keep the latest in a ref so the effects below run once, and
  // a parent re-render never moves focus off the search box mid-typing.
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  useEffect(() => { close.current?.focus(); }, []);
  useEffect(() => {
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        // Escape in a search box with text clears it first; a second Escape closes the dialog.
        if (e.target === search.current && search.current?.value) { setQuery(""); setCursor(0); setShowResults(true); return; }
        onCloseRef.current();
        return;
      }
      // "/" jumps to search unless the user is already typing somewhere.
      const typing = e.target instanceof HTMLElement && (e.target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(e.target.tagName));
      if (e.key === "/" && !typing && !e.metaKey && !e.ctrlKey) { e.preventDefault(); search.current?.focus(); }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);
  const q = query.trim();
  const hits = useMemo(() => searchHelp(q), [q]);
  const matched = useMemo(() => new Set(hits.map((h) => h.topic.id)), [hits]);
  const open = (id: string) => { setActiveId(id); setShowResults(false); content.current?.scrollTo?.({ top: 0 }); };
  const onSearch = (value: string) => { setQuery(value); setCursor(0); setShowResults(true); };
  const onSearchKey = (e: KeyboardEvent<HTMLInputElement>) => {
    if (q === "" || hits.length === 0 || isImeKey(e)) return;
    if (e.key === "ArrowDown") { e.preventDefault(); setShowResults(true); setCursor((c) => Math.min(hits.length - 1, c + 1)); }
    if (e.key === "ArrowUp") { e.preventDefault(); setShowResults(true); setCursor((c) => Math.max(0, c - 1)); }
    if (e.key === "Enter") { e.preventDefault(); const h = hits[cursor]; if (h) open(h.topic.id); }
  };
  const topics = q === "" ? HELP_TOPICS : HELP_TOPICS.filter((t) => matched.has(t.id));
  const active = activeId === HOME ? null : byId.get(activeId) ?? null;
  const groupList = (group: HelpGroup) => topics.filter((t) => t.group === group);
  const body = q !== "" && showResults
    ? <Results hits={hits} query={q} cursor={cursor} open={open} />
    : active
      ? <Topic key={active.id} t={active} open={open} onOpen={active.target && onNavigate ? () => onNavigate(active.target!, active.settingsGroup) : undefined} onStartTour={onStartTour} />
      : <Home open={open} onNavigate={onNavigate} />;
  return (
    <div className="wc-modal" role="dialog" aria-modal="true" aria-labelledby="wc-guide-title" data-testid="guide">
      <div className="wc-modal-card help-card">
        <div className="wc-modal-head help-head">
          <div className="help-brand">
            <span className="help-brand-mark" aria-hidden="true">?</span>
            <div>
              <h2 id="wc-guide-title" className="wc-h2">Help &amp; Support</h2>
              <p className="help-sub">Every screen and setting, explained simply, with flowcharts you can click.</p>
            </div>
          </div>
          <div className="help-head-actions">
            <span className="help-keys" aria-hidden="true"><kbd>/</kbd> search <kbd>Esc</kbd> close</span>
            <button ref={close} type="button" className="sh-button" onClick={onClose}>{closeLabel}</button>
          </div>
        </div>
        <div className="help-search">
          <span className="help-search-glyph" aria-hidden="true">⌕</span>
          <input ref={search} type="search" value={query} onChange={(e) => onSearch(e.target.value)} onKeyDown={onSearchKey} placeholder="Search: “Factory”, “API key”, “iPhone”, “offline”…" aria-label="Search help" autoComplete="off" />
          {q !== "" ? <span className="help-search-count" aria-live="polite">{hits.length} {hits.length === 1 ? "result" : "results"}</span> : null}
        </div>
        <div className="help-body">
          <nav className="help-nav" aria-label="Help topics">
            {q === "" ? <button type="button" className="help-nav-item help-nav-home" aria-current={activeId === HOME ? "page" : undefined} onClick={() => open(HOME)}>Home</button> : null}
            {HELP_GROUPS.map((group) => {
              const list = groupList(group);
              if (list.length === 0) return null;
              return (
                <section key={group}>
                  <h3 className="help-nav-title"><span aria-hidden="true">{GROUP_GLYPH[group]}</span> {group}<span className="help-nav-count">{list.length}</span></h3>
                  <ul>
                    {list.map((t) => (
                      <li key={t.id} className="help-nav-row">
                        <button type="button" className="help-nav-item" aria-current={active?.id === t.id && !(q !== "" && showResults) ? "page" : undefined} onClick={() => open(t.id)}>{shortTitle(t)}</button>
                        {t.target && onNavigate ? <button type="button" className="help-nav-go" aria-label={`Open ${t.title}`} title={`Open ${t.title}`} onClick={() => onNavigate(t.target!, t.settingsGroup)}>↗</button> : null}
                      </li>
                    ))}
                  </ul>
                </section>
              );
            })}
            {topics.length === 0 ? <p className="help-empty">No topic matches “{q}”.</p> : null}
          </nav>
          <article className="help-content" ref={content} aria-live="polite">{body}</article>
        </div>
      </div>
    </div>
  );
}
