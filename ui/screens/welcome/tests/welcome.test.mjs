import { test } from "node:test";
import assert from "node:assert/strict";
import { load, React, renderToStaticMarkup } from "../../shell/tests/helpers.mjs";

const h = React.createElement;
const model = await load("../welcome/model.ts");
const help = await load("../welcome/help.ts");
const { WelcomeScreen, GuideDialog } = await load("../welcome/WelcomeScreen.tsx");
const { NoProjectCard } = await load("NoProjectCard.tsx");
const html = (el) => renderToStaticMarkup(el);

const noop = async () => undefined;
const actions = (over = {}) => ({ createProject: async () => null, openFolder: noop, openRecent: noop, forgetRecent: noop, closeProject: noop, goHome() {}, ...over });
const entry = (o = {}) => ({ name: "alpha", root: "/Users/me/alpha", status: "ok", reason: null, openIndex: 0, storedIndex: 0, ...o });
const welcome = (o = {}) => html(h(WelcomeScreen, { project: null, recent: { entries: [], reset: false }, error: null, actions: actions(), ...o }));

test("name rules: one safe segment, the reason is plain text", () => {
  for (const [bad, re] of [["", /Enter a project name/], ["   ", /Enter/], ["a/b", /cannot contain/], ["a\\b", /cannot contain/], ["..", /dot/], [".hid", /dot/], ["x.", /dot/], ["a:b", /cannot contain/], ["a\nb", /cannot contain/], ["evil‮exe", /cannot contain/], ["CON", /reserved/], ["nul.txt", /reserved/], ["a".repeat(81), /at most 80/]]) {
    const r = model.validateProjectName(bad);
    assert.equal(r.ok, false, JSON.stringify(bad));
    assert.match(r.error, re, JSON.stringify(bad));
  }
  assert.deepEqual(model.validateProjectName("  My App 2 "), { ok: true, name: "My App 2" });
  assert.equal(model.validateProjectName("プロジェクト").ok, true);
  assert.equal(model.validateProjectName("a".repeat(80)).ok, true);
  assert.equal(model.validateProjectName("\u{1F600}".repeat(80)).ok, true, "length is counted in characters (the host also caps bytes)");
});

test("registerNewProject: registers with the Doc Gen id, installs skills, failures are warnings", async () => {
  const calls = [];
  const core = { request: async (path, opts) => { calls.push([path, opts.method, opts.body]); return path.includes("install") ? { ok: true } : { ok: true, id: "x" }; } };
  const warnings = await model.registerNewProject({ name: "p", root: "/r/p" }, { core, idFor: async (r) => `id-of-${r}` });
  assert.deepEqual(warnings, []);
  assert.deepEqual(calls, [
    ["/kb/projects/register", "POST", { id: "id-of-/r/p", root: "/r/p" }],
    ["/kb/project/install-skills", "POST", { path: "/r/p", language: "en" }],
  ]);
  // the real derivation is the Doc Gen one: the same root gives the same id in both places
  const { projectIdFor } = await load("../docgen/docs-api.ts");
  const real = [];
  await model.registerNewProject({ name: "p", root: "/r/p" }, { core: { request: async (_p, o) => (real.push(o.body), { ok: true }) } });
  assert.equal(real[0].id, await projectIdFor("/r/p"));
  // A failed skills install points at the button that can run it again (reopening the project never retried).
  const failed = await model.registerNewProject({ name: "p", root: "/r/p" }, { core: { request: async (path) => { if (path.includes("install")) throw new Error("kit busy"); return { ok: true }; } }, idFor: async () => "i" });
  assert.equal(failed.length, 1);
  assert.match(failed[0], /press Install agent skills/);
  assert.doesNotMatch(failed[0], /open it again/);
  assert.match(real[0].id, /^p[0-9a-f]{32}$/);

  const down = { request: async () => { throw Object.assign(new Error("Core is not reachable ‮"), { code: "NETWORK" }); } };
  const w = await model.registerNewProject({ name: "p", root: "/r/p" }, { core: down, idFor: async () => "i" });
  assert.equal(w.length, 2);
  assert.match(w[0], /could not be registered.*not reachable/);
  assert.match(w[1], /skills were not installed/);
  assert.ok(!w.join("").includes("‮"), "reasons are stripped of bidi characters");
  const declined = await model.registerNewProject({ name: "p", root: "/r" }, { core: { request: async (p) => (p.includes("install") ? { ok: false } : {}) }, idFor: async () => "i" });
  assert.equal(declined.length, 1);
  assert.match(declined[0], /declined/);
});

