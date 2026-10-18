// The tab strip: a data tab followed by its result tabs, as one group.
// Adding, switching and closing tabs; the spinner, dot and error marks; the
// red bar, which shows the active data tab's error.

import { app, activeTab, isActive, emit } from "./state.js";
import { h, count } from "./ui.js";

const GROUP_COLOURS = 3;   // .g0 … .g2 in main.css
const NEW_DATA = "New data";

const strip = document.getElementById("tab-strip");
const toolbar = document.getElementById("tab-toolbar");
const errorBar = document.getElementById("error-bar");
let nextColour = 0;
let newEmptyTab = null;

// newTab() adds an empty data tab, for when the last tab is closed.
export function initTabs({ newTab }) {
  newEmptyTab = newTab;
  errorBar.querySelector(".icon-btn").addEventListener("click", () => {
    const t = activeTab();
    if (t?.kind === "data") hideError(t);
  });
}

// A data tab goes at the end of the strip, a result tab at the end of its data tab's group.
// The new tab is not made active.
export function addTab(tab) {
  if (tab.kind === "data") {
    tab.colour = nextColour++ % GROUP_COLOURS;
    app.tabs.push(tab);
    tab.wait.setVisible(false);
  } else {
    const last = app.tabs.findLast((x) => x === tab.data || x.data === tab.data);
    app.tabs.splice(app.tabs.indexOf(last) + 1, 0, tab);
  }
  tab.pane.classList.add("off");
  syncChrome();
}

export function switchTo(tab) {
  app.activeId = tab.id;
  if (tab.kind === "result") tab.dot = false;
  else tab.errorMark = false;
  for (const x of app.tabs) {
    // Hidden by visibility, not display: a report in a hidden tab still lays itself out.
    x.pane.classList.toggle("off", x !== tab);
    if (x.kind === "data") x.wait.setVisible(x === tab);
  }
  syncChrome();
  emit("tab", tab);
}

// A data tab is named by its file; two with the same name get (2), (3), ….
// No name gives "New data".
export function setTitle(t, fileName) {
  let name = fileName || NEW_DATA;
  if (fileName) {
    const taken = new Set(app.tabs.filter((x) => x.kind === "data" && x !== t).map((x) => x.title));
    for (let n = 2; taken.has(name); n++) name = `${fileName} (${n})`;
  }
  t.title = name;
  renderStrip();
}

// A data tab closes with its result tabs, after one question when it has a file.
export function requestClose(tab) {
  if (tab.kind === "result") {
    closeTabs([tab]);
    return;
  }
  const results = app.tabs.filter((x) => x.data === tab);
  if (tab.file) {
    const rest = results.length ? ` and its ${count(results.length, "result")}` : "";
    const heading = tab.wait.heading;
    const question = tab.wait.up
      ? `${tab.title} is ${heading.charAt(0).toLowerCase()}${heading.slice(1)}. Close it${rest}?`
      : `Close ${tab.title}${rest}?`;
    if (!window.confirm(question)) return;
  }
  closeTabs([tab, ...results]);
}

// `closing` is one tab, or a data tab with its results: next to each other in the strip.
function closeTabs(closing) {
  const first = app.tabs.indexOf(closing[0]);
  const last = app.tabs.indexOf(closing.at(-1));
  const wasActive = closing.some(isActive);
  const next = app.tabs[last + 1] ?? app.tabs[first - 1] ?? null;
  for (const t of closing) {
    if (t.kind === "data") {
      // Ends whatever the worker was doing; the waiting calls reject with Cancelled.
      t.python?.close();
      t.sheet.destroy();
      t.wait.destroy();
    }
    t.pane.remove();
  }
  app.tabs = app.tabs.filter((t) => !closing.includes(t));
  if (!app.tabs.length) {
    switchTo(newEmptyTab());
  } else if (wasActive) {
    switchTo(next);
  } else {
    syncChrome();
  }
}

// ---- Errors: one red bar, showing the active data tab's ----

export function showError(t, message) {
  t.error = message;
  if (!isActive(t)) t.errorMark = true;
  syncChrome();
}

export function hideError(t) {
  t.error = null;
  t.errorMark = false;
  syncChrome();
}

// ---- Drawing ----

// The strip, the red bar, and what the active tab's pop-up makes inert.
export function syncChrome() {
  renderStrip();
  const t = activeTab();
  const message = t?.kind === "data" ? t.error : null;
  errorBar.hidden = !message;
  if (message) errorBar.querySelector(".msg").textContent = message;
  // The pop-up is not window-modal: inert keeps clicks and the keyboard out of its tab.
  const busy = t?.kind === "data" && t.wait.up;
  toolbar.inert = busy;
  errorBar.inert = busy;
  for (const x of app.tabs) if (x.kind === "data") x.pane.inert = x.wait.up;
}

function renderStrip() {
  const groups = [];
  for (const t of app.tabs) {
    if (t.kind === "data") groups.push(h("div", { class: `tab-group g${t.colour}`, role: "presentation" }));
    groups.at(-1).append(tabEl(t));
  }
  strip.replaceChildren(...groups);
}

function tabEl(t) {
  const on = isActive(t);
  const marks = [];
  if (t.kind === "data" && t.wait.up) marks.push(h("span", { class: "tab-spin", title: "Working" }));
  if (t.kind === "data" && t.errorMark) marks.push(h("span", { class: "tab-err", title: "An error happened in this tab" }, "!"));
  if (t.kind === "result" && t.dot) marks.push(h("span", { class: "tab-dot", title: "New result" }));
  return h("div", { class: `tab ${t.kind}${on ? " on" : ""}` },
    h("button", {
      class: "tab-main", type: "button", role: "tab", "aria-selected": String(on),
      onclick: () => { if (!isActive(t)) switchTo(t); },
    }, h("span", { class: "tab-name" }, t.title), marks),
    h("button", {
      class: "tab-x", type: "button", title: `Close ${t.title}`, "aria-label": `Close ${t.title}`,
      onclick: () => requestClose(t),
    }, "✕"));
}

// ---- Leaving the page ----

// Nothing the tabs hold is kept, so the browser asks first.
window.addEventListener("beforeunload", (e) => {
  if (app.tabs.some((t) => t.kind === "data" && t.file)) {
    e.preventDefault();
    e.returnValue = "";
  }
});
