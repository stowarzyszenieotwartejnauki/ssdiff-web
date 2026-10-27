// The page's state, shared by every module, and a small event bus.
//
// `app` holds what every tab shares; each tab is a plain object in app.tabs.
// A data tab holds its own data set, worker and choices (made by newDataTab
// in main.js, fields listed there); a result tab holds one finished analysis
// (made in results.js). Events carry the data tab they are about.

export const app = {
  // From the first worker that is ready (main.js)
  languages: [],       // runner.languages().tags: [{tag, full_name}]
  hosts: [],
  retries: 2,
  defaults: null,      // runner.defaults(), for the analysis dialog
  lastLanguage: null,  // the tag picked most recently in any data tab; a new data tab starts with it

  // Tabs (tabs.js) — event "tab" when the active tab changes
  tabs: [],
  activeId: null,
};

let lastId = 0;
export const nextTabId = () => ++lastId;

export function activeTab() {
  return app.tabs.find((t) => t.id === app.activeId) ?? null;
}

export const isOpen = (t) => app.tabs.includes(t);
export const isActive = (t) => t !== null && app.activeId === t.id;

const listeners = new Map();

export function on(event, fn) {
  if (!listeners.has(event)) listeners.set(event, new Set());
  listeners.get(event).add(fn);
  return () => listeners.get(event).delete(fn);
}

export function emit(event, detail) {
  for (const fn of listeners.get(event) ?? []) fn(detail);
}

// One text column of data tab t (an entry of t.texts, made by addText in main.js); by default the
// one the toolbar's Concept group shows.
export function textOf(t, column = t.textColumn) {
  return t.texts.find((x) => x.column === column) ?? null;
}

// The concept of text entry x as the runner takes it.
export function concept(x) {
  return { full_doc: x.fullDoc, lexicon: [...x.lexicon] };
}

// Every text column's concept, keyed by column, as runner.row_plan() and runner.run() take them.
export function concepts(t) {
  return Object.fromEntries(t.texts.map((x) => [x.column, concept(x)]));
}

export function setConcept(t, x, { fullDoc = x.fullDoc, lexicon = x.lexicon } = {}) {
  x.fullDoc = fullDoc;
  x.lexicon = [...lexicon];
  emit("concept", t);
}