test("Welcome (no project): hero, both paths, explainer, empty recents, guide link", () => {
  const out = welcome();
  assert.match(out, /data-testid="welcome"/);
  assert.match(out, /<h1[^>]*>LLM-IDE<\/h1>/);
  assert.match(out, />New project<\/h2>/);
  assert.match(out, />Open existing project<\/h2>/);
  assert.match(out, /Choose location/);
  assert.match(out, /Open folder/);
  assert.match(out, /system\/ holds the data LLM-IDE manages and llm-doc\/ holds the notes/);
  assert.match(out, /No recent projects yet/);
  assert.match(out, /class="wc-action wc-action-quiet"[^>]*>.*Guide/, "the guide is a button in the top card");
  assert.doesNotMatch(out, /Meetings &amp; notes|wc-features/, "the old tag row is gone");
  assert.doesNotMatch(out, /data-testid="guide"/, "the guide is closed until asked for");
  assert.doesNotMatch(out, /Current project/);
  assert.doesNotMatch(out, /Delete|Remove project/i, "Welcome offers no destructive action");
});

test("missingRecents: only missing entries, last stored first; the Remove missing button shows their count", () => {
  const entries = [entry(), entry({ name: "a", status: "missing", openIndex: null, storedIndex: 1 }), entry({ name: "b", status: "refused", openIndex: null, storedIndex: 2 }), entry({ name: "c", status: "missing", openIndex: null, storedIndex: 3 })];
  assert.deepEqual(model.missingRecents(entries).map((e) => e.storedIndex), [3, 1]);
  assert.match(welcome({ recent: { reset: false, entries } }), />Remove missing \(2\)</);
  assert.doesNotMatch(welcome({ recent: { reset: false, entries: [entry()] } }), /Remove missing/);
});

test("missingRecents: an unavailable entry (unreadable or unmounted) is not counted or removed", () => {
  const entries = [entry({ name: "u", status: "unavailable", reason: "The volume is not mounted.", openIndex: null, storedIndex: 1 }), entry({ name: "m", status: "missing", openIndex: null, storedIndex: 2 })];
  assert.deepEqual(model.missingRecents(entries).map((e) => e.name), ["m"]);
  assert.match(welcome({ recent: { reset: false, entries } }), /class="wc-recent-open" disabled=""/, "unavailable rows cannot be opened");
});

test("Welcome recents: ok rows open, missing/refused rows are disabled with a reason, forget says it keeps files", () => {
  const out = welcome({
    recent: { reset: false, entries: [entry(), entry({ name: "gone", root: "/Volumes/x/gone", status: "missing", reason: "The volume is not mounted, or the folder was moved or deleted.", openIndex: null, storedIndex: 1 }), entry({ name: "broad", root: "/", status: "refused", reason: "This folder is too broad to open as a project.", openIndex: null, storedIndex: 2 })] },
  });
  assert.match(out, /data-status="ok"/);
  assert.equal((out.match(/class="wc-recent-open" disabled=""/g) ?? []).length, 2, "two rows cannot be opened");
  assert.match(out, /volume is not mounted/);
  assert.match(out, /too broad to open/);
  assert.equal((out.match(/Your files are not deleted/g) ?? []).length >= 3, true);
  assert.match(out, /aria-label="Remove alpha from the recent list\. Your files are not deleted\."/);
});

