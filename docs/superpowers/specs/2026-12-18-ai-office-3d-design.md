# AI Office 3D — design

**Status:** Approved design, 2026-12-18. Implementation plan pending.

**Goal:** Add an **AI Office** tab to the desktop Duet workspace: a constrained-orbit 3D office where the same per-project agents as Agent meeting sit at desks. Clicking a desk opens that agent's role and lets the user ask it a question through the existing meeting answer path. The user can also start an Agent meeting from the office.

**Not in scope:** task assignment or issue pipelines, multiple floors or cross-project offices, first-person navigation, voice in the office, saving office Q&A as a Library meeting, or merging Hub Agent into the 3D scene.

## Context

Duet currently has three tabs: Meeting capture, Agent meeting and Hub Agent. Agent meeting already owns the per-project agent model:

- `ui/screens/meeting/agents.ts` defines `MeetingAgents`: Docs, Code, Graph, Self-Heal, and custom folder agents, up to eight (`MAX_AGENTS`).
- Agents are stored per project in `localStorage` under a shared key prefix.
- `ui/screens/meeting/meeting-model.ts` exposes `askAgent`, the existing per-agent question path; `ui/screens/meeting/index.tsx` wires it to the core with `registeredProjectId`.
- The existing interactive meeting lets a user call an agent by name; the agent-to-agent meeting is a separate core task.
- The desktop already depends on `three` 0.185.1. There is no React Three Fiber dependency and none is needed.

## Research

The design borrows the persistent, role-based team workspace idea, not a new agent runtime or issue pipeline:

