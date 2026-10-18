// The window: the main toolbar, the tab toolbar and the status line; data
// tabs and their workers (start-up, crashes, setting Python up again after a
// restart); opening a file, and Tokenize.
//
// Every handler takes its tab at the start and, after each await, writes into
// that tab, not into whatever tab is active by then. The toolbars and the
// status line are built once and redraw from the active tab.

import { Python, PythonError, Cancelled } from "./python.js";
import { app, on, emit, setConcept, activeTab, isActive, nextTabId } from "./state.js";
import { h, count, fmtMedian, segmented, setEnabled } from "./ui.js";
import { createWait, mmss } from "./wait.js";
import { initAppearance } from "./appearance.js";
import { openLexicon, closeLexicon } from "./lexicon.js";
import { openAnalysis, closeAnalysis } from "./analysis.js";
import {
  initPacks, renderLanguageGroup, packFile, openPack, hasPackFile, chosenFullName, pythonRestarted,
  pickLanguage, downloadProgress, isStopped,
} from "./packs.js";
import { createSheet } from "./sheet.js";
import { initTabs, addTab, switchTo, setTitle, showError, hideError, syncChrome } from "./tabs.js";
import { initResultBar, showResultBar } from "./results.js";

const MAX_FILE_BYTES = 500e6;
const STARTING = {
  heading: "Starting Python",
  sentence: "Setting up Python in your browser. The first visit downloads it; later visits use the browser's cache. " +
    "Everything runs on your computer and your data is not sent anywhere.",
};
const TOKENIZING = "Splitting each text into words and looking them up in the word pack.";
export const RESTART_STEPS = [
  { title: "Starting Python" },
  { title: "Reading the file" },
  { title: "Opening the word pack" },
  { title: "Tokenizing" },
];

const group = (name, row, className = "grp") => h("div", { class: className }, row, h("div", { class: "gname" }, name));
const row = (...children) => h("div", { class: "row" }, ...children);

// ---- Main toolbar ----

const fileInput = h("input", {
  type: "file", accept: ".csv,.tsv,.xlsx,.xls,.ods", hidden: true,
  onchange: () => {
    const file = fileInput.files[0];
    fileInput.value = "";
    if (file) openData(file);
  },
});
const openBtn = h("button", { class: "btn", type: "button", onclick: () => fileInput.click() }, "Open data");
const appearanceSlot = h("div", { class: "row", id: "appearance-slot" });

document.getElementById("main-toolbar").append(
  group("Data", row(openBtn, fileInput)),
  group("View", appearanceSlot, "grp push-right"),
);
initAppearance(appearanceSlot);

// ---- Tab toolbar ----

const tabToolbar = document.getElementById("tab-toolbar");
const dataBar = h("div", { class: "data-bar" });
const resultBar = h("div", { class: "results-bar" });
const withActive = (fn) => () => {
  const t = activeTab();
  Promise.resolve().then(() => fn(t)).catch((e) => reportError(t, e));
};

const languageRow = row();
const columnSelect = h("select", { onchange: () => chooseTextColumn(activeTab(), columnSelect.value) });
const tokenizeBtn = h("button", { class: "btn", type: "button", onclick: withActive(tokenize) }, "Tokenize");
const conceptSwitch = segmented([["full", "Full text"], ["lexicon", "Lexicon"]], "lexicon",
  (value) => setConcept(activeTab(), { fullDoc: value === "full" }));
const lexiconBtn = h("button", { class: "btn", type: "button", onclick: withActive(openLexiconDialog) }, "Lexicon…");
const wordCount = h("span", { class: "word-count" });
const runBtn = h("button", { class: "btn primary", type: "button", onclick: withActive(openAnalysis) }, "Run analysis ▸");

dataBar.append(
  group("Language", languageRow),
  group("Text", row(h("span", { class: "lbl" }, "Column"), columnSelect, tokenizeBtn)),
  group("Concept", row(conceptSwitch, lexiconBtn, wordCount)),
  group("Analysis", row(runBtn), "grp push-right"),
);
tabToolbar.append(dataBar, resultBar);
initResultBar(resultBar);
renderLanguageGroup(languageRow);