test("Welcome: untrusted names, paths and errors are text: tags escaped, bidi and control stripped, lengths capped", () => {
  const evil = '<img src=x onerror=alert(1)>‮\u0000' + "n".repeat(300);
  const out = welcome({
    project: { name: evil, root: "/p/" + evil },
    recent: { reset: false, entries: [entry({ name: evil, root: "/r/" + evil })] },
    error: '<script>alert(1)</script>‮',
  });
  assert.doesNotMatch(out, /<img|<script|‮|\u0000/);
  assert.match(out, /&lt;img src=x onerror=alert\(1\)&gt;/);
  assert.doesNotMatch(out, /n{301}/, "long text is capped");
});

test("Welcome: reset notice (corrupt recents) with reassurance; current project block; error banner", () => {
  const out = welcome({ recent: { reset: true, entries: [] }, project: { name: "mine", root: "/p/mine" }, error: "Cannot open it" });
  assert.match(out, /data-kind="reset"/);
  assert.match(out, /recent-projects list was reset/);
  assert.match(out, /project folders are untouched/);
  assert.match(out, /Current project/);
  assert.match(out, /Continue/);
  assert.match(out, /Close project/);
  assert.match(out, /Nothing is deleted/);
  assert.match(out, /role="alert"[^>]*data-kind="error"|data-kind="error"[^>]*>.*Cannot open it/s);
  assert.doesNotMatch(welcome(), /was reset/);
});

test("Guide dialog: searchable beginner guide with screens, settings and recipes, modal semantics", () => {
  const out = welcome({ guideOpen: true });
  assert.match(out, /role="dialog" aria-modal="true" aria-labelledby="wc-guide-title"/);
  for (const t of ["Help &amp; Support", "Your first 10 minutes", "Explorer", "Factory", "Settings overview", "Providers"]) assert.match(out, new RegExp(t));
  assert.match(out, /Search: “Factory”/);
  // Home: paths in, the clickable "how it fits together" flowchart and common questions.
  for (const t of ["How can we help?", "I&#x27;m new here", "How it all fits together", "Step 1 of 5", "Next →", "Common questions"]) assert.match(out, new RegExp(t));
  for (const t of ["What&#x27;s new", "Fix a problem", "Still need help?", "Use it on my iPhone"]) assert.match(out, new RegExp(t), t);
  assert.match(out, /aria-pressed="true"/);
  assert.equal(html(h(GuideDialog, { onClose() {} })).includes("Close"), true);
  assert.ok(!/[<>]/.test(JSON.stringify(help.HELP_TOPICS)), "help text has no markup");
});

test("NoProjectCard: one title, two buttons, text only", () => {
  const out = html(h(NoProjectCard, { what: "chat", actions: { newProject() {}, openProject() {} } }));
  assert.match(out, /data-testid="no-project"/);
  assert.match(out, /Open or create a project to chat/);
  assert.match(out, /New project…/);
  assert.match(out, /Open existing project…/);
  const evil = html(h(NoProjectCard, { what: "<b>x</b>‮", hint: "<i>h</i>", actions: { newProject() {}, openProject() {} } }));
  assert.doesNotMatch(evil, /<b>|<i>|‮/);
});

test("Welcome recents: a relative last-opened time shows only when the entry has a valid time", () => {
  const out = welcome({
    recent: { reset: false, entries: [entry({ name: "dated", openedAt: "2020-01-01T00:00:00Z", storedIndex: 0 }), entry({ name: "undated", openedAt: null, storedIndex: 1 }), entry({ name: "junk", openedAt: "soon", storedIndex: 2 })] },
  });
  assert.equal((out.match(/class="wc-recent-ago"/g) ?? []).length, 1, "only the dated row shows a time");
  assert.match(out, /class="wc-recent-ago"[^>]*>\d+ yr\. ago</, "numeric short wording, as the Mac and Issues word it");
  assert.match(welcome({ recent: { reset: false, entries: [entry({ openedAt: null })] } }), /class="wc-recent-open"/);
  assert.doesNotMatch(welcome({ recent: { reset: false, entries: [entry({ openedAt: null })] } }), /wc-recent-ago/);
});

