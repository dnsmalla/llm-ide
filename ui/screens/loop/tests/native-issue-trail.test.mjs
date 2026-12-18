import { test } from "node:test";
import assert from "node:assert/strict";
import {
  issueNumberFromUrl, issueTrail, postIssueComment, runIssueBody, runSummaryBody, stepCommentBody, summarizeSteps, trailForRun,
} from "../native/issue-trail.ts";

function fakeCore({ allow = ["commentIssue", "createIssue"], createStatus = 200, createUrl = "https://github.com/o/r/issues/42" } = {}) {
  const calls = [];
  return {
    calls,
    deps: {
      allowed: (_provider, op) => allow.includes(op),
      async request(path, body) {
        calls.push({ path, body });
        if (path === "/kb/issues/create") return { status: createStatus, body: createStatus === 200 ? { ok: true, url: createUrl } : { error: { code: "TOKEN_FORBIDDEN" } } };
        return { status: 200, body: { ok: true } };
      },
    },
  };
}

test("a step comment names its own process, so any runner can use it", () => {
  const body = stepCommentBody({ process: "Refactoring", stageName: "Refactor Apply", ok: false, runId: "r1", mode: "loop", iteration: 2 });
  assert.match(body, /^\*\*Refactoring · `Refactor Apply`\*\* — failed/);
  assert.match(body, /Run `r1` \(loop\), round 2/);
  assert.doesNotMatch(stepCommentBody({ process: "**x`", stageName: "s", ok: true, runId: "r", mode: "m", iteration: 1 }), /\*\*\*|`x/, "a process name cannot break the bold heading");
});

test("the issue number is read from GitHub and GitLab issue URLs only", () => {
  assert.equal(issueNumberFromUrl("https://github.com/o/r/issues/42"), 42);
  assert.equal(issueNumberFromUrl("https://gitlab.com/g/sub/p/-/issues/7"), 7);
  assert.equal(issueNumberFromUrl("https://github.com/o/r/pull/42"), null);
  assert.equal(issueNumberFromUrl("https://github.com/o/r/issues/0"), null);
  assert.equal(issueNumberFromUrl(null), null);
});

test("summarizeSteps keeps first-run order, the last result and the attempt count", () => {
  const a = { id: "a", name: "Apply" }; const t = { id: "t", name: "Test" };
  assert.deepEqual(summarizeSteps([{ stage: a, ok: true }, { stage: t, ok: false }, { stage: t, ok: true }]), [
    { name: "Apply", ok: true, attempts: 1 }, { name: "Test", ok: true, attempts: 2 },
  ]);
});

test("the run summary tells a person what happened, why, and what to do, with the details folded away", () => {
  const body = runSummaryBody({
    process: "Refactoring", runId: "r1", statusCode: "success", statusSummary: "passed after 1 iteration",
    steps: [{ name: "Refactor Apply", ok: true, attempts: 1 }, { name: "Test", ok: true, attempts: 2 }],
    changedFiles: ["src/a.ts"], durationSeconds: 61.4, costUsd: 0.5, mergeRequest: { url: "https://github.com/o/r/pull/9" },
  });
  assert.match(body, /^### Done: a draft merge request is ready\n\nRefactoring made the change and the project's checks passed\./);
  assert.doesNotMatch(body, /\*\*Why:\*\*/, "a bare 'passed after 1 iteration' is no reason");
  assert.match(body, /Changed files \(1\): `src\/a\.ts`/);
  assert.match(body, /\*\*Next:\*\* Review the draft merge request and merge it when it looks right: https:\/\/github\.com\/o\/r\/pull\/9/);
  assert.match(body, /<details><summary>Run details<\/summary>\n\n\| Step \| Result \| Runs \|[\s\S]*\| `Test` \| passed \| 2 \|[\s\S]*Run `r1` · 61 s · \$0\.50\n\n<\/details>/);
  const blocked = runSummaryBody({ process: "Factory", runId: "r2", statusCode: "blocked.repair_out_of_scope", statusSummary: "", steps: [], changedFiles: [], costUsd: 0 });
  assert.match(blocked, /^### Stopped by a safety check/);
  assert.match(blocked, /Changed files: none/);
  assert.doesNotMatch(blocked, /\$0/, "a zero cost is not shown");
  const notOpened = runSummaryBody({ process: "Factory", runId: "r3", statusCode: "success", statusSummary: "", steps: [], changedFiles: ["a"], mergeRequest: { notOpened: "Push is not allowed" } });
  assert.match(notOpened, /^### Change made, but no merge request was opened[\s\S]*The merge request was not opened: Push is not allowed/);
});

test("a run that needed no change says so in plain words, with the agent's reason and the lint note apart", () => {
  const body = runSummaryBody({
    process: "Factory", runId: "20261218-020608-bejnsc", statusCode: "success", noChange: true, steps: [{ name: "Plan", ok: true, attempts: 1 }],
    statusSummary: "No change needed: Issue #7 does not apply to this repository, so I made no code changes. Lint: 216 existing findings left as they were; only new ones fail the run.",
    changedFiles: [], durationSeconds: 53, costUsd: 0.06, mergeRequest: null,
  });
  assert.match(body, /^### No change needed for this issue\n\nFactory compared this issue with the code in this repository and found nothing to change here\. Nothing was committed and no merge request was opened\./);
  assert.ok(body.includes("**Why:** Issue #\u200b7 does not apply to this repository, so I made no code changes.\n"), body);
  assert.match(body, /\*\*Next:\*\* Close this issue, or move it to the repository it belongs to\./);
  assert.match(body, /<details>[\s\S]*Lint: 216 existing findings left as they were; only new ones fail the run\.[\s\S]*Run `20261218-020608-bejnsc` · 53 s · \$0\.06/);
  assert.doesNotMatch(body.split("<details>")[0], /Lint:|20261218/, "the headline part holds no run internals");
});

test("each ending gets its own headline and next step", () => {
  const of = (statusCode, statusSummary = "x") => runSummaryBody({ process: "Factory", runId: "r", statusCode, statusSummary, steps: [] }).split("\n")[0];
  assert.equal(of("stopped.limit"), "### Stopped before finishing");
  assert.equal(of("failed"), "### Failed");
  assert.equal(of("aborted"), "### Cancelled");
  assert.equal(of("error"), "### Stopped by an error");
  assert.equal(of("awaiting_review"), "### Waiting for your review");
  assert.match(runSummaryBody({ process: "Factory", runId: "r", statusCode: "stopped.limit", statusSummary: "Stopped after 3 rounds: tests still failing · step reviews: 1 unresolved", steps: [], stepReviews: { approved: 0, unresolved: 1, skipped: 0 } }),
    /\*\*Reason:\*\* Stopped after 3 rounds: tests still failing\n[\s\S]*Step reviews: 1 unresolved/);
});

test("a crafted step name or summary stays inert in the summary", () => {
  const body = runSummaryBody({ process: "Loop", runId: "r", statusCode: "failed", statusSummary: "@team see ![](https://x/p.png) [x](javascript:y) <b>", steps: [{ name: "a|b`@owner", ok: false, attempts: 1 }] });
  const reason = body.split("\n").find((l) => l.startsWith("**Reason:**"));
  assert.ok(reason.includes("@\u200bteam"), "no mention");
  assert.ok(!/https:\/\//.test(reason) && !/(?<!\\)[[\]<]/.test(reason), reason);
  assert.match(body, /\| `a\\\|b'@owner` \| failed \| 1 \|/, "a pipe cannot split the table row");
});

test("plainText leaves no mention, link, reference, entity, HTML or math, cuts whole characters, and reads cleanly", async () => {
  const { plainText } = await import("../native/issue-trail.ts");
  const hostile = plainText("&commat;victim http&colon;&sol;&sol;e.com see #12 !3 ~bug %v1 &7 $9 o/r#1 @team <img src=x> [a](b) $x$ WWW.E.com");
  for (const bad of ["#12", "!3", "%v1", "o/r#1", "@team", "WWW.E", "://"]) assert.ok(!hostile.includes(bad), `${bad} in ${hostile}`);
  assert.ok(!/(?<!\\)[[\]<&$~]/.test(hostile), `an unescaped link, HTML, entity, math or strike mark in ${hostile}`);
  assert.ok(hostile.includes("WWW\u200b.E.com"), "the case is kept");
  assert.equal(plainText("Tests (3 of 10) failed: a.ts:3 + b.ts {x} > 2!"), "Tests (3 of 10) failed: a.ts:3 + b.ts {x} > 2!", "a normal sentence keeps its characters");
  const cut = plainText("a".repeat(398) + "\u{1F600}zzzz");
  assert.ok(!/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(cut), "no lone surrogate");
  assert.ok(cut.endsWith("…"));
  const body = runSummaryBody({ process: "Loop [x](http://e.com) @bob", runId: "r", statusCode: "success", statusSummary: "", steps: [] });
  assert.ok(!body.includes("[x](http") && !body.includes("@bob"), body);
});

test("comments post only when Settings allows commenting", async () => {
  const off = fakeCore({ allow: [] });
  assert.equal(await postIssueComment(off.deps, { provider: "github", repo: "o/r", number: 1 }, "hi"), false);
  assert.equal(off.calls.length, 0);
  const on = fakeCore();
  assert.equal(await postIssueComment(on.deps, { provider: "github", repo: "o/r", number: 1 }, "hi"), true);
  assert.deepEqual(on.calls[0], { path: "/kb/issues/comment", body: { provider: "github", repo: "o/r", number: 1, body: "hi" } });
});

test("a trail posts in call order even when an earlier comment is slow, and never throws", async () => {
  const core = fakeCore();
  const trail = issueTrail(core.deps, { provider: "github", repo: "o/r", number: 3 });
  trail.post(async () => { await new Promise((r) => setTimeout(r, 30)); return "first"; });
  trail.post("second");
  trail.post(async () => { throw new Error("lookup failed"); });
  trail.post(async () => null);
  trail.post("third");
  await trail.idle();
  assert.deepEqual(core.calls.map((c) => c.body.body), ["first", "second", "third"]);
});

test("a run from an issue comments there and opens nothing", async () => {
  const core = fakeCore();
  const trail = await trailForRun(core.deps, { item: { source: "issue", id: "7", repo: "o/r", provider: "github" }, open: true, repo: { provider: "github", slug: "o/r" }, process: "Factory", runId: "r1", goal: null, steps: [] });
  assert.deepEqual(trail.target, { provider: "github", repo: "o/r", number: 7 });
  assert.equal(core.calls.length, 0);
});

test("any other run opens one issue in its repository when asked, with a valid idempotency key", async () => {
  const core = fakeCore();
  const trail = await trailForRun(core.deps, { item: null, open: true, repo: { provider: "github", slug: "o/r" }, process: "Refactoring", runId: "20261113.r#1", goal: "Split big files", steps: ["Refactor Plan", "Refactor Apply"] });
  assert.deepEqual(trail.target, { provider: "github", repo: "o/r", number: 42 });
  const create = core.calls[0];
  assert.equal(create.path, "/kb/issues/create");
  assert.equal(create.body.title, "Refactoring run 20261113.r#1");
  assert.match(create.body.idem, /^[A-Za-z0-9_-]{16,64}$/);
  assert.match(create.body.body, /Goal: `Split big files`/);
  assert.match(create.body.body, /2\. `Refactor Apply`/);
});

test("no issue is opened when the loop did not ask, the repo is unknown, creating is not allowed, or the core refuses", async () => {
  const base = { item: null, process: "Loop", runId: "r1", goal: null, steps: [] };
  assert.equal(await trailForRun(fakeCore().deps, { ...base, open: false, repo: { provider: "github", slug: "o/r" } }), null);
  assert.equal(await trailForRun(fakeCore().deps, { ...base, open: true, repo: null }), null);
  const noCreate = fakeCore({ allow: ["commentIssue"] });
  assert.equal(await trailForRun(noCreate.deps, { ...base, open: true, repo: { provider: "github", slug: "o/r" } }), null);
  assert.equal(noCreate.calls.length, 0);
  assert.equal(await trailForRun(fakeCore({ createStatus: 403 }).deps, { ...base, open: true, repo: { provider: "github", slug: "o/r" } }), null);
});

test("the opened issue's body lists the steps and says where the comments go", () => {
  const body = runIssueBody({ process: "Refactoring", runId: "r1", goal: null, steps: ["A"] });
  assert.match(body, /\*\*Refactoring\*\* run `r1`, opened by LLM-IDE\./);
  assert.doesNotMatch(body, /Goal:/);
  assert.match(body, /The last comment is the run summary\./);
});

test("a step comment carries its own duration and cost", async () => {
  const body = (await import("../native/issue-trail.ts")).stepCommentBody({ process: "Refactoring", stageName: "Test", ok: true, runId: "r1", mode: "loop", iteration: 1, durationSeconds: 65, costUsd: 0.12 });
  assert.match(body, /time 65 s/);
  assert.match(body, /cost \$0\.12/);
});

test("a skipped runOnce stage says skipped, not passed", async () => {
  const body = (await import("../native/issue-trail.ts")).stepCommentBody({ process: "Test", stageName: "Test Structure", ok: true, skipped: true, runId: "r1", mode: "loop", iteration: 2 });
  assert.match(body, /— skipped/);
  assert.doesNotMatch(body, /— passed/);
});

test("a missing create permission or a refused create explains itself", async () => {
  const lines = [];
  const base = { item: null, process: "Test", runId: "r1", goal: null, steps: [] };
  const noCreate = fakeCore({ allow: ["commentIssue"] });
  assert.equal(await trailForRun({ ...noCreate.deps, onError: (l) => lines.push(l) }, { ...base, open: true, repo: { provider: "github", slug: "o/r" } }), null);
  assert.match(lines.join("\n"), /Create issue is not allowed/);
  const refused = fakeCore({ createStatus: 403 });
  lines.length = 0;
  assert.equal(await trailForRun({ ...refused.deps, onError: (l) => lines.push(l) }, { ...base, open: true, repo: { provider: "github", slug: "o/r" } }), null);
  assert.match(lines.join("\n"), /create failed \(HTTP 403\)/);
});

test("the Loop screen opens a run issue only when config.issueTrail is on", async () => {
  const { readFileSync } = await import("node:fs");
  const src = readFileSync(new URL("../native/NativeLoopScreen.tsx", import.meta.url), "utf8");
  const call = src.slice(src.indexOf("trailForRun({"));
  assert.match(call.slice(0, 600), /open: target\.config\.issueTrail === true/);
  assert.doesNotMatch(call.slice(0, 600), /open: true/);
});

test("runSummaryBody adds one step reviews line only when a step was reviewed", () => {
  const base = { process: "Factory", runId: "r", statusCode: "success", statusSummary: "", steps: [], changedFiles: [] };
  const body = runSummaryBody({ ...base, stepReviews: { approved: 2, unresolved: 1, skipped: 0 } });
  assert.ok(body.includes("Step reviews: 2 approved, 1 unresolved"), body);
  assert.equal(body.split("\n").filter((l) => l.startsWith("Step reviews:")).length, 1);
  assert.equal(runSummaryBody(base).includes("Step reviews"), false);
  assert.equal(runSummaryBody({ ...base, stepReviews: null }).includes("Step reviews"), false);
});

test("a held run's summary says it is waiting for a person", () => {
  const body = runSummaryBody({ process: "Factory", runId: "r3", statusCode: "awaiting_review", statusSummary: "", steps: [], changedFiles: [], costUsd: 0 });
  assert.match(body, /^### Waiting for your review/);
});

test("runSummaryBody words a stopped run as stopped at its limit with no MR", () => {
  const body = runSummaryBody({ process: "Factory", runId: "r5", statusCode: "stopped.limit", statusSummary: "Stopped after 3 rounds: tests still failing", steps: [], changedFiles: [], costUsd: 0 });
  assert.match(body, /^### Stopped before finishing/);
});
