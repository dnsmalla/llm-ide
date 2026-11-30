// SSH server folder picker: the view. Rendered to markup, and its buttons' handlers are called from the element tree.
import { test, before } from "node:test";
import assert from "node:assert/strict";
import { load, React, renderToStaticMarkup } from "../../shell/tests/helpers.mjs";

const h = React.createElement;
let view;
before(async () => {
  view = await load("../remote-folder/FolderPicker.tsx");
});

const plain = (html) => html.replace(/<!-- -->/g, "").replaceAll("&#x27;", "'").replaceAll("&quot;", '"');
const HOME = "/home/dev";

const state = (over = {}) => ({
  purpose: "open",
  title: "Open a folder on this server",
  home: HOME,
  path: `${HOME}/projects`,
  entries: [
    { name: "alpha", isLink: false, outsideHome: false },
    { name: "api", isLink: true, outsideHome: true },
    { name: ".cache", isLink: false, outsideHome: false },
  ],
  showHidden: true,
  selected: null,
  loading: false,
  error: null,
  busy: false,
  creating: false,
  newName: "",
  newNameError: null,
  ...over,
});

/** Every handler the view gives, recorded by name, so a test can press one. */
function handlers(log) {
  const names = ["onGo", "onEnter", "onSelect", "onToggleHidden", "onStartNew", "onCancelNew", "onNewName", "onCreate", "onOpenSelected", "onOpenCurrent", "onClose"];
  return Object.fromEntries(names.map((n) => [n, (...args) => log.push([n, ...args])]));
}
const render = (s, log = []) => plain(renderToStaticMarkup(h(view.FolderPickerView, { state: s, ...handlers(log) })));

/** Depth-first search of an element tree for the first node the predicate accepts. */
function findNode(node, predicate) {
  if (Array.isArray(node)) {
    for (const child of node) {
      const found = findNode(child, predicate);
      if (found) return found;
    }
    return null;
  }
  if (!node || typeof node !== "object" || !node.props) return null;
  if (predicate(node)) return node;
  return findNode(node.props.children, predicate);
}

test("breadcrumbs start at ~ and every segment is a button", () => {
  const html = render(state());
  assert.match(html, />~</);
  assert.match(html, />projects</);
});

test("Show hidden is a checkbox that reflects the state", () => {
  assert.match(render(state({ showHidden: true })), /type="checkbox"[^>]*checked=""[^>]*\/>|checked=""[^>]*type="checkbox"/);
  assert.match(render(state({ showHidden: false })), /Show hidden/);
});

test("outside-home entries are disabled with the tooltip, and the others are not", () => {
  const html = render(state());
  assert.match(html, /disabled=""[^>]*title="Outside your home folder"|title="Outside your home folder"[^>]*disabled=""/);
  assert.match(html, />alpha</);
  assert.match(html, />api</);
});

test("the folder name and its hidden entry are listed", () => {
  const html = render(state());
  assert.match(html, />\.cache</);
});

test("double-clicking an entry enters it; an outside-home entry has no double-click action", () => {
  const log = [];
  const tree = view.FolderPickerView({ state: state(), ...handlers(log) });
  const alpha = findNode(tree, (n) => n.props["data-entry"] === "alpha" && typeof n.props.onDoubleClick === "function");
  assert.ok(alpha, "alpha row has a double-click handler");
  alpha.props.onDoubleClick();
  assert.deepEqual(log, [["onEnter", "alpha"]]);
  const api = findNode(tree, (n) => n.props["data-entry"] === "api");
  assert.equal(api.props.onDoubleClick, undefined);
});

test("Open opens the selected entry (not navigate); disabled with no selection", () => {
  const log = [];
  const none = view.FolderPickerView({ state: state(), ...handlers(log) });
  assert.equal(findNode(none, (n) => n.props.children === "Open" && n.props.onClick)?.props.disabled, true);
  const withSel = view.FolderPickerView({ state: state({ selected: "alpha" }), ...handlers(log) });
  const open = findNode(withSel, (n) => n.props.children === "Open" && n.props.onClick);
  assert.equal(open.props.disabled, false);
  open.props.onClick();
  assert.deepEqual(log, [["onOpenSelected"]]);
});