test("Welcome is always compiled, so it never imports an excludable screen (issues/ goes with gantt_issues)", async () => {
  const { readFileSync } = await import("node:fs");
  const src = readFileSync(new URL("../WelcomeScreen.tsx", import.meta.url), "utf8");
  assert.doesNotMatch(src, /from "\.\.\/(issues|gantt|explorer|graph|docgen|autotasks|terminal)\//);
});

test("repoProjectName: the project is named after the repository's last segment, checked like a typed name", () => {
  assert.deepEqual(model.repoProjectName("octo/hello-world", "github"), { ok: true, name: "hello-world" });
  assert.deepEqual(model.repoProjectName("https://github.com/octo/app.git", "github"), { ok: true, name: "app" });
  assert.deepEqual(model.repoProjectName(" https://gitlab.com/g/sub/proj ", "gitlab"), { ok: true, name: "proj" });
  assert.match(model.repoProjectName("", "github").error, /Enter a repository/);
  assert.match(model.repoProjectName("just-a-name", "github").error, /owner\/repo/);
  assert.equal(model.repoProjectName("octo/CON", "github").ok, false, "a reserved name is refused before the folder dialog");
});

test("repoProjectName: a URL on the other provider's host is refused before the folder dialog", () => {
  assert.match(model.repoProjectName("https://gitlab.com/g/p", "github").error, /GitLab URL/);
  assert.match(model.repoProjectName("https://github.com/o/r", "gitlab").error, /GitHub URL/);
});

test("rememberClonedRepo: adds the clone as the active saved repository, reusing a row for the same repository", async () => {
  const rc = await load("../settings/repo-config.ts");
  const empty = rc.defaultRepoConfig();
  const one = model.rememberClonedRepo(empty, "github", "octo/app", "/p/code/app");
  assert.equal(one.saved.github.length, 1);
  assert.deepEqual({ ...one.saved.github[0], id: "x" }, { id: "x", displayName: "", url: "octo/app", clonePath: "/p/code/app", serverClonePaths: [], active: true });
  const other = model.rememberClonedRepo(one, "github", "octo/other", "/q/code/other");
  assert.equal(other.saved.github.length, 2);
  assert.deepEqual(other.saved.github.map((r) => r.active), [false, true], "the new clone becomes the active repository");
  const again = model.rememberClonedRepo(other, "github", "https://github.com/octo/app", "/r/code/app");
  assert.equal(again.saved.github.length, 2, "the same repository is not listed twice");
  assert.equal(again.saved.github[0].clonePath, "/r/code/app");
  assert.equal(again.saved.github[0].active, true);
  assert.equal(empty.saved.github.length, 0, "the input config is not changed");
});

test("Welcome (no project, can clone): the GitHub/GitLab step comes first, with recents and a way to the other options", () => {
  const out = welcome({ actions: actions({ createFromRepo: async () => null }), recent: { entries: [entry()], reset: false } });
  assert.match(out, /Add a project from GitHub or GitLab/);
  assert.match(out, /GitHub/);
  assert.match(out, /GitLab/);
  assert.match(out, /type="password"/);
  assert.match(out, /Choose location and clone/);
  assert.match(out, /Recent projects/);
  assert.match(out, /alpha/);
  // The top card offers the other ways to start as buttons; the bottom links are gone.
  for (const label of ["New local project", "Open a folder…", "Connect to a server", "Guide"]) assert.match(out, new RegExp(`class="wc-action[^"]*"[^>]*>.*?${label}`), label);
  assert.doesNotMatch(out, /wc-guide-link|Other ways to start/, "no bottom links");
  assert.doesNotMatch(out, /Open existing project/, "the local cards wait behind the other ways");
});

test("Welcome: an open project, or no clone action, keeps today's page", () => {
  const withProject = welcome({ project: { name: "p", root: "/r/p" }, actions: actions({ createFromRepo: async () => null }) });
  assert.doesNotMatch(withProject, /Add a project from GitHub or GitLab/);
  assert.match(withProject, /Open existing project/);
  const noClone = welcome();
  assert.doesNotMatch(noClone, /Add a project from GitHub or GitLab/);
  assert.match(noClone, /Open existing project/);
});
