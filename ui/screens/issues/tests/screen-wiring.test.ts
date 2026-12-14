import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const read = (rel: string) => readFileSync(new URL(rel, import.meta.url), "utf8");

test("the Issues and Gantt screens walk the list with a cancellable, sequence-guarded load and no fixed 100-row hint", () => {
  const issues = read("../IssuesScreen.tsx");
  const gantt = read("../../gantt/GanttScreen.tsx");
  for (const src of [issues, gantt]) {
    assert.equal(src.includes("First ${CORE_LIST_CAP} only"), false, "the old fixed hint is gone");
    assert.equal(src.includes("Showing the first ${CORE_LIST_CAP}"), false);
    assert.match(src, /abortRef\.current\?\.abort\(\);\s*const ctrl = new AbortController\(\);/, "each load aborts the one before it");
    assert.match(src, /useEffect\(\(\) => \(\) => abortRef\.current\?\.abort\(\), \[\]\);/, "unmount cancels the walk");
    assert.match(src, /if \(ctrl\.signal\.aborted\) return;/, "a superseded walk never applies its rows");
    assert.match(src, /pagingNote\(/, "the count line says what was loaded and why it stopped");
  }
  assert.match(issues, /loadIssuePages\(deps\.request, \{ provider: p, state: filters\.state \}/);
  assert.match(gantt, /loadScopeTimeline\(deps\.request, \{ providers: repoScope\.providers, repo \}, \{\s*signal: ctrl\.signal/);
});

test("the detail opens only the vetted URL, and shows milestone and assignees as text", () => {
  const detail = read("../IssueDetail.tsx");
  assert.match(detail, /const openUrl = issueOpenUrl\(issue, gitlabOriginFromConfig\(\)\);/);
  assert.match(detail, /void deps\.openExternal\(openUrl\)/);
  assert.equal(detail.includes("deps.openExternal(issue.url)"), false, "the raw stored URL is never opened");
  assert.match(detail, /disabled=\{!openUrl\}/);
  assert.match(detail, /\(detail\?\.issue\?\.assignees \?\? issue\.assignees\)/);
  assert.match(detail, /<AssigneeAvatars names=\{detail\?\.issue\?\.assignees \?\? issue\.assignees\}/);
  assert.equal(/dangerouslySetInnerHTML|<a\s[^>]*href=\{.*login/i.test(detail), false, "logins are never links or HTML");
});

test("a failed first page clears the count note from the previous load, and a later-page 401 shows the sign-in banner (issues screen)", () => {
  const issues = read("../IssuesScreen.tsx");
  assert.match(issues, /if \(r\.stop === "error" && r\.issues\.length === 0\) \{\s*setPhase\("error"\);\s*setError\(issuesLoadError\(r\)\);\s*(?:\/\/[^\n]*\n\s*)?setPaging\(null\);/, "the error branch drops the previous walk's count note");
  assert.match(issues, /setRows\(r\.issues\);\s*setPaging\(r\);\s*setError\(issuesLoadError\(r\)\);/, "a partial walk with a 401 shows the banner next to the rows it kept");
  assert.equal(issues.includes("r.status === 401 ? \"Sign in again to read issues.\""), false, "the message lives in issuesLoadError, one copy");
});

test("New issue derives its idempotency key from the content, drops it only on a success or a 409, and keeps it through Cancel and ambiguous failures", () => {
  const issues = read("../IssuesScreen.tsx");
  assert.match(issues, /const createKey = useRef<\{ fingerprint: string; key: string \} \| null>\(null\);/);
  assert.match(issues, /createKey\.current = idemKeyFor\(createKey\.current, createFingerprint\(createChoice\.provider, createChoice\.slug, createTitle, createBody\), \(\) => crypto\.randomUUID\(\)\);/);
  assert.match(issues, /"\/kb\/issues\/create", \{ provider: createChoice\.provider, repo: createChoice\.slug, title: createTitle\.trim\(\), body: createBody, idem: createKey\.current\.key \}/);
  assert.match(issues, /createKey\.current = createKeyAfter\(createKey\.current, r\.status === 409 \? "conflict" : "failed"\);/);
  assert.match(issues, /createKey\.current = createKeyAfter\(createKey\.current, "created"\);\s*setNotice\("Issue created\."\);/);
  assert.match(issues, /onClick=\{\(\) => setCreateOpen\(false\)\}/, "Cancel only closes the form");
  assert.equal(issues.includes("setCreateOpen(false); createKey.current = null"), false, "Cancel must not drop the key");
  assert.equal(issues.includes("createIdem"), false, "the old single-key ref is gone");
  assert.equal(issues.includes("|| filters.repo"), false, "a substring repo filter never becomes the create repo");
});

test("the create form offers saved repositories only: the shown one, the only one, or a pick", () => {
  const issues = read("../IssuesScreen.tsx");
  assert.match(issues, /onClick=\{openCreate\}/);
  assert.match(issues, /setCreateRepo\(choices\[0\]\?\.key \?\? ""\);/);
  assert.match(issues, /const createChoice = scope\.selected \?\? choices\.find\(\(c\) => c\.key === createRepo\) \?\? null;/);
  assert.equal(issues.includes('placeholder="owner/name"'), false, "no free-text repository field is left");
});

test("the user only adds repositories: no provider or import controls, Refresh imports first, an empty repository imports itself once", () => {
  const issues = read("../IssuesScreen.tsx");
  const gantt = read("../../gantt/GanttScreen.tsx");
  for (const src of [issues, gantt]) {
    assert.equal(/<span[^>]*>Provider<\/span>|sr">Provider/.test(src), false, "the provider is derived, never chosen");
    assert.match(src, /void load\(\{ sync: true \}\)/, "Refresh fetches from the provider first");
    assert.match(src, /missingChoices\(choices, [A-Za-z]*[sS]cope, r\.issues, tried\.current\)/, "an empty repository is imported automatically");
    assert.match(src, /for \(const c of todo\) tried\.current\.add\(c\.key\);/, "and only once per session");
    assert.match(src, /\{(?:scope|repoScope)\.picker \? \(/, "a repository picker appears only for several repositories");
  }
  assert.equal(issues.includes("Import GitHub issues"), false, "the manual import button is gone");
});

test("the detail dialog shows the row as the latest reload has it, by id, not the click-time snapshot", () => {
  const issues = read("../IssuesScreen.tsx");
  assert.match(issues, /const detailIssue = useMemo\(\(\) => \(selected \? rows\.find\(\(r\) => r\.id === selected\.id\) \?\? selected : null\), \[rows, selected\]\);/);
  assert.match(issues, /<IssueDetail issue=\{detailIssue\}/);
});

test("a successful close closes the dialog; the write resolves to whether it succeeded", () => {
  const detail = read("../IssueDetail.tsx");
  assert.match(detail, /write\("\/kb\/issues\/close", \{\}, "Issue closed\."\)\.then\(\(ok\) => \{ if \(ok\) \{ onChanged\?\.\(\); onClose\(\); \} \}\)/);
});

test("the board says it is per user, and project switches remount the section (so filters and selection reset)", () => {
  const issues = read("../IssuesScreen.tsx");
  assert.match(issues, /Issues come from the repositories you added in Settings → Repositories/);
  const shell = readFileSync(new URL("../../shell/Shell.tsx", import.meta.url), "utf8");
  assert.match(shell, /key=\{`\$\{def\.id\}:\$\{project\?\.root \?\? ""\}`\}/, "the shell keys section slots by project root");
});

test("Send to Factory: offered only when the entry provides it, single from the detail, batch from picked cards", () => {
  const issues = read("../IssuesScreen.tsx");
  assert.match(issues, /sendToFactory\?: \(issues: Issue\[\], runIntake: boolean\) => Promise<string>;/);
  assert.match(issues, /const list = rows\.filter\(\(r\) => picked\.has\(r\.id\)\);/);
  assert.match(issues, /onSendToFactory=\{deps\.sendToFactory \? \(\) => void sendIssues\(\[detailIssue\], false\) : undefined\}/);
  const detail = read("../IssueDetail.tsx");
  assert.match(detail, /\{onSendToFactory \? <button type="button" className="iss-btn" data-tour-id="send-to-factory" onClick=\{onSendToFactory\}>Send to Factory<\/button> : null\}/);
  const entry = read("../index.tsx");
  assert.match(entry, /features\.usable\.has\("auto_tasks"\)/);
  assert.match(entry, /typeof __FEATURE_AUTO_TASKS__ === "undefined" \|\| __FEATURE_AUTO_TASKS__/);
  assert.match(entry, /import\("(?:#loop-core\/run-manager\.ts|\.\.\/loop\/native\/run-manager\.ts)"\)/);
  assert.match(entry, /import\("(?:#loop-core\/|..\/loop\/native\/)run-manager-host\.ts"\)/);
  assert.match(entry, /host\.installRunManagerHost\(\);/, "the run manager is wired before an intake run starts");
  assert.match(entry, /shellBus\.publish\(\{ type: "goto-section", section: "conflicts", anchor: board\.factoryAnchor\(items\[0\]\.key\) \}\)/);
});

test("the detail edit form seeds from the first loaded detail, is not re-seeded by reloads while a field is open, and re-seeds when editing ends", () => {
  const detail = read("../IssueDetail.tsx");
  assert.match(detail, /if \(!detail\?\.issue\) return;\n\s*if \(editField !== null && seeded\.current\) return;\n\s*seeded\.current = true;/, "the first loaded detail always seeds; later reloads wait while a field is open");
  assert.match(detail, /\}, \[detail, issue, editField\]\);/, "the seeding effect re-runs when editing ends");
});