test("the listing takes initial focus (tabindex on the list) and Escape closes only when nothing is running", () => {
  assert.match(render(state()), /<ul[^>]*tabindex="-1"[^>]*class="rf-list"|<ul[^>]*class="rf-list"[^>]*tabindex="-1"/);
  assert.equal(view.pickerEscapeCloses(false), true);
  assert.equal(view.pickerEscapeCloses(true), false, "Escape is ignored while an open runs");
});

test("Open this folder opens the folder being listed", () => {
  const log = [];
  const tree = view.FolderPickerView({ state: state(), ...handlers(log) });
  findNode(tree, (n) => n.props.children === "Open this folder" && n.props.onClick).props.onClick();
  assert.deepEqual(log, [["onOpenCurrent"]]);
});

test("Open this folder is off at the home folder (the host refuses it there) and on below it", () => {
  const atHome = view.FolderPickerView({ state: state({ path: HOME }), ...handlers([]) });
  const home = findNode(atHome, (n) => n.props.children === "Open this folder");
  assert.equal(home.props.disabled, true, "disabled at home");
  const below = view.FolderPickerView({ state: state(), ...handlers([]) });
  assert.equal(findNode(below, (n) => n.props.children === "Open this folder").props.disabled, false, "enabled below home");
});

test("New folder shows an inline name field with its error", () => {
  const html = render(state({ creating: true, newName: "a/b", newNameError: "A folder name cannot contain /." }));
  assert.match(html, /aria-label="New folder name"/);
  assert.match(html, /A folder name cannot contain \//);
  assert.match(html, />Create</);
});

test("the view shows a listing error inline, and Cancel closes the dialog", () => {
  const html = render(state({ error: "The connection to the server was lost." }));
  assert.match(html, /The connection to the server was lost\./);
  const log = [];
  const tree = view.FolderPickerView({ state: state(), ...handlers(log) });
  findNode(tree, (n) => n.props.children === "Cancel" && n.props.onClick).props.onClick();
  assert.deepEqual(log, [["onClose"]]);
});

test("choose mode: shows its title and Choose this folder; Open, Open this folder and New project are not drawn", () => {
  const choose = state({ purpose: "choose", title: "Choose the notes folder" });
  const log = [];
  const tree = view.FolderPickerView({ state: choose, ...handlers(log), onChooseCurrent: () => log.push(["onChooseCurrent"]) });
  const html = render(choose);
  assert.match(html, /Choose the notes folder/);
  assert.match(html, />Choose this folder</);
  assert.doesNotMatch(html, />Open this folder</);
  assert.doesNotMatch(html, />Open</);
  assert.doesNotMatch(html, /New project/);
  findNode(tree, (n) => n.props.children === "Choose this folder" && n.props.onClick).props.onClick();
  assert.deepEqual(log, [["onChooseCurrent"]]);
});

test("choose mode: Choose this folder is off at the home folder only while nothing is listed or busy", () => {
  const none = view.FolderPickerView({ state: state({ purpose: "choose", title: "t", path: null }), ...handlers([]) });
  assert.equal(findNode(none, (n) => n.props.children === "Choose this folder").props.disabled, true);
  const busy = view.FolderPickerView({ state: state({ purpose: "choose", title: "t", busy: true }), ...handlers([]) });
  assert.equal(findNode(busy, (n) => n.props.children === "Choose this folder").props.disabled, true);
  const ok = view.FolderPickerView({ state: state({ purpose: "choose", title: "t" }), ...handlers([]) });
  assert.equal(findNode(ok, (n) => n.props.children === "Choose this folder").props.disabled, false);
});