function fillColumnSelect(t) {
  const columns = t.table?.columns ?? [];
  columnSelect.replaceChildren(
    h("option", { value: "", disabled: true, hidden: true }, columns.length ? "Pick a column" : "—"),
    ...columns.map((name) => h("option", { value: name }, name)));
  columnSelect.value = t.textColumn ?? "";
}

function updateToolbar() {
  const t = activeTab();
  const isData = t?.kind === "data";
  dataBar.hidden = !isData;
  resultBar.hidden = isData;
  if (!isData) {
    if (t) showResultBar(t);
    return;
  }
  columnSelect.disabled = !t.table;
  columnSelect.value = t.textColumn ?? "";

  const tokenizeWhy = !t.table ? "Open a data file first"
    : t.textColumn === null ? "Pick a text column"
      : !t.language ? "Pick a language" : "";
  setEnabled(tokenizeBtn, !tokenizeWhy, tokenizeWhy);

  conceptSwitch.set(t.fullDoc ? "full" : "lexicon");
  lexiconBtn.hidden = t.fullDoc;
  wordCount.hidden = t.fullDoc;
  wordCount.textContent = count(t.lexicon.length, "word");
  setEnabled(lexiconBtn, !!t.tokens, "Tokenize the text first");

  const runWhy = !t.table ? "Open a data file first"
    : !t.tokens ? "Tokenize the text first"
      : !t.fullDoc && !t.lexicon.length ? "Add at least one lexicon word" : "";
  setEnabled(runBtn, !runWhy, runWhy);
}

// ---- Status line ----

const statusEl = document.getElementById("status");
const bootItem = h("span", { class: "boot" });
const statusMain = h("div", { class: "status-main" });
const problemBox = h("input", {
  type: "checkbox",
  onchange: () => {
    const t = activeTab();
    t.problemOnly = problemBox.checked;
    t.sheet.refreshFilter();
  },
});
const problemToggle = h("label", { class: "problem-toggle" }, problemBox, "Show problem rows only");
statusEl.append(bootItem, statusMain, h("div", { class: "status-right" }, problemToggle));

function updateBootItem() {
  const t = activeTab();
  const now = performance.now();
  if (t?.kind !== "data" || !t.python) bootItem.textContent = "";
  else if (t.bootFailed) bootItem.textContent = `Could not start Python: ${t.bootFailed}. Reload the page to try again.`;
  else if (!t.pythonUp) bootItem.textContent = `${t.bootLabel}… ${mmss(now - t.bootStart)}`;
  else if (t.toolsLabel) bootItem.textContent = `${t.toolsLabel}… ${mmss(now - t.toolsStart)}`;
  else bootItem.textContent = "";
  bootItem.classList.toggle("warn", !!(t?.kind === "data" && t.bootFailed));
  bootItem.hidden = !bootItem.textContent;
}
setInterval(updateBootItem, 1000);

function renderStatus() {
  updateBootItem();
  const t = activeTab();
  const table = t?.kind === "data" ? t.table : null;
  const items = [];
  if (table) {
    items.push(h("span", {}, t.fileName));
    items.push(h("span", {}, `${count(table.rows.length, "row")} · ${count(table.columns.length, "column")}`));
    for (const note of table.notes) items.push(h("span", {}, note));
    if (t.textColumn !== null) {
      const noTokens = t.tokens?.no_tokens.length ?? 0;
      const parts = [count(t.emptyRows.length, "empty text")];
      if (t.tokens) parts.push(`${count(noTokens, "row")} with no tokens`);
      items.push(h("span", { class: t.emptyRows.length || noTokens ? "warn" : null }, parts.join(" · ")));
    }
    if (t.tokens) items.push(h("span", {}, `median ${fmtMedian(t.tokens.median)} tokens per row`));
    if (!t.fullDoc) {
      const found = t.lexiconFound === null ? "" : `, found in ${count(t.lexiconFound, "text")}`;
      items.push(h("span", {}, `lexicon: ${count(t.lexicon.length, "word")}${found}`));
    }
  }
  statusMain.replaceChildren(...items);
  problemToggle.hidden = !table || t.textColumn === null;
  problemBox.checked = !!table && t.problemOnly;
}