- [adrianeyre/ai-office](https://github.com/adrianeyre/ai-office) is a 3D office where each repository is a floor, with a manager, role agents (coder, reviewer, QA, docs, designer), clickable desks/monitors, a manager chat, an issue pipeline and token caps. The 3D office is the presentation of a team workspace.
- [Microsoft Office at Ignite 2026](https://blogs.windows.com/japan/2026/11/19/office-at-ignite-2026-from-apps-to-agentic-system-of-work/) describes Office moving from apps to an agentic system of work.
- [Claude Cowork](https://support.claude.com/es/articles/13345190-comienza-con-claude-cowork) puts an agent to work in a folder.
- [Qwen Office 2.0](https://news.qq.com/rain/a/20261109A0C8G100) is built around people and agents collaborating in groups.

LLM-IDE already has the useful primitives: project-scoped agents, evidence sources, role skills, a current-question path, and a saved Agent meeting. AI Office is a new way to see and call those same agents, not a new backend.

## Decisions

| Decision | Choice | Why |
|---|---|---|
| Placement | Fourth desktop Duet tab: Meeting capture · Agent meeting · **AI Office** · Hub Agent | Keeps the existing workspace model and uses the same auto_tasks feature gate as Agent meeting |
| Platforms | Desktop Duet, including SSH; not the iPhone Duet/Hub surface | The iPhone Duet is the Hub Agent chat surface, not the desktop three-pane workspace |
| Agent source | Shared per-project `MeetingAgents` roster | No duplicate list; adding or editing an agent in either Agent meeting or AI Office changes the same roster |
| Scene | One open-plan 3D floor, up to eight desks | Fits `MAX_AGENTS`; empty desks can offer Add agent |
| Camera | Constrained isometric/orbit diorama, initial isometric view | A 3D office that remains a work surface: no walking or free camera |
| Renderer | Three.js already in the desktop build; procedural geometry | No new dependency, no external asset licensing, no asset pipeline |
| Agent ask | Existing `askAgent` flow, one selected agent at a time | Reuses the core task, role skills and evidence; no second model pipeline |
| Meeting launch | Office requests the existing Agent meeting tab to start | No separate meeting engine and no second model call path |
| Office chat storage | Component state only for the first version | Saving Q&A as a Library meeting is a separate product decision |
| Task queue | None | Task assignment is explicitly outside this design |

## User experience

### Tab and scene

- The **AI Office** tab is added when the Agent meeting feature is available. It is lazy-loaded; Three.js is not in the Duet shell chunk.
- The tab shows an open-plan office: a floor, back wall/windows, desks, chairs, monitors and one low-poly avatar per agent. The scene is procedural and theme-aware; it uses no external models or images.
- The initial camera is isometric. The user can rotate slightly and zoom within bounds; the camera cannot leave the room or go first-person.
- The agents occupy desks in roster order. Up to eight desks are shown; unused desks remain empty and can offer **Add agent**.
- Hovering a desk highlights it. Clicking a desk/avatar selects the agent. The selected agent is also highlighted in the accessible roster list.
- Status is local and honest: available, Answering while that agent's office query is in flight, and an error state when the query fails. The office does not claim to observe a meeting running in another tab.

### Agent panel

Selecting a desk shows the agent on its wall screen, and its actions in a non-modal command bar docked at the bottom of the stage (the room stays interactive) with:

- the agent's name, source, folder (for a folder agent), skill and optional output template;
- an **Ask** box and the conversation for that agent;
- **Edit agent**, **Remove agent** and **Add agent** controls using the shared editor;
- **Open Agent meeting** and **Start agent meeting** actions.

The Ask box calls the existing `askAgent` path with `meetingArgs(agents)` and the selected agent's conversation history. Only that agent responds. The panel handles the existing project-folder permission refusal with the same allow-and-retry path as Agent meeting, and shows core/model errors without pretending the answer exists. The office does not run the Moderator or the agent-to-agent meeting itself.

**Start agent meeting** switches to the Agent meeting tab and starts the existing meeting with the current shared roster. **Open Agent meeting** switches without starting. Starting is an explicit click and runs no model work until the Agent meeting starts.

### Adding and editing agents

- The roster stays the shared per-project Agent meeting roster. Adding or editing from AI Office uses the same validation and skill/template fields as Agent meeting; changes appear in both tabs.
- Removing the last agent is refused, as in Agent meeting. Removing the selected agent empties its desk and clears the selection.
- Empty desks offer Add agent. New agent creation is disabled at eight agents.
- Shared roster updates are announced in the same window so a mounted Agent meeting or Office panel refreshes. An already-running meeting keeps the roster it started with.

## Architecture

### Files and boundaries

- `ui/screens/live/LiveTabs.tsx`
  - add the `office` tab, its icon and panel, and a start/open-meeting handshake for the Agent meeting tab;
  - keep all panels mounted, as Duet does now.
- `ui/screens/live/index.tsx`
  - lazy-load the office component;
  - gate it with the same `agentOn`/auto_tasks availability as Agent meeting;
  - pass `active`, `projectRoot`, `mode`, the open/start-meeting callbacks and the office dependencies.
- `ui/screens/live/OfficeScreen.tsx` (new)
  - selection, agent panel, Ask state, accessibility roster and WebGL fallback;
  - owns the `askAgent` call and the shared roster subscription.
- `ui/screens/live/office-scene.ts` (new)
  - Three.js scene setup, procedural room/desks/avatars, constrained `OrbitControls`, raycasting, hover/selection callbacks, resize and disposal;
  - receives agent data and selection state from React, never reads storage or calls the core.
- `ui/screens/live/office-model.ts` (new)
  - pure desk layout for 0–8 agents, tone/name/selection helpers, ask-state transitions and history limits; testable without WebGL.
- `ui/screens/live/office.css` (new)
  - office layout, panel and fallback styles using the app’s theme tokens.
- `ui/screens/meeting/AgentRoster.tsx` (new, or an equivalent extraction)
  - extract the existing agent editor and roster controls from `MeetingScreen.tsx` so Agent meeting and AI Office share one implementation.
- `ui/screens/meeting/agents.ts`
  - add a same-window change event and subscription helper; `writeAgents` emits it after a successful write.
- `ui/screens/meeting/MeetingScreen.tsx` / `index.tsx`
  - use the extracted agent editor;
  - accept the office’s start-meeting request through a narrow prop/signal and start only once the panel is visible and the project is open.

No extension route, core API, task registry or schema change is needed. `askAgent`, `meetingModelLabel`, `registeredProjectId`, `allowProjectFolder`, `readAgents`, `writeAgents` and `meetingArgs` remain the sources of truth.

### Rendering lifecycle

- The office chunk loads on first tab open. The scene mounts only while the tab has been opened and is visible.
- Animation pauses when the tab is hidden or the app section is inactive; the scene disposes renderer resources, controls and event listeners on unmount.
- Device pixel ratio is capped, geometry is low-poly/procedural, and the scene is a single floor for at most eight desks.
- If WebGL is unavailable, initialization fails, or the context is lost, the tab renders the same roster as a 2D desk grid with the same select/add/edit/ask actions. The 3D canvas is never the only way to reach an agent.

### Accessibility

- The 3D canvas is decorative; an accessible roster list contains each agent, its source/skill detail, and the same select/add/edit/ask controls.
- Keyboard users can move through the roster; selecting a roster row selects the same agent as clicking its desk.
- Reduced motion stops idle animation and camera easing.
- Markers (name, selection, answering/error status) must not rely on color alone.
- The office uses existing theme tokens and light/dark themes.

## Testing

- Pure `office-model` tests: 0–8 agents map to stable desks; selection clears when an agent disappears; ask state moves idle → asking → answered/error; history is bounded.
- Roster-sync tests: `writeAgents` emits, subscribers receive the project-scoped change, and a damaged storage value still falls back as today.
- Office behavior tests: add/edit/remove uses the shared editor and validation; removing the selected agent clears the panel; empty desk opens Add agent; last-agent removal is refused.
- Duet tests: the office tab appears only when Agent meeting is available; it is absent without auto_tasks; its panel stays mounted; open/start-meeting signals are consumed once.
- Fallback/accessibility source or component tests: the accessible roster remains when WebGL fails; canvas initialization is guarded; no render loop runs while hidden.
- Ask path tests: the office sends the selected agent name, shared profiles and bounded history; a folder refusal offers the existing allow step; errors do not render a fake answer.
- Gates: desktop typecheck, UI lint, the relevant UI node tests, the Tauri build, and a manual check in the running app (tab, desk selection, ask, add agent, no-WebGL/failure behavior).

## Risks and mitigations

| Risk | Mitigation |
|---|---|
| WebGL unavailable or slow in a WebView | 2D roster fallback; pause rendering when hidden; cap DPR; low-poly scene |
| Desk/label click targets are hard to use | Accessible roster is equivalent; hover/selection feedback; generous desk hit boxes |
| Roster edits in one tab do not reach the other | Same-window storage event plus subscription; tests for both directions |
| Start-meeting request races tab mount | Pending request in LiveTabs consumed once by Agent meeting after it mounts |
| Agent meeting keeps an old roster during a running meeting | Documented behavior: the running meeting keeps its starting roster; edits apply to the next meeting |
| Bundle size/perf from Three.js | Lazy office chunk; Three.js is already a desktop dependency; one scene only |
| Office Q&A blurs into the saved meeting record | Office conversations are component state only; no Library save in this version |
| 3D scene becomes ornamental and inaccessible | The roster and all actions work without the canvas; manual keyboard/reduced-motion checks |

## Revision 2026-12-19: full-bleed command room

After using the first version, the user asked for the AI Office to be a full-bleed 3D room with no persistent right inspector, bottom roster or page header. This supersedes the earlier panel layout while keeping the shared roster, Ask path and meeting handoff:

- The 3D command room fills the AI Office content area. The Duet tab rail and app toolbar remain; only a compact floating Agents button sits over the scene.
- The wall screens carry the overview: project, workstations occupied out of eight, available/answering/error counts, the complete up-to-eight roster with real statuses, and the selected agent's focus, skill and status.
- Selecting a workstation shows its profile and latest exchange on the largest wall screen and opens an on-demand, non-modal command bar with the Ask conversation, Edit/Remove and Open/Start meeting. The Agents button opens the accessible roster dialog for Select/Edit/Remove/Add and meeting actions. Empty seats still open Add agent.
- The scene is a round command table with eight workstations, real-data canvas dashboards, a dark neon theme for dark/midnight and a daylight theme for light. It observes `data-theme` while mounted.
- WebGL failure shows the accessible roster as a full-screen fallback. Overlays are app-level modals (fixed backdrop, focus trap/restore); Add/Edit close lower overlays before opening the shared AgentDialog.
- The accessible roster, dialog focus, completed-answer announcements, reduced motion, context-loss handling and the existing meeting/voice handoff remain requirements.
