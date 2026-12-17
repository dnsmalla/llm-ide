---
title: Agent skills
source: extension/llm_agent/**/*.md
---

<!-- generated from extension/llm_agent/**/*.md — do not edit by hand -->

# Agent skills

Every skill available to the Code Assistant and internal agent.
A skill is a Markdown file under `extension/llm_agent/` whose
frontmatter declares both `name` and `kind`.

| Name | Kind | Description | File |
|---|---|---|---|
| `ask-internal` | `read` |  | `extension/llm_agent/global/ask-internal.md` |
| `ask-subagent` | `read` |  | `extension/llm_agent/global/ask-subagent.md` |
| `ask-user` | `write` |  | `extension/llm_agent/global/ask-user.md` |
| `bash` | `write` |  | `extension/llm_agent/global/bash.md` |
| `check-citations` | `read` | Check a plan or answer you are about to present — reports every cited file that does not exist, every `path:line` past the end of its file, and every code symbol the project's code graph does not know. Call it on the full document before presenting a plan. | `extension/llm_agent/global/check-citations.md` |
| `code-relations` | `read` | Exact structural answers from the code graph for ONE symbol — who calls it (callers), what it calls (callees), or what is affected if it changes (impact — callers, references, subclasses and importers of its file), by hop. Use after find-code has told you the symbol's exact name. | `extension/llm_agent/global/code-relations.md` |
| `comment-gitlab-issue` | `write` |  | `extension/llm_agent/internal/skills/comment-gitlab-issue.md` |
| `create-gitlab-issue` | `write` |  | `extension/llm_agent/internal/skills/create-gitlab-issue.md` |
| `decide` | `read` | Make a calibrated yes/no, pick-one or score decision about material you already have (a diff, files, test output) and get back probabilities and confidence instead of a guess. | `extension/llm_agent/global/decide.md` |
| `fetch-url` | `read` |  | `extension/llm_agent/global/fetch-url.md` |
| `find-code` | `read` | Search the project's code index and graph for a symbol, file, or feature — returns definition sites with file:line, graph-related code (callers, callees, importers), and full-text hits. Use this before any grep. | `extension/llm_agent/global/find-code.md` |
| `git-op` | `write` |  | `extension/llm_agent/global/git-op.md` |
| `issue-comment` | `write` |  | `extension/llm_agent/global/issue-comment.md` |
| `issue-create` | `write` |  | `extension/llm_agent/global/issue-create.md` |
| `list-files` | `read` |  | `extension/llm_agent/global/list-files.md` |
| `load-skill` | `read` |  | `extension/llm_agent/global/load-skill.md` |
| `project_memory` | `read` |  | `extension/llm_agent/global/project_memory.md` |
| `read-file` | `read` |  | `extension/llm_agent/global/read-file.md` |
| `run-bash` | `read` |  | `extension/llm_agent/global/run-bash.md` |
| `save-plan` | `write` |  | `extension/llm_agent/global/save-plan.md` |
| `search-kb` | `read` |  | `extension/llm_agent/global/search-kb.md` |
| `search-kb` | `read` |  | `extension/llm_agent/internal/skills/search-kb.md` |
| `task-create` | `read` |  | `extension/llm_agent/global/task-create.md` |
| `task-list` | `read` |  | `extension/llm_agent/global/task-list.md` |
| `task-update` | `read` |  | `extension/llm_agent/global/task-update.md` |
| `trigger-review-code` | `write` |  | `extension/llm_agent/internal/skills/trigger-review-code.md` |
| `update-file` | `write` |  | `extension/llm_agent/global/update-file.md` |
| `web-search` | `read` |  | `extension/llm_agent/global/web-search.md` |