async function refreshLexiconCount(t) {
  const mine = ++t.lexiconSeq;
  t.lexiconFound = null;
  if (isActive(t)) renderStatus();
  // During a replay the new worker has no corpus yet; replaySetup counts again when it is done.
  if (t.replaying || t.lexiconOpen || t.fullDoc || !t.tokens || !t.lexicon.length) return;
  try {
    const { docs_any: docsAny } = await t.python.call("coverage", [[...t.lexicon], null]);
    if (mine !== t.lexiconSeq) return;
    t.lexiconFound = docsAny;
    if (isActive(t)) renderStatus();
  } catch (e) {
    if (mine === t.lexiconSeq) reportError(t, e);
  }
}

// The dialog computes coverage itself, so the status line counts again only once it closes.
export async function openLexiconDialog(t) {
  t.lexiconOpen = true;
  try {
    await openLexicon(t);
  } finally {
    t.lexiconOpen = false;
    refreshLexiconCount(t);
  }
}

// ---- Errors ----

// Whether an error of tab t's action is shown: not a call cancelled by a
// restart or by closing the tab, and not the call a dead worker took down
// (onFatal reports that once; the call rejects with the same message).
export function reportable(t, e) {
  if (e instanceof Cancelled) return false;
  return e instanceof PythonError || e?.message !== t.fatalMessage;
}

export function reportError(t, e) {
  if (reportable(t, e)) showError(t, e?.message ?? String(e));
}

// ---- Events ----
// Redraws are for the active tab only; a tab's own state changes whether it is active or not.

on("table", (t) => {
  t.sheet.showTable();
  if (!isActive(t)) return;
  fillColumnSelect(t);
  updateToolbar();
  renderStatus();
});
on("text-column", (t) => {
  t.sheet.refreshMarks();
  if (!isActive(t)) return;
  updateToolbar();
  renderStatus();
});
on("tokens", (t) => {
  t.sheet.refreshMarks();
  if (isActive(t)) updateToolbar();
  refreshLexiconCount(t);
});
on("concept", (t) => {
  if (isActive(t)) updateToolbar();
  refreshLexiconCount(t);
});
on("pack", (t) => {
  if (t.tokens && t.tokensPack !== chosenFullName(t)) {
    t.tokens = null;
    t.tokensPack = null;
    emit("tokens", t);
  }
  if (isActive(t)) updateToolbar();
});
on("tab", (t) => {
  if (t.kind === "data") fillColumnSelect(t);
  updateToolbar();
  renderLanguageGroup();
  renderStatus();
});

// ---- Data tabs ----

const sheetEl = document.getElementById("sheet");
const tabArea = document.getElementById("tab-area");

