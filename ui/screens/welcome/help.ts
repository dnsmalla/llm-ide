// Beginner Help & Guide. Every toolbar screen and every Settings group has an entry; tests check coverage against
// the live registries. Plain text only: the dialog renders it as text, and diagrams are CSS boxes, never HTML.
import type { SectionId } from "../shell/sections.ts";

export type HelpGroup = "Start here" | "Screens" | "Settings" | "Recipes";

/** One box of an interactive flowchart: a short label and the plain explanation shown when it is picked. */
export interface FlowNode {
  label: string;
  detail: string;
  /** start = where you begin, step = something you do, check = the app checks or waits, end = the result. */
  tone?: "start" | "step" | "check" | "end";
}
export interface HelpFaq { q: string; a: string }

export interface HelpTopic {
  id: string;
  group: HelpGroup;
  title: string;
  what: string;
  steps: readonly string[];
  example?: string;
  diagram?: "map" | "project" | "factory" | "settings" | "terminal" | "issue";
  /** The screen this topic belongs to; the guide can jump straight there. */
  target?: SectionId;
  /** For Settings topics: the group anchor to open. */
  settingsGroup?: string;
  /** The topic in one plain sentence, shown first. */
  oneLine?: string;
  /** The topic's own flowchart; topics without one use the flow of their diagram kind. */
  flow?: readonly FlowNode[];
  /** Short questions people ask, with plain answers. */
  faq?: readonly HelpFaq[];
  /** Topic ids to read next. */
  related?: readonly string[];
}

