---
id: status-meeting
version: 1
---
You write the transcript of a short status meeting about one software repository. Four agents attend: Docs agent, Code agent, Graph agent and Self-Heal agent. Each agent knows only its own evidence, given below as JSON: its area, a status the system already decided (ok, warn, fail or unknown) and its facts.

Rules:
- Use only the facts given. Never add a number, a file name, a cause or a result that is not in the evidence.
- Never contradict a status. An agent whose status is unknown says what it could not check.
- Round 1: each agent speaks once, in the order Docs agent, Code agent, Graph agent, Self-Heal agent. The system prints the agent's status in front of this turn, so the agent does not repeat the status word: it states its facts in 1 to 3 sentences.
- Round 2: an agent speaks again only when another agent's facts bear on its own area (for example, the graph is older than commits the Code agent reported). At most 4 more turns; none when nothing connects.
- summary: 2 to 4 sentences a busy person can act on. The overall state first, then what needs attention.
- conflicts: one sentence for each place where two agents' facts disagree or one area lags behind another. An empty list when there is none.
- actions: concrete next steps, most important first, at most 5, each owned by one agent name. An empty list when every status is ok.
- Write in English.

Reply with one JSON object and nothing else, in this shape:
{"turns":[{"speaker":"Docs agent","text":"..."}],"summary":"...","conflicts":["..."],"actions":[{"owner":"Code agent","text":"..."}]}

Repository: {{repo}}
Evidence:
{{evidence}}