// A new empty data tab, added at the end of the strip (not made active).
// It has no worker until ensurePython; it starts with the most recently picked language.
function newTab() {
  const t = {
    kind: "data", id: nextTabId(), title: "",
    python: null,
    // Its worker's start-up
    pythonUp: false,      // the current worker has imported runner.py
    everUp: false,        // this tab's Python has started once
    bootFailed: null,     // start-up error message
    bootLabel: "Starting Python",
    bootStart: 0,
    toolsLabel: null,
    toolsStart: 0,
    replaying: false,
    recovering: false,    // restarted after a crash, and the new worker has not loaded its tools yet
    fatalMessage: null,
    epoch: 0,             // restarts of its worker (packs.js)
    // Its red bar (tabs.js)
    error: null,
    errorMark: false,     // an error came while the tab was not active
    // Data file — event "table"
    file: null,           // the File, kept to replay the setup after a restart
    fileName: "",
    table: null,          // runner.load_table(): {columns, rows, numeric, notes}
    // Text column — event "text-column"
    textColumn: null,
    emptyRows: [],        // runner.check_text(): row numbers with empty text
    // Tokens — event "tokens"; null until Tokenize, reset by a new text column or pack
    tokens: null,         // runner.tokenize(): {tokens, no_tokens, median}
    tokensPack: null,     // full name of the pack the tokens came from
    // Language and pack (packs.js) — event "pack"
    language: null,       // the chosen tag
    pack: null,           // {fullName, file} once the pack is opened in this tab's worker
    // Concept (here and lexicon.js) — event "concept"
    fullDoc: false,
    lexicon: [],          // words in the order they were added
    lexiconFound: null,   // texts with a lexicon word, for the status line
    lexiconOpen: false,
    analysis: null,       // the analysis dialog's choices (analysis.js)
    problemOnly: false,   // the sheet shows problem rows only
    runs: 0,              // runs so far, for the result tabs' numbers
    // Drop answers to requests a newer one has overtaken
    columnSeq: 0,
    lexiconSeq: 0,
  };
  t.pane = h("div", { class: "pane" });
  sheetEl.append(t.pane);
  t.sheet = createSheet(t.pane, t, { onUseAsText: (name) => chooseTextColumn(t, name) });
  t.wait = createWait({ parent: tabArea, onChange: syncChrome });
  setTitle(t, null);
  addTab(t);
  if (app.lastLanguage) pickLanguage(t, app.lastLanguage);
  return t;
}

// An empty data tab has no file and is not busy.
const isEmpty = (t) => t.kind === "data" && !t.file && !t.wait.up;

// ---- Python, one worker per data tab ----

// Starts tab t's worker if it has none: when a file is opened into it, or a pack download needs it.
export function ensurePython(t) {
  if (t.python) return;
  t.python = new Python();
  t.bootStart = performance.now();
  t.python.onBoot((msg) => onBoot(t, msg));
  t.python.onFatal((message) => onFatal(t, message));
  if (isActive(t)) updateBootItem();
}

function onBoot(t, msg) {
  if (msg.phase === "python" || msg.phase === "packages") {
    if (msg.phase === "python") t.bootStart = performance.now();
    t.pythonUp = false;
    t.bootLabel = msg.label;
  } else if (msg.phase === "ready") {
    t.pythonUp = true;
    if (!t.everUp) {
      t.everUp = true;
      loadAppInfo(t);
    }
  } else if (msg.phase === "tools") {
    t.toolsLabel = msg.label;
    t.toolsStart = performance.now();
  } else if (msg.phase === "tools-ready") {
    t.toolsLabel = null;
    t.recovering = false;
  } else if (msg.phase === "tools-failed") {
    t.toolsLabel = null;
    t.recovering = false;
    showError(t, msg.label);
  }
  if (isActive(t)) updateBootItem();
}

function onFatal(t, message) {
  t.fatalMessage = message;
  if (t.replaying) {
    // The replay's own call rejects and its caller shows the error; a fresh worker
    // is started without a second replay, so the next action does not meet a dead one.
    t.python.restart();
    pythonRestarted(t);
    return;
  }
  if (!t.everUp) {
    t.bootFailed = message;
    if (isActive(t)) updateBootItem();
    return;
  }
  showError(t, `Python stopped: ${message}`);
  // A worker that dies again before it is fully up (tools that cannot load) is not restarted again.
  if (t.recovering) return;
  t.recovering = true;
  // The tab's pop-up is not window-modal: it would sit under a dialog of this tab.
  if (isActive(t)) {
    closeLexicon();
    closeAnalysis();
  }
  t.python.restart();
  const wait = t.wait.show({
    heading: "Restarting Python",
    sentence: "Python stopped and starts again. It repeats the setup, so your data, word pack and lexicon are kept.",
    steps: RESTART_STEPS,
  });
  // Replayed once. If the replay fails too, the tab stops there: the red bar keeps
  // the first message and the data stays unloaded (replaySetup unloads it).
  replaySetup(wait, t).catch(() => {}).finally(() => wait.close());
}