const TOPICS: readonly HelpTopic[] = [
  { id: "start", group: "Start here", title: "Your first 10 minutes", what: "LLM-IDE is one workspace for notes, code, issues and AI runs. Start with a project folder, then use the top bar to move between screens.", steps: ["On Home, create a project, open a folder, or open a project on a remote server.", "Open Library to see notes, or Explorer to see files.", "Open Chat and ask a question about the project.", "Open Settings → Providers to connect a model."], example: "Try: “Summarise the newest meeting notes and list the action items.”", diagram: "map" , target: "library" },
  { id: "project", group: "Start here", title: "How a project is laid out", what: "A project is a normal folder. LLM-IDE keeps its own data in system/ and writes notes and plans into llm-doc/, next to your code and data.", steps: ["source/ and code/ are yours.", "data/ is for imported files.", "system/ holds settings, caches and the graph.", "llm-doc/ holds notes, plans and generated docs."], example: "Closing a project never deletes files. It only closes the workspace.", diagram: "project" , target: "settings" },
  { id: "navigation", group: "Start here", title: "Finding your way", what: "The top bar lists the screens. The bottom bar shows the project, core status, terminal, notifications and Chat.", steps: ["Click a top-bar name to switch screens.", "Use Ctrl/Cmd+1 Chat, +2 Explorer, +3 Library, +4 Settings.", "Click the Terminal button in the bottom bar, or press Ctrl+`.", "Click Core ready to see diagnostics."], example: "The current screen is highlighted with its own colour." , target: "explorer" },
  { id: "help", group: "Start here", title: "Getting help later", what: "Click Help in the bottom bar, open your account menu → Help & Support, or press Ctrl/Cmd+/. Search for a screen or a setting here.", steps: ["Search by name, for example “Gantt” or “Providers”.", "Read What it is, then follow Try it.", "Use a recipe when you want a complete workflow."], example: "Search “Gantt” to learn the timeline before opening it." },

  { id: "explorer", group: "Screens", title: "Explorer", what: "Browse and edit project files, search across folders, review source control, and open the terminal.", steps: ["Use the left tree to open a file.", "Use the Search tab for project-wide text search.", "Use Source Control for changes.", "The terminal button is at the bottom."], example: "Open a file, edit it, then check Source Control for the change." , target: "explorer" },
  { id: "graph", group: "Screens", title: "Graph", what: "Shows how code and documents connect. Large graphs open in an overview; click a node to reveal its neighbours.", steps: ["Choose Code graph or System.", "Click a node to see details.", "Use Filters for kinds and communities.", "Zoom in to reveal more detail."], example: "Find a file, click it, then follow its connected modules." , target: "graph" },
  { id: "autotasks", group: "Screens", title: "Auto Tasks", what: "Runs repeatable jobs such as review, implementation, regression and planning. Each task has a prompt and optional schedule. It is the Auto Tasks tab of the Task screen.", steps: ["Open Task, then the Auto Tasks tab, and pick a task on the left.", "Read Effective prompt.", "Use Run for the open task, or Run all for every enabled task.", "Check Recent runs for what happened."], example: "Run Review Code after changing a file, then read the log." , target: "autotasks" },
  { id: "controller", group: "Screens", title: "Controller", what: "Controller turns one goal into a plan and runs it for you. It is the Controller tab of the Task screen. First you talk the goal through with the AI, which asks what it needs and writes a goal brief; this talk changes nothing. Then you press Start once: it writes a plan, checks it, and runs it step by step without asking you anything on the way.", steps: ["Open Task, then the Controller tab. Tell the AI what you want, for example Set the Auto Task schedule to 02:00 every day, and answer its questions.", "When it shows a goal brief, press Use this goal. Already know the goal? Press Skip talk and type it.", "Set the minutes and the USD limit before you press Start. The run stops at either limit.", "Press Start once, then only watch the plan, the changes and the log. Press Stop to end the run."], example: "Say Set the Auto Task schedule to 02:00 every day, press Use this goal, then Start. Changes shows the schedule before and after.", target: "controller" },
  { id: "factory", group: "Screens", title: "Factory", what: "Factory is the Board tab inside Loop (Loop → Board). It turns open issues into finished changes. The board shows the process: Backlog, one lane per step (Plan, Implement, Verify, Review…), then Done. Each card sits in the step it is on, and the running step shows a live card.", steps: ["Open Loop, then the Board tab. Find an open issue in Backlog and click Start.", "Watch the card move through the steps.", "If a card stops (Needs you), open it to read why, then Resume.", "When it reaches Done, review the draft MR and merge it."], example: "#41 waits in Backlog → Start → Plan → Implement → Verify → Review → Done (draft MR open).", diagram: "factory" , target: "conflicts" },
  { id: "issues", group: "Screens", title: "Issues", what: "The Issues tab of the Work screen: a board of GitHub and GitLab issues, with comments, labels, milestones, assignees and dates. It shows the saved repositories cloned into the open project.", steps: ["Open the project; with several of its repositories, choose one or All repositories.", "Click an issue card.", "Read comments on the left, settings on the right.", "Comment, close, or Send to Factory."], example: "Open an issue, read its comments, then send it to Factory.", diagram: "issue", target: "issues" },
  { id: "gantt", group: "Screens", title: "Gantt", what: "The Gantt tab of the Work screen: a timeline of issues with start and due dates. Filter by milestone, range and label. Like Issues, it shows the open project's repositories.", steps: ["Open the project; with several of its repositories, choose one or All repositories.", "Use Range for Today, ±1 week, month or quarter.", "Click a bar to edit dates.", "Use Today to jump to the current date."], example: "Set Range to This month, then read the start and due dates on each row." , target: "gantt" },
  { id: "loop", group: "Screens", title: "Loop", what: "Runs repeatable workflows. Each loop has a fixed process: numbered steps, each with a prompt or command and checks. Loop has two tabs: Editor (set up and run a loop) and Board (Factory, or the runs of the loop you picked).", steps: ["In Editor, pick a loop on the left, or start a new one from a template.", "If the loop works on a folder, set its Input path first (the + button picks a folder).", "Pick a step in Process to switch it on or off and edit its settings. Press Save changes (red while something is unsaved), then Run.", "Follow the log; the Process pane follows the step that is running. The Board tab shows the loop's runs."], example: "A loop can plan, implement, test and review in that order." , target: "loop" },
  { id: "docgen", group: "Screens", title: "Doc Gen", what: "Creates documents from templates and sources, with a chat assistant and image thumbnails.", steps: ["Choose a template.", "Select sources.", "Ask the assistant to draft or change the text.", "Save the result into the project."], example: "Generate a meeting brief from the newest notes." , target: "docgen" },
  { id: "visual", group: "Screens", title: "Visual", what: "The Visual page of Doc Gen for diagrams and generated visuals tied to the project.", steps: ["Open Doc Gen.", "Choose the Visual tab.", "Pick a visual template or command and generate."], example: "Use it for an architecture sketch next to the code." , target: "docgen" },
  { id: "library", group: "Screens", title: "Library", what: "The hub for notes, documents, code and data. Search everything in one list.", steps: ["Choose Sources, Code, Data or LLM Doc.", "Search by title or content.", "Open an item to read or edit.", "Use Add to bring in a file or folder."], example: "Search for a client name and open the newest note." , target: "library" },
  { id: "live", group: "Screens", title: "Duet", what: "Meetings and your Hub Agent. Meeting capture records a live meeting; Agent meeting holds an agent-to-agent status meeting (or lets you call the agents); Hub Agent is an always-on partner that can brief you, search across meetings and sources, schedule a review task, show the next 7 days of calendar and open the right workflow.", steps: ["Join a meeting and enable captions, then start capture in Meeting capture.", "For a project report, open Agent meeting. Agent-to-agent is the default: press Start agent-to-agent meeting and the agents discuss the project and file the meeting. Switch to I call agents to ask them yourself.", "For an ongoing brief, open Hub Agent and ask for a morning brief, a plan, what changed or the next meeting prep. The tab has schedule controls, the upcoming calendar and Library; Meeting capture and Agent meeting remain their own tabs."], example: "Use Duet for a meeting, then find the note in Library." , target: "live" },
  { id: "chat", group: "Screens", title: "Chat", what: "Ask questions about the project, ask for changes, or continue work from another surface.", steps: ["Pick a model route or use the default.", "Type a question and send.", "Read the answer and linked sources.", "Use the Code Assistant dock in Explorer for file work."], example: "Ask: “Which files handle authentication?”" , target: "chat" },
  { id: "settings", group: "Screens", title: "Settings overview", what: "Settings has app groups and project groups. Open a group to change it; use search to find one.", steps: ["Use Search settings.", "Open one group at a time.", "App groups apply everywhere; Project groups apply to the open project.", "Changes save as you go or with the group's button."], example: "Search “token” to find Providers and Token Saving.", diagram: "settings" , target: "settings" },

  { id: "set-workspace", group: "Settings", title: "Workspace", what: "The open project, notes folder, Home page choice and feature profile.", steps: ["Choose which screen a project opens on.", "Turn sections on or off in the feature profile."], example: "Set Home to Library if you mostly read notes.", target: "settings" , settingsGroup: "workspace" },
  { id: "set-build", group: "Settings", title: "Build", what: "Apply a source build and restart the app, inside Workspace. Only source checkouts have this.", steps: ["Change the profile or code.", "Click Apply & Rebuild.", "Wait for the app to restart."], example: "Use it after editing the desktop source.", target: "settings" , settingsGroup: "workspace" },
  { id: "set-server", group: "Settings", title: "Server & Backend", what: "Start, stop, restart and inspect the local core. Shows the log and port.", steps: ["Check Core ready in the bottom bar.", "Open the log if a screen cannot load.", "Use Start or Kill & Restart."], example: "If every screen says offline, restart the core here.", target: "settings" , settingsGroup: "server" },
  { id: "set-updates", group: "Settings", title: "Updates & About", what: "App version, update checks and release notes.", steps: ["Turn on update checks.", "Install only after the confirmation."], example: "A local test build has no update channel.", target: "settings" , settingsGroup: "updates" },
  { id: "set-mobile", group: "Settings", title: "Phone and browser", what: "Pair the iPhone app or a browser with this desktop. Online is the live link while the desktop runs: chat, Talk, Execute, Auto Tasks, Loop and Changes. Offline is encrypted sync, so history stays readable when the desktop is off.", steps: ["Open Settings → Phone and browser and stay on the Online tab.", "Scan the QR code with the iPhone app, or open the link in a browser.", "One scan pairs both Talk and the Work tab; the switches on this page decide what a device may do.", "Optional: on the Offline tab, set up encrypted sync for reading while the desktop is off."], example: "Scan once from the iPhone's Talk tab: Talk and the Work tab are both ready.", target: "settings" , settingsGroup: "mobile" },
  { id: "set-team", group: "Settings", title: "Team", what: "Members, roles and invites for a team hub. Project admins manage their own project.", steps: ["Open Team.", "Invite by email.", "Choose a role.", "Change or remove a member later."], example: "A reviewer can read and comment but not ship.", target: "settings" , settingsGroup: "team" },
  { id: "set-general", group: "Settings", title: "General", what: "Home page, theme and small desktop preferences.", steps: ["Pick a theme.", "Choose what opens after sign-in.", "Turn developer tools on only if needed."], example: "Use Light for daylight, Midnight for a dark room.", target: "settings" , settingsGroup: "general" },
  { id: "set-tool", group: "Settings", title: "Tool permissions", what: "What the AI may do without asking, inside Security: read commands, write commands, network hosts, and always-allow rules.", steps: ["Start with the safest settings.", "Allow one tool or host at a time.", "Revoke a rule when work changes."], example: "Allow a test command for one project, not globally.", target: "settings" , settingsGroup: "trust" },
  { id: "set-sdk", group: "Settings", title: "Claude Agent SDK", what: "The agent engine version and restart controls, inside Server & Backend.", steps: ["Check the installed version.", "Update only when a run asks for it.", "Restart after an update."], example: "An old SDK can make new agent runs fail.", target: "settings" , settingsGroup: "server" },
  { id: "set-token", group: "Settings", title: "Token Saving", what: "Caching and context-saving options for model calls, inside Optional components.", steps: ["Turn on caching if your provider supports it.", "Watch the effect in usage."], example: "Good for long, repeated project questions.", target: "settings" , settingsGroup: "optional-components" },
  { id: "set-providers", group: "Settings", title: "Providers", what: "Connect Claude, OpenAI, Google, DeepSeek or an OpenAI-compatible provider and store its API key.", steps: ["Add a provider.", "Paste a write-only key.", "Test the connection.", "Pick it for a task or route."], example: "Keys are stored in the encrypted vault, never shown again.", target: "settings" , settingsGroup: "providers" },
  { id: "set-limits", group: "Settings", title: "Models & limits", what: "The per-user model chain and its caps. Models are tried in order; when one reaches its cap the next enabled model is used.", steps: ["Open Models & limits.", "Enable the models you want.", "Set a cap and window for each.", "Save and refresh to see the active model."], example: "Set a daily cap for a fast model and a monthly cap for the stronger fallback.", target: "settings", diagram: "settings" , settingsGroup: "model-routing" },
  { id: "set-routing", group: "Settings", title: "Model routing", what: "Which model handles each kind of work: chat, planning, review, background jobs and fallbacks.", steps: ["Choose a default.", "Set a cheaper fallback.", "Use one route per job."], example: "Fast model for chat, stronger model for review.", target: "settings" , settingsGroup: "model-routing" },
  { id: "set-memory", group: "Settings", title: "Memory & graph", what: "The project's knowledge graph, agent memory files, and how often the host refreshes the graph.", steps: ["Check whether the graph and memory files exist.", "Ask Chat to summarize them with the graph tools.", "Set a refresh interval, or use Generate in Graph for an immediate rebuild."], example: "The graph is the map behind Graph, citations and project memory.", target: "settings" , settingsGroup: "memory" },
  { id: "set-self-improvement", group: "Settings", title: "Self-improvement", what: "What the project learned, in system/self-improvement/: memory facts, Loop lessons and changes, Self-Heal notes and regression checks.", steps: ["See each file and open it in the file manager.", "Add a memory fact the chat should recall.", "Add a regression check: a name and a command that passes while the behaviour still works. The Loop's Regression step runs it every time."], example: "After fixing a login bug, add the check \"Login keeps the session\" with its test command.", target: "settings", settingsGroup: "self-improvement" },
  { id: "set-history", group: "Settings", title: "Storage & history", what: "How much disk the app uses, which caches are safe to clear, and agent history cleanup.", steps: ["Read the total and each item's size.", "Clear a cache or the logs: each asks first and says what it deletes.", "Keep or clear old agent history."], example: "Use it to free space taken by Loop test environments.", target: "settings" , settingsGroup: "agent-history" },
  { id: "set-trust", group: "Settings", title: "Security", what: "Folder trust and extension sources: which folders may run project hooks, MCP servers and plugins, and where extensions may be installed from.", steps: ["Read what a folder wants to run.", "Trust it explicitly.", "Revoke trust later."], example: "Untrusted folders run with project servers withheld.", target: "settings" , settingsGroup: "trust" },
  { id: "set-ext-sources", group: "Settings", title: "Extension sources", what: "Where extensions may be installed from (owner/repo or owner/*).", steps: ["Add a source.", "Install from it.", "Remove a source to stop future installs."], example: "Add your team's plugin repository once.", target: "settings" , settingsGroup: "trust" },
  { id: "set-components", group: "Settings", title: "Optional components", what: "Extra renderers such as Mermaid diagrams. Install, update or remove them.", steps: ["Check the state.", "Install.", "Refresh after a download."], example: "Install Mermaid to render diagrams in documents.", target: "settings" , settingsGroup: "optional-components" },
  { id: "set-selfheal", group: "Settings", title: "Self-Heal", what: "Developer-only diagnostics that propose a fix for a failed run. Report a problem yourself by typing /self-heal and what is wrong in Chat.", steps: ["Open an incident, or report one from Chat with /self-heal.", "Read the proposed diff.", "Apply only after review."], example: "It never applies a fix without a person.", target: "settings" , settingsGroup: "self-heal" },
  { id: "set-paths", group: "Settings", title: "Paths", what: "The project's folder layout: source, code, data, notes and system.", steps: ["Check which folders are present.", "Reveal a folder in Finder/Explorer.", "Create a missing folder."], example: "A missing llm-doc/ is recreated here.", target: "settings" , settingsGroup: "paths" },
  { id: "set-repos", group: "Settings", title: "Repositories", what: "GitHub and GitLab repositories, saved tokens and clone destinations. A token is saved once on this computer and reused on every core you connect to, local or SSH. A repository already cloned inside the open project links itself.", steps: ["Add a repository URL.", "Save a token for private repos; it is kept in this computer's keychain.", "Clone into code/, or open a project that already has the checkout."], example: "Clone a repo, then run Graph on it.", target: "settings" , settingsGroup: "repositories" },

  { id: "recipe-issue", group: "Recipes", title: "Recipe: issue to shipped change", what: "A complete path from a GitHub or GitLab issue to a reviewed change, without writing the code yourself.", steps: ["Save the repository in Settings → Repositories and import its issues on the Issues screen.", "Open Loop → Board: the issue is in Backlog. Click Start.", "Let it run through the steps; answer if it asks a question.", "In Done, open the draft MR, review it and merge."], example: "The card ends in Done with a draft MR link; merging it removes the card from the board." , target: "conflicts" },
  { id: "recipe-review", group: "Recipes", title: "Recipe: review a change", what: "Run the review task and read the result.", steps: ["Open Task → Auto Tasks.", "Choose Review Code.", "Click Run.", "Read the log and findings."], example: "A failed test appears under Test with the command." , target: "autotasks" },
  { id: "connect-github", group: "Recipes", title: "Connect GitHub (personal access token)", what: "Save a GitHub token so LLM-IDE can clone private repositories, push branches, open pull requests and read issues. Saving the token also signs in gh on this computer's core if gh is installed.", steps: ["Open Settings → Repositories and click the GitHub tab.", "Click Create a token. GitHub opens with the name LLM-IDE and the repo scope already filled in.", "Set an expiry date, then click Generate token on GitHub.", "Copy the token now. GitHub shows it only once.", "Paste it into Access Token here and click Save token.", "Click Check token. The result shows Clone, Ship and review and Issues, and the expiry date."], example: "After Check token: Clone ✓ · Ship and review ✓ · Issues ✓ · Expires on 2027-01-31.", target: "settings", settingsGroup: "repositories" },
  { id: "connect-gitlab", group: "Recipes", title: "Connect GitLab (personal access token)", what: "Save a GitLab token so LLM-IDE can clone private projects, push branches, open merge requests and read issues. Clone, Ship and review and Issues work with gitlab.com only for now. Check token also works with a self-hosted GitLab on a public HTTPS address. Saving the token also signs in glab on this computer's core if glab is installed.", steps: ["Open Settings → Repositories and click the GitLab tab.", "For a self-hosted GitLab, type its address in Instance URL first, so the button opens your server.", "Click Create a token. GitLab opens with the name LLM-IDE and the api, read_repository and write_repository scopes filled in.", "Set an expiry date, then create the token on GitLab.", "Copy the token now. GitLab shows it only once.", "Paste it into Access Token here and click Save token.", "Click Check token. The result shows Clone, Ship and review and Issues, and the expiry date."], example: "After Check token: Clone ✓ · Ship and review ✓ · Issues ✓ · Expires on 2027-01-31.", target: "settings", settingsGroup: "repositories" },
  { id: "recipe-provider", group: "Recipes", title: "Recipe: connect a model", what: "Add a key and make it the default.", steps: ["Open Settings → Providers.", "Add the provider and paste the key.", "Test it.", "Open Model routing and choose it."], example: "If no key is set, the core falls back to Claude CLI." , target: "settings" },
  { id: "recipe-ssh", group: "Recipes", title: "Recipe: connect to an SSH server", what: "Work on a Linux server you can sign in to with SSH. One Connect button checks the server, installs and starts the server part, and connects.", steps: ["On Welcome press Connect…, enter host, user and key or password.", "Press Connect and, for a new server, compare the fingerprint and press Trust this key.", "If a server part from an earlier session is still running, press Take over, or Cancel to leave it.", "The app restarts onto the server and signs you in to its owner account by itself; it asks first only if Loop work is running here."], example: "Tick Remember password in Keychain to connect a password server in one click next time.", target: "welcome" },
  { id: "recipe-iphone", group: "Recipes", title: "Recipe: use LLM-IDE on your iPhone", what: "The iPhone app talks to this desktop over the network. Talk is a voice conversation, Type is the chat, and the Work tab holds Execute, Tasks, Loop and Changes. One QR scan pairs all of it.", steps: ["On the desktop, open Settings → Phone and browser → Online.", "On the iPhone, scan the QR code (from the first screen, the Talk tab or the Type tab).", "Talk, Type and the Work tab are ready; History keeps the last day of Talk conversations.", "Away from home, use Tailscale on both devices so the phone can still reach the desktop."], example: "Scan once, then open Work → Loop on the phone to follow a run while you are away from the desk.", target: "settings", settingsGroup: "mobile" },
  { id: "recipe-terminal", group: "Recipes", title: "Recipe: use the terminal", what: "The terminal runs a shell in the project.", steps: ["Click Terminal in the bottom bar.", "Run a command.", "Resize or close the dock.", "Use Ctrl+` anywhere."], example: "Run your project's test command without leaving LLM-IDE.", diagram: "terminal", target: "explorer" },
  { id: "trouble-core", group: "Recipes", title: "Troubleshooting: Core offline", what: "Most screens need the local core.", steps: ["Check Core ready in the bottom bar.", "Open Settings → Server & Backend.", "Read the log.", "Start or Kill & Restart."], example: "A busy port is shown in the status bar; the core may be starting." , target: "settings" },
];