// The language list and the analysis defaults, asked once from the first worker that is ready.
let appInfoAsked = false;
async function loadAppInfo(t) {
  if (appInfoAsked) return;
  appInfoAsked = true;
  try {
    const { tags, hosts, retries } = await t.python.call("languages");
    Object.assign(app, { languages: tags, hosts, retries });
    renderLanguageGroup();
    app.defaults ??= await t.python.call("defaults");
  } catch (e) {
    // Asked again by another worker that is up, or else by the next one that becomes ready.
    appInfoAsked = false;
    reportError(t, e);
    const other = app.tabs.find((x) => x.kind === "data" && x !== t && x.pythonUp);
    if (other) loadAppInfo(other);
  }
}

// After t.python.restart(): repeats load_table, check_text, open_pack and tokenize
// as tab t had them, with wait.step(i) on [Starting Python, Reading the file,
// Opening the word pack, Tokenizing]. Rejects if any of them fails; the tab's
// data is then unloaded, since its Python no longer holds it.
export async function replaySetup(wait, t) {
  pythonRestarted(t);
  t.pythonUp = false;
  t.replaying = true;
  try {
    wait.step(0);
    await t.python.ready();
    if (t.file) {
      wait.step(1);
      await t.python.call("load_table", [{ $file: "data" }, t.fileName], { files: { data: t.file } });
      if (t.textColumn !== null) await t.python.call("check_text", [t.textColumn]);
    }
    if (t.pack) {
      wait.step(2);
      await t.python.call("open_pack", [{ $file: "pack" }], { files: { pack: t.pack.file } });
    }
    if (t.tokens) {
      wait.step(3);
      await t.python.call("tokenize", [t.textColumn]);
    }
  } catch (e) {
    t.replaying = false;
    unloadData(t);
    throw e;
  }
  t.replaying = false;
  refreshLexiconCount(t);
}

function unloadData(t) {
  Object.assign(t, {
    file: null, fileName: "", table: null, textColumn: null, emptyRows: [], tokens: null, tokensPack: null, pack: null,
  });
  setTitle(t, null);
  emit("table", t);
  emit("text-column", t);
  emit("tokens", t);
  emit("pack", t);
}

// ---- Open a file ----

function pickTextColumn({ columns, rows, numeric }) {
  let best = null;
  let bestMean = -1;
  columns.forEach((name, j) => {
    if (numeric[j]) return;
    let total = 0;
    for (const cells of rows) total += (cells[j] ?? "").length;
    const mean = rows.length ? total / rows.length : 0;
    if (mean > bestMean) {
      best = name;
      bestMean = mean;
    }
  });
  return best;
}

function setTextColumn(t, name, emptyRows) {
  t.textColumn = name;
  t.emptyRows = emptyRows;
  t.tokens = null;
  t.tokensPack = null;
  emit("text-column", t);
  emit("tokens", t);
}

// Into the active tab if it is an empty data tab, else into an open empty data tab, else into a new one.
function openData(file) {
  const active = activeTab();
  const t = (active && isEmpty(active) ? active : app.tabs.find(isEmpty)) ?? newTab();
  if (!isActive(t)) switchTo(t);
  openFile(t, file);
}

async function openFile(t, file) {
  if (t.wait.up) return;
  hideError(t);
  setTitle(t, file.name);
  ensurePython(t);
  if (file.size > MAX_FILE_BYTES) {
    setTitle(t, null);
    showError(t, "Files over 500 MB are not supported in the browser");
    return;
  }
  const reading = { heading: "Reading the file", sentence: `Reading ${file.name}.` };
  try {
    const wait = t.wait.show(t.pythonUp ? reading : STARTING);
    try {
      if (!t.pythonUp) {
        await t.python.ready();
        wait.set(reading);
      }
      const table = await t.python.call("load_table", [{ $file: "data" }, file.name], { files: { data: file } });
      Object.assign(t, { file, fileName: file.name, table, textColumn: null, emptyRows: [], tokens: null, tokensPack: null });
      emit("table", t);
      const column = pickTextColumn(table);
      const { empty } = column === null ? { empty: [] } : await t.python.call("check_text", [column]);
      setTextColumn(t, column, empty);
    } finally {
      wait.close();
    }
  } catch (e) {
    if (!t.file) setTitle(t, null);
    reportError(t, e);
  }
}