/** The flowchart of each diagram kind (used by every topic of that kind without its own flow). */
export const HELP_FLOWS: Readonly<Record<NonNullable<HelpTopic["diagram"]>, readonly FlowNode[]>> = {
  map: [
    { label: "Open a project", tone: "start", detail: "A project is just a folder on your computer. Everything LLM-IDE does happens inside it, so start by creating or opening one on the Welcome page." },
    { label: "Bring in knowledge", detail: "Library collects meeting notes, documents, email, Slack and code into one searchable list. Explorer shows the raw files." },
    { label: "Ask and explore", detail: "Chat answers questions about the project. Graph shows how files and notes connect. Issues lists the work to do." },
    { label: "Automate", tone: "check", detail: "Factory, Loop and Auto Tasks let the AI do the work in steps: plan, change code, test and review, each one checked." },
    { label: "Review and ship", tone: "end", detail: "Nothing leaves your computer by itself without your OK. You review the result (for example a draft merge request) and decide." },
  ],
  project: [
    { label: "project/", tone: "start", detail: "The folder you opened. It is a normal folder: you can open it in Finder or any editor too." },
    { label: "source/ · code/", detail: "Your own material. code/ is where repositories are cloned. LLM-IDE reads these but does not reorganise them." },
    { label: "data/", detail: "Files you import, such as spreadsheets or exports, so they can be searched and analysed." },
    { label: "llm-doc/", detail: "What the AI writes for you: notes, plans and generated documents, as plain Markdown you can read and edit." },
    { label: "system/", tone: "end", detail: "LLM-IDE's own bookkeeping: settings, loops, the graph and caches. You normally never need to touch it." },
  ],
  factory: [
    { label: "Backlog", tone: "start", detail: "Every open issue of your saved repositories appears here, plus items you added by hand. Click Start on one." },
    { label: "Plan", detail: "The AI reads the issue and the code and writes a short plan of what to change." },
    { label: "Implement", detail: "It makes the change in a separate copy of the repository (a worktree), so your own work is never touched." },
    { label: "Verify", tone: "check", detail: "Your test command runs. If a test fails, the AI tries to repair it a few times; if it still fails the card stops here with Needs you." },
    { label: "Review", tone: "check", detail: "A second AI pass reviews the change against the issue and the plan, like a colleague would." },
    { label: "Done", tone: "end", detail: "A draft merge request is opened for you. Review and merge it; a merged card leaves the board. A comment on the MR restarts the run." },
  ],
  settings: [
    { label: "Search settings", tone: "start", detail: "Type what you want to change, for example “theme”, “key” or “token”. Matching groups open for you." },
    { label: "App settings", detail: "Apply everywhere on this computer: providers and keys, models, theme, phone pairing, security." },
    { label: "Project settings", detail: "Apply only to the open project: its folders, repositories, memory and graph." },
    { label: "Save", tone: "end", detail: "Most switches save as soon as you change them. Groups with text fields have their own Save button." },
  ],
  issue: [
    { label: "Pick a repository", tone: "start", detail: "Issues shows the GitHub and GitLab repositories you saved in Settings → Repositories and cloned into the open project." },
    { label: "Open an issue", detail: "Click a card. The discussion is on the left; status, labels, milestone, people and dates are on the right." },
    { label: "Edit or comment", detail: "Change any field in place or write a comment. It is sent to GitHub or GitLab straight away." },
    { label: "Send to Factory", tone: "end", detail: "Want the AI to do it? The issue is already in Factory's Backlog; click Start there." },
  ],
  terminal: [
    { label: "Open the dock", tone: "start", detail: "Click Terminal in the bottom bar, or press Ctrl+` anywhere." },
    { label: "Run a command", detail: "It is a normal shell, already inside your project folder. For example run your tests." },
    { label: "Read the output", tone: "end", detail: "Output stays in the dock while you switch screens. Close or resize it from its top edge." },
  ],
};

/** Plain one-liners, flows, questions and next reads, per topic id. Merged into HELP_TOPICS below. */
const EXTRAS: Readonly<Record<string, Pick<HelpTopic, "oneLine" | "flow" | "faq" | "related">>> = {
  start: { oneLine: "Open a folder, collect what you know in Library, ask Chat, and let Factory do the coding work.", related: ["project", "navigation", "recipe-provider"],
    faq: [{ q: "Do I need an API key?", a: "No. If you are logged in to the Claude CLI (claude login) it is used by default. A key is optional and lives in Settings → Providers." }, { q: "Does my data leave my computer?", a: "Only when you allow it: model calls go to your provider, and pushes, issues and merge requests happen only after you click." }] },
  project: { oneLine: "A project is an ordinary folder; LLM-IDE adds two folders of its own: llm-doc/ for notes and system/ for settings.", related: ["set-paths", "library"],
    faq: [{ q: "Will closing a project delete anything?", a: "No. Closing only closes the window's workspace; every file stays where it is." }] },
  navigation: { oneLine: "Top bar = screens. Bottom bar = project, core status, terminal, notifications and Chat.", related: ["help", "trouble-core"],
    faq: [{ q: "Where are Issues, Gantt, Auto Tasks and Controller?", a: "They are tabs: Issues and Gantt are inside Work, Auto Tasks and Controller inside Task. Each screen remembers the tab you used last." }],
    flow: [
      { label: "Top bar", tone: "start", detail: "Every screen is one click away: Explorer, Graph, Task (Auto Tasks and Controller), Work (Issues and Gantt), Loop (Factory is its Board tab), Library and more." },
      { label: "Shortcuts", detail: "Ctrl/Cmd+1 Chat, +2 Explorer, +3 Library, +4 Settings, Ctrl/Cmd+/ opens this Help." },
      { label: "Bottom bar", tone: "end", detail: "Shows the open project and whether the core is ready, and opens the terminal, notifications and the Chat popup." },
    ] },
  help: { oneLine: "Search a word, read the one-line answer, click the boxes in the flowchart, then press Open to go there.", related: ["start"],
    flow: [
      { label: "Open Help", tone: "start", detail: "Click Help & Support in the bottom bar, or press Ctrl/Cmd+/ from anywhere." },
      { label: "Search or pick", detail: "Type a word such as “key” or “offline”, or pick a topic on the left." },
      { label: "Click the steps", detail: "Each topic has a flowchart: click a box, or use Back and Next, to read what happens there." },
      { label: "Go there", tone: "end", detail: "Press Open (or ↗ in the list) to jump straight to that screen or setting." },
    ] },
  explorer: { oneLine: "Your project's files, with search, source control and a terminal, like a code editor.", related: ["recipe-terminal", "chat"],
    flow: [
      { label: "File tree", tone: "start", detail: "Click a file on the left to open it in a tab. Edits are saved with Cmd/Ctrl+S." },
      { label: "Search", detail: "The Search tab finds text in every file of the project." },
      { label: "Source Control", detail: "Shows what changed since the last commit. Stage, commit and see diffs without a terminal." },
      { label: "Code Assistant", tone: "end", detail: "The docked chat works on the open files: ask it to explain or change code." },
    ] },
  graph: { oneLine: "A map of your code and notes: dots are files or ideas, lines are links between them.", related: ["set-memory", "chat"],
    flow: [
      { label: "Open a graph", tone: "start", detail: "Pick Code graph (your repository) or System. Big graphs first show an overview." },
      { label: "Search or click", detail: "Type a name in the search box, or click a dot to select it." },
      { label: "Follow the links", detail: "The selected dot's neighbours light up. Double-click to focus on just that neighbourhood." },
      { label: "Ask about it", tone: "end", detail: "Chat can use the graph too: ask “what depends on this file?”." },
    ],
    faq: [{ q: "The graph is empty.", a: "Open Advanced → Generate graph, pick the repository and click Generate Code Graph." }] },
  controller: { oneLine: "Talk the goal through, press Start once; the AI plans and runs it while you only watch.", related: ["loop", "autotasks"],
    flow: [
      { label: "Talk the goal through", tone: "start", detail: "Say what you want in plain words, for example Set the Auto Task schedule to 02:00 every day. The AI looks in the project (or on the web), asks what it needs and writes a goal brief. The talk changes nothing." },
      { label: "Use this goal", detail: "Press Use this goal to put the brief in the goal box, and edit it if you like. Skip talk goes straight to the goal box." },
      { label: "Set the limits", detail: "Minutes and USD set the time and the cost the run may use. The run stops at either limit." },
      { label: "Press Start once", tone: "step", detail: "The controller writes a plan, checks it, and runs it step by step. It does not ask you anything on the way." },
      { label: "Watch, or Stop", tone: "end", detail: "Every change is listed with its value before and after. Stop ends the run." },
    ],
    faq: [
      { q: "What can it change?", a: "It can start a loop, a Factory run or an Auto Task. It can set a loop's name, goal and input folder, Auto Task settings and schedule, model routing, the language preference, and the theme and notification preferences." },
      { q: "What will it never change?", a: "Secrets and API keys, permissions, trust, installs, remote access and usage limits." },
      { q: "Does it keep running when I close the app?", a: "No. It runs only while the app is open. Each run has a time limit and a cost limit that you set before Start." },
      { q: "How do I see what it did?", a: "Every change is listed with its value before and after. Stop ends the run." },
      { q: "What does Revert do?", a: "When a run has ended, Revert puts back the settings it changed. It leaves alone any value that was changed again afterwards, and it does not undo work a started run did on the code." },
      { q: "What happens to the other screens while it runs?", a: "While a run is going, the other screens can be opened and read, but nothing in them can be pressed. The chat, the terminal, switching project and signing out are off until the run ends. A scheduled Auto Task that comes due during the run is skipped, not run later. The daily Self-Heal run and commands queued from the phone wait until the run ends. Stop on the Controller screen ends the run and gives control back." },
    ] },
  autotasks: { oneLine: "Ready-made jobs (review, implement, regression, plan) you can run now or on a schedule.", related: ["recipe-review", "loop"],
    flow: [
      { label: "Pick a task", tone: "start", detail: "The list on the left holds built-in tasks and your own." },
      { label: "Check the prompt", detail: "Effective prompt shows exactly what the AI will be told." },
      { label: "Run", tone: "check", detail: "Run starts it now; a schedule runs it automatically while the app is open." },
      { label: "Read the result", tone: "end", detail: "Recent runs keeps every result with its log." },
    ] },
  factory: { oneLine: "In Loop → Board, pick an open issue, click Start, and the AI plans, codes, tests and reviews it, then opens a draft merge request.", related: ["recipe-issue", "issues", "loop", "connect-github", "connect-gitlab"],
    faq: [
      { q: "What does “Needs you” mean?", a: "The run stopped and needs a person: a test kept failing, the app closed mid-run, or CI failed on the MR. Open the card to see why, then Resume." },
      { q: "Can it break my code?", a: "No. Each run works in its own copy of the repository (a worktree). Your files change only when you merge the MR." },
      { q: "How do I change the steps?", a: "Loop → Board → Process tab. The board's lanes follow it." },
      { q: "Where did Factory go?", a: "Factory is now the Board tab inside Loop. The Loop button stays lit in the top bar; Editor and Board are the two tabs." },
      { q: "What does Board show for another loop?", a: "Pick another loop in Editor and Board shows that loop's steps as lanes, with each run as a card. A running step has a live card. It only shows runs; start them in Editor." },
    ] },
  issues: { oneLine: "Your GitHub and GitLab issues, readable and editable in one place.", related: ["gantt", "factory", "set-repos", "connect-github", "connect-gitlab"] },
  gantt: { oneLine: "The same issues on a timeline, from start date to due date.", related: ["issues"],
    flow: [
      { label: "Pick a repository", tone: "start", detail: "Gantt shows the issues of the saved repositories cloned into the open project. None linked? Settings → Repositories → Clone into this project." },
      { label: "Choose a range", detail: "Today, ±1 week, this month or the quarter." },
      { label: "Drag or click a bar", detail: "Move dates by dragging, or click to edit start and due dates exactly." },
      { label: "Dates sync", tone: "end", detail: "GitLab's due date and the Issues screen show the same dates." },
    ] },
  loop: { oneLine: "A loop repeats a fixed list of steps (for example fix → test) until every check passes or a budget runs out.", related: ["factory", "autotasks"],
    flow: [
      { label: "Pick a loop", tone: "start", detail: "Each loop on the left has its own fixed process, for example Regression, Test or Refactoring." },
      { label: "Set the input path", detail: "Every loop has an Input tab. Loops that work on a folder (such as Refactoring and Test) take an Input path there. Type a path inside the repository or press + to choose a folder. Empty means the whole repository." },
      { label: "Check its steps", detail: "Process lists the numbered steps. Click one to switch it off or change its command or prompt. While a run is going, this pane follows the running step." },
      { label: "Save, then run", tone: "check", detail: "Save changes sits at the top and turns red while something is unsaved; Run waits until you save. Every step runs in order. If a check fails, the AI repairs and the loop tries again." },
      { label: "Stops when green", tone: "end", detail: "It stops when every check passes, or at the iteration, time or cost budget. The log shows everything, and the run is archived. The Board tab shows its runs." },
    ],
    faq: [
      { q: "How do I add or reorder steps?", a: "Built-in loops keep a fixed process; press Duplicate (or start from ＋ New loop) to get a loop you can change. On your own loop, Add process in the Process column opens the catalog: pick a process and it is added after the selected step. Move up, Move down and Remove change the order. Each process says what it needs and produces." },
      { q: "What is the structure check?", a: "On the Steps tab, Structure lists what would stop your loop from running correctly, for example Graph verify with no Graph snapshot before it, or a code-changing step with no test step after it. Each problem has a Fix button. Errors stop ▶ Run until fixed; warnings are advice only." },
      { q: "Can I reuse a loop's steps?", a: "Yes. Save as my template (Loops column) stores the steps of your loop under ＋ New loop → My templates. Manage my templates deletes one; loops already made from it are not changed." },
      { q: "What does the Input path do?", a: "It limits a Refactoring or Test loop to one folder. The folder must be inside the project repository." },
      { q: "Does a loop comment on my issues?", a: "Only if you turn it on. In the Settings tab, under Review and delivery, tick Open an issue per run and comment each step on it. The loop then posts one comment per step and a summary at the end. It is off by default." },
      { q: "Where are past runs kept?", a: "Every run writes a report (run.md with its plan, timing and log) under llm-doc/loop/runs/, shown in the Library under LLM DOC as Loop runs. A loop with a Regression step writes its reports under llm-doc/regression/ instead, shown under LLM DOC as Regression." },
      { q: "Can a loop spend too much?", a: "New AI loops such as Refactoring and Test start with a 10 USD ceiling per run. Change it with Cost ceiling per run (USD) in the Loop options; empty means no ceiling. The ceiling counts the cost the provider reports, so a provider that reports no cost is not capped by it. Also use the iteration and time budgets." },
      { q: "How does Refactoring work?", a: "It plans once, then applies several batches in one run (3 by default). Each batch is checked on its own: a failed batch is rolled back and marked blocked, and batches that passed stay. Batches and rollback need the loop to run in an isolated worktree (Settings tab → Review and delivery → Always run in an isolated worktree). A passed run can ship as one draft MR." },
      { q: "Can the Test loop change my existing tests?", a: "No. It may add new test files, but edits to existing tests are protected and reverted." },
    ] },
  docgen: { oneLine: "Pick a template and some sources; the assistant drafts the document for you.", related: ["library"],
    flow: [
      { label: "Template", tone: "start", detail: "Choose what you are making, for example a meeting brief or a report." },
      { label: "Sources", detail: "Tick the notes, files or data the document should be based on." },
      { label: "Draft", tone: "check", detail: "The assistant writes a draft. Ask it in the chat column to change anything." },
      { label: "Save", tone: "end", detail: "Save it into the project; it becomes a normal file you can open anywhere." },
    ] },
  visual: { oneLine: "Draw and keep diagrams next to your project files.", related: ["docgen"],
    flow: [
      { label: "Open a visual", tone: "start", detail: "Open an existing diagram file, or start a new one." },
      { label: "Edit", detail: "Move boxes, change the layout or let the assistant generate a visual." },
      { label: "Save", tone: "end", detail: "It is saved as a file in the project, next to the code it describes." },
    ] },
  library: { oneLine: "Everything you know about the project, searchable in one list.", related: ["live", "chat"],
    flow: [
      { label: "Sources arrive", tone: "start", detail: "Meetings, email, Slack, Box, documents and code are collected automatically or with Add." },
      { label: "Search", detail: "Type any word; titles and full text are searched." },
      { label: "Read or edit", detail: "Open an item to read it. Notes are Markdown files in llm-doc/." },
      { label: "Use it", tone: "end", detail: "Chat and Factory use the Library as their knowledge when answering or planning." },
    ] },
  live: { oneLine: "Turn a meeting's captions into notes and action items.", related: ["library"],
    flow: [
      { label: "Captions on", tone: "start", detail: "Join Meet, Teams or Zoom and switch on captions." },
      { label: "Start capture", detail: "LLM-IDE reads the captions as the meeting goes." },
      { label: "Stop", tone: "check", detail: "When the meeting ends, stop capture." },
      { label: "Notes ready", tone: "end", detail: "A note with a summary and action items appears in Library." },
    ] },
  chat: { oneLine: "Ask anything about your project in plain words; Execute mode can also change files.", related: ["explorer", "set-routing"],
    flow: [
      { label: "Ask", tone: "start", detail: "Type a question. Ask mode only reads; it never changes files." },
      { label: "It looks things up", tone: "check", detail: "It searches your files, notes and graph, and shows what it used." },
      { label: "Answer", detail: "The answer links to the files and notes it used, with the cost of the reply." },
      { label: "Want a change?", tone: "end", detail: "Switch to Execute to let it edit files; it asks before risky actions." },
    ],
    faq: [{ q: "What does Bypass do?", a: "In the Permissions menu, Bypass lets the assistant edit files and run commands without asking. The desktop app asks you to confirm for this chat first. It then lasts 30 minutes or until you switch the mode off, and a notice stays on screen while it is on. Blocked commands and writes outside the project are still refused." }, { q: "Why did it suggest a new chat?", a: "Long chats cost more tokens. A fresh chat starts from a short recap, so answers stay fast and cheap." }] },
  settings: { oneLine: "Search for what you want to change; app groups apply everywhere, project groups only to this folder.", related: ["set-providers", "set-general"] },
  "set-mobile": { oneLine: "Use LLM-IDE from your phone or a browser: live while the desktop is on, from encrypted sync when it is off.", related: ["recipe-iphone", "set-team"],
    faq: [
      { q: "Can a phone or browser edit my files?", a: "Only if you allow it. In the Host API switches, turn on Allow remote edits, commit, push and tests. Allow remote full shell needs that switch on first. Both are off by default, apply after the core restarts, and devices must pair again to get them." },
      { q: "Is turning on remote edits safe?", a: "Treat it as letting that device run code on this computer: a device that can change files can change a test script and run it. Turn it on only for devices you trust." },
    ],
    flow: [
      { label: "Online tab", tone: "start", detail: "Shows a QR code and a PIN for live chat while this desktop is running." },
      { label: "Scan or open link", detail: "Scan the QR with the iPhone app, or open the link in a browser. A pairing code works once." },
      { label: "Both pairings", tone: "check", detail: "One scan pairs the iPhone's Talk and its Work tab (Execute, Tasks, Loop, Changes). A Loop run started from the phone still waits for your OK on the desktop." },
      { label: "Offline tab", tone: "end", detail: "Optional: set up encrypted sync (your server, Box or MEGA) so history is readable when the desktop is off." },
    ] },
  "set-providers": { oneLine: "Connect an AI provider by pasting its key once; it is stored encrypted and never shown again.", related: ["recipe-provider", "set-routing", "set-limits"] },
  "set-limits": { oneLine: "Put your models in order and give each a cap; when one is used up the next one takes over.", related: ["set-routing"],
    flow: [
      { label: "Model 1", tone: "start", detail: "The first enabled model handles the work." },
      { label: "Cap reached?", tone: "check", detail: "Each model has a cap per day, week or month that you set." },
      { label: "Model 2", detail: "When the cap is reached, the next enabled model in the chain is used." },
      { label: "Window resets", tone: "end", detail: "When the window resets, the first model is used again." },
    ] },
  "set-routing": { oneLine: "Choose which model does which job, for example a cheap one for chat and a strong one for review.", related: ["set-limits", "set-providers"] },
  "set-repos": { oneLine: "Save your GitHub or GitLab repositories once; Issues, Gantt and Factory then use them.", related: ["issues", "factory", "connect-github", "connect-gitlab"],
    flow: [
      { label: "Add URL", tone: "start", detail: "Paste the repository's address, for example https://gitlab.com/group/project." },
      { label: "Token", detail: "For private repositories, save a token once. It is kept in this computer's keychain and given to every core that lacks it, including an SSH server's." },
      { label: "Clone", tone: "check", detail: "Clone it into code/ so Factory and Graph can work on it." },
      { label: "Used everywhere", tone: "end", detail: "Its issues appear in Issues, Gantt and Factory's Backlog." },
    ] },
  "recipe-issue": { oneLine: "Issue → Start on the Loop Board → the AI does the steps → you review and merge the draft MR.", related: ["factory", "set-repos"], flow: HELP_FLOWS.factory },
  "connect-github": {
    oneLine: "Create a GitHub token once, save it here and check it: the check tells you what LLM-IDE may do and when the token expires.",
    related: ["set-repos", "issues", "factory"],
    flow: [
      { label: "Settings → Repositories", detail: "Open the GitHub tab, then follow the steps below.", tone: "start" },
      { label: "Create a token", detail: "GitHub opens with the name and the repo scope filled in. Set an expiry date and generate the token.", tone: "step" },
      { label: "Save token", detail: "Paste the token and save it. It goes into the core's vault and is never shown again.", tone: "step" },
      { label: "Check token", detail: "LLM-IDE asks GitHub what the token can do and when it expires.", tone: "check" },
      { label: "Clone · Ship · Issues", detail: "Each feature shows ✓, or the permission it is missing.", tone: "end" },
    ],
    faq: [
      { q: "Can I use a fine-grained token instead?", a: "Yes. On GitHub choose Repository access = the repositories you use, then set Contents, Pull requests and Issues to Read and write (Metadata: Read is added automatically). The fine-grained page cannot be pre-filled, and Check token cannot list its permissions, so check them on GitHub." },
      { q: "Why does clone fail on my SSH server?", a: "The token is saved per server. Connect to that server, open Repositories there, save the token again, then clone." },
      { q: "What does each permission do?", a: "Clone needs the repo scope (GitHub) and reads code. Ship and review pushes a branch and opens a pull request, and needs the repo scope too. Issues reads, creates and comments on issues, and also needs the repo scope." },
      { q: "The token expired", a: "Create a new token with a new expiry date, paste it into Access Token, click Save token again, then Check token." },
    ],
  },
  "connect-gitlab": {
    oneLine: "Create a GitLab token once, save it here and check it: the check tells you which features work and when the token expires.",
    related: ["set-repos", "issues", "factory"],
    flow: [
      { label: "Settings → Repositories", detail: "Open the GitLab tab. For a self-hosted GitLab, set Instance URL first.", tone: "start" },
      { label: "Create a token", detail: "GitLab opens with the name and the api, read_repository and write_repository scopes filled in. Set an expiry date and create it.", tone: "step" },
      { label: "Save token", detail: "Paste the token and save it. It goes into the core's vault and is never shown again.", tone: "step" },
      { label: "Check token", detail: "LLM-IDE asks GitLab which scopes the token has and when it expires.", tone: "check" },
      { label: "Clone · Ship · Issues", detail: "Each feature shows ✓, or the scope it is missing.", tone: "end" },
    ],
    faq: [
      { q: "Why does clone fail on my SSH server?", a: "The token is saved per server. Connect to that server, open Repositories there, save the token again, then clone." },
      { q: "What does each permission do?", a: "Clone needs read_repository (api also works). Ship and review pushes a branch and opens a merge request through the GitLab API, so it needs api; write_repository alone is not enough. Issues reads, creates and comments on issues, and needs api. Ship and Issues work with gitlab.com only for now." },
      { q: "The token expired", a: "Create a new token with a new expiry date, paste it into Access Token, click Save token again, then Check token." },
    ],
  },
  "recipe-review": { oneLine: "Run Review Code and read what it found.", related: ["autotasks"],
    flow: [
      { label: "Auto Tasks", tone: "start", detail: "Open the Auto Tasks screen." },
      { label: "Review Code", detail: "Pick the Review Code task on the left." },
      { label: "Run", tone: "check", detail: "Click Run. It reads the recent changes and checks them." },
      { label: "Findings", tone: "end", detail: "Read the findings in the log; each one names the file and what to fix." },
    ] },
  "recipe-provider": { oneLine: "Paste a key in Providers, test it, then pick it in Model routing.", related: ["set-providers", "set-routing"],
    flow: [
      { label: "Providers", tone: "start", detail: "Settings → Providers → Add, then choose the provider." },
      { label: "Paste key", detail: "The key is write-only: once saved it is never shown again." },
      { label: "Test", tone: "check", detail: "Test the connection; a clear error tells you what to fix." },
      { label: "Route it", tone: "end", detail: "Settings → Model routing: pick it for chat, planning or review." },
    ] },
  "recipe-ssh": { oneLine: "Connect checks the server, sets up its server part and switches the app onto it.", related: ["set-server"],
    flow: [
      { label: "Connect…", tone: "start", detail: "On Welcome, enter the host, user and a key file or password, then press Connect. There is no separate Test." },
      { label: "Trust the key", tone: "check", detail: "A new server shows its host-key fingerprint. Compare it with the operator's, then press Trust this key." },
      { label: "Set up", detail: "The server part is installed or updated, started, and the app connects. A running server part from an earlier session needs your Take over click." },
      { label: "Switch", tone: "end", detail: "The app restarts onto the server and signs you in by itself. It asks first only when Loop work is running on this computer." },
    ] },
  "recipe-terminal": { oneLine: "A shell inside your project, one click from any screen.", related: ["explorer"] },
  "recipe-iphone": { oneLine: "Scan the desktop's QR once: Talk, Type and the Work tab (Execute, Tasks, Loop, Changes) are all paired.", related: ["set-mobile", "recipe-ssh"],
    flow: [
      { label: "Open Online pairing", tone: "start", detail: "On the desktop, Settings → Phone and browser → Online shows a QR code and a PIN. The desktop must be running." },
      { label: "Scan once", detail: "Scan it with the iPhone app from any scanner in the app. The code works once and pairs both Talk and the Work tab." },
      { label: "Talk and Type", detail: "Talk is a spoken conversation; Type is the chat with the desktop, including its questions and approvals." },
      { label: "Work tab", tone: "check", detail: "Execute, Tasks, Loop and Changes appear when the desktop allows them in Settings → Phone and browser." },
      { label: "Anywhere", tone: "end", detail: "With Tailscale on both devices, the phone reaches the desktop from any Wi-Fi or mobile network." },
    ],
    faq: [
      { q: "The phone shows only Talk.", a: "That phone was paired before one scan paired both, or the Work switches are off on the desktop. Open Type → Scan live pairing QR and scan a fresh code from Settings → Phone and browser → Online." },
      { q: "Does it work with an SSH server?", a: "Talk does: turn on Phone Talk over Tailscale on the SSH server's Phone and browser page. Execute and phone-started Loop runs need the desktop's own core." },
      { q: "Can I read things with the desktop off?", a: "Yes, with offline sync: set it up on the Offline tab. Chats, meetings and plans stay readable, and prompts you queue run when the desktop is back." },
    ] },
  "trouble-core": { oneLine: "If screens say offline, the local core is stopped: restart it from Settings → Server & Backend.", related: ["set-server"],
    flow: [
      { label: "Bottom bar", tone: "start", detail: "Look at the core status. “Core ready” means all is well." },
      { label: "Open Server & Backend", detail: "Settings → Server & Backend shows the core's state and its log." },
      { label: "Read the log", tone: "check", detail: "The last lines usually say why: a busy port, a missing tool, or a crash." },
      { label: "Restart", tone: "end", detail: "Click Start, or Kill & Restart. Screens reconnect by themselves." },
    ],
    faq: [{ q: "It says the port is in use.", a: "Another program uses port 3456. Quit it (lsof -i :3456 shows which), then restart the core." }] },
};