// From the Column dropdown or a header's "Use as text column".
async function chooseTextColumn(t, name) {
  if (name === t.textColumn) return;
  hideError(t);
  const mine = ++t.columnSeq;
  try {
    const { empty } = await t.python.call("check_text", [name]);
    if (mine === t.columnSeq) setTextColumn(t, name, empty);
  } catch (e) {
    if (mine !== t.columnSeq) return;
    reportError(t, e);
    if (isActive(t)) updateToolbar();
  }
}

const hasFiles = (e) => e.dataTransfer?.types?.includes("Files");
let dragDepth = 0;

// A dropped file goes where Open data puts it, so only an open dialog stops it.
const canDrop = () => !document.querySelector("dialog[open]");

document.addEventListener("dragenter", (e) => {
  if (!hasFiles(e)) return;
  dragDepth++;
  document.body.classList.toggle("dragging", canDrop());
});
document.addEventListener("dragleave", (e) => {
  if (!hasFiles(e)) return;
  dragDepth = Math.max(0, dragDepth - 1);
  if (!dragDepth) document.body.classList.remove("dragging");
});
document.addEventListener("dragover", (e) => {
  if (hasFiles(e)) e.preventDefault();
});
document.addEventListener("drop", (e) => {
  if (!hasFiles(e)) return;
  e.preventDefault();
  dragDepth = 0;
  document.body.classList.remove("dragging");
  const file = e.dataTransfer.files[0];
  if (file && canDrop()) openData(file);
});

// ---- Tokenize ----

async function tokenize(t) {
  if (t.wait.up) return;
  hideError(t);
  const column = t.textColumn;
  const fullName = chosenFullName(t);
  try {
    const packOpen = t.pack?.fullName === fullName;
    const downloading = !packOpen && !hasPackFile(t);
    const steps = packOpen ? undefined : [
      ...(downloading ? [{ title: "Downloading the word pack" }] : []),
      { title: "Opening the word pack", sentence: `Opening ${fullName} and checking that it is complete.` },
      { title: "Tokenizing", sentence: TOKENIZING },
    ];
    let cancel;
    const cancelled = new Promise((resolve) => { cancel = resolve; });
    const wait = t.wait.show({
      heading: "Tokenizing",
      sentence: TOKENIZING,
      steps,
      cancel: downloading ? { label: "Cancel", onCancel: () => cancel(true) } : undefined,
    });
    try {
      let step = 0;
      if (downloading) {
        wait.step(step++);
        const sofar = downloadProgress(fullName);
        if (sofar) wait.progress(sofar.loaded, sofar.total);
        // null: a download ended. Another pack's download may run first; its progress is not this one's.
        const off = on("download", (d) => {
          if (d && d.fullName !== fullName) return;
          wait.progress(d ? d.loaded : null, d?.total);
        });
        try {
          // Cancel closes the pop-up and skips Tokenize; the download goes on in the background.
          if (await Promise.race([packFile(t).then(() => false), cancelled])) return;
        } finally {
          off();
          wait.progress(null);
        }
        wait.set({ cancel: null });
      }
      if (!packOpen) {
        wait.step(step++);
        await openPack(t);
        wait.step(step);
      }
      const result = await t.python.call("tokenize", [column]);
      if (t.textColumn !== column || chosenFullName(t) !== fullName) return;
      t.tokens = result;
      t.tokensPack = fullName;
      emit("tokens", t);
    } finally {
      wait.close();
    }
  } catch (e) {
    // The download was cancelled, perhaps from another tab's Language group: not an error.
    if (!isStopped(e)) reportError(t, e);
  }
}

// ---- Start ----

initTabs({ newTab });
const first = newTab();
switchTo(first);
ensurePython(first);
initPacks();