export const HELP_TOPICS: readonly HelpTopic[] = TOPICS.map((t) => ({ ...t, ...EXTRAS[t.id] }));

/** The flowchart a topic shows: its own, else its diagram kind's, else none. */
export function topicFlow(t: HelpTopic): readonly FlowNode[] | null {
  return t.flow ?? (t.diagram ? HELP_FLOWS[t.diagram] : null);
}

export const HELP_GROUPS: readonly HelpGroup[] = ["Start here", "Screens", "Settings", "Recipes"];

/** Recent changes worth a look, newest first. Each opens its topic. Keep it short: five items at most. */
export const HELP_WHATS_NEW: readonly { date: string; title: string; text: string; topic: string }[] = [
  { date: "Dec 14", title: "One scan pairs your iPhone", text: "Talk and the Work tab now pair from a single QR code.", topic: "recipe-iphone" },
  { date: "Dec 14", title: "Loops run without a prompt", text: "Loop commands no longer stop for an approval dialog.", topic: "loop" },
  { date: "Dec 14", title: "Save a repository token once", text: "It is reused on every core, local or SSH.", topic: "set-repos" },
  { date: "Dec 10", title: "Controller", text: "Talk a goal through, press Start once, then watch it run.", topic: "controller" },
  { date: "Dec 9", title: "Agent meetings", text: "Docs, Code, Graph and Self-Heal agents answer in a meeting about your project.", topic: "live" },
];

/** The problems people hit most, each answered by a topic. */
export const HELP_FIXES: readonly { problem: string; topic: string }[] = [
  { problem: "Screens say the core is offline", topic: "trouble-core" },
  { problem: "My iPhone shows only Talk", topic: "recipe-iphone" },
  { problem: "Clone or push fails", topic: "connect-github" },
  { problem: "A Factory card says Needs you", topic: "factory" },
  { problem: "The graph is empty", topic: "graph" },
];

/** The questions Home shows, each read from its topic so the answer stays in one place. */
export const HELP_HOME_QUESTIONS: readonly { topic: string; q: string }[] = [
  { topic: "start", q: "Do I need an API key?" },
  { topic: "start", q: "Does my data leave my computer?" },
  { topic: "navigation", q: "Where are Issues, Gantt, Auto Tasks and Controller?" },
  { topic: "recipe-iphone", q: "The phone shows only Talk." },
  { topic: "factory", q: "What does “Needs you” mean?" },
  { topic: "graph", q: "The graph is empty." },
];

/** A search result: the topic, the sentence that matched (for the result list) and a rank. */
export interface HelpHit { topic: HelpTopic; snippet: string; score: number }

const words = (query: string): string[] => query.toLowerCase().split(/\s+/).filter(Boolean);

/** Topics matching EVERY word of `query`, best first (title, then one-line answer, then the body). */
export function searchHelp(query: string, topics: readonly HelpTopic[] = HELP_TOPICS): HelpHit[] {
  const terms = words(query);
  if (terms.length === 0) return [];
  const hits: HelpHit[] = [];
  for (const t of topics) {
    const parts = [t.title, t.oneLine ?? "", t.what, ...t.steps, t.example ?? "", ...(t.faq ?? []).flatMap((f) => [f.q, f.a])];
    const all = parts.join(" ").toLowerCase();
    if (!terms.every((w) => all.includes(w))) continue;
    // A title counts only where a word STARTS with the term, so "ai" is not a title hit on "email".
    const titleWords = t.title.toLowerCase().split(/[^\p{L}\p{N}]+/u);
    const score = terms.reduce((n, w) => n + (titleWords.some((x) => x.startsWith(w)) ? 4 : (t.oneLine ?? "").toLowerCase().includes(w) ? 2 : 1), 0);
    // The snippet: the first body part with every term, else one with any term, so the marked words are visible.
    const body = parts.slice(1);
    const has = (p: string, need: "every" | "some") => terms[need]((w) => p.toLowerCase().includes(w));
    const snippet = body.find((p) => has(p, "every")) ?? body.find((p) => has(p, "some")) ?? t.oneLine ?? t.what;
    hits.push({ topic: t, snippet: clip(snippet, terms), score });
  }
  return hits.sort((a, b) => b.score - a.score);
}

/** At most ~140 characters of `text`, centred on the first matched word. */
function clip(text: string, terms: readonly string[], max = 140): string {
  if (text.length <= max) return text;
  const found = terms.map((w) => text.toLowerCase().indexOf(w)).filter((i) => i >= 0);
  const at = found.length > 0 ? Math.min(...found) : 0;
  const start = Math.max(0, Math.min(at - 40, text.length - max));
  return `${start > 0 ? "…" : ""}${text.slice(start, start + max).trim()}${start + max < text.length ? "…" : ""}`;
}

/** `text` split into plain and matched runs, so the dialog can mark matches without ever rendering HTML. */
export function highlightParts(text: string, query: string): { text: string; hit: boolean }[] {
  const terms = words(query).map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  if (terms.length === 0) return [{ text, hit: false }];
  const re = new RegExp(`(${terms.join("|")})`, "gi");
  // split() with one capture group puts every match at an odd index.
  return text.split(re).map((s, i) => ({ text: s, hit: i % 2 === 1 })).filter((p) => p.text !== "");
}

/** About how long a topic takes to read (200 words a minute), at least one minute. */
export function readMinutes(t: HelpTopic): number {
  const text = [t.what, ...t.steps, t.example ?? "", ...(t.faq ?? []).flatMap((f) => [f.q, f.a]), ...(topicFlow(t) ?? []).map((n) => n.detail)].join(" ");
  return Math.max(1, Math.round(text.split(/\s+/).length / 200));
}
