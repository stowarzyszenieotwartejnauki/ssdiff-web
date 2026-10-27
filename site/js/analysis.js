// The analysis dialog: the type of analysis, its texts, outcome and covariates
// (a Regression formula with ssd(...) text terms), the rows it will use, the
// less common settings (More settings), and the run.
// The dialog closes when Run starts; the run goes on under its data tab's pop-up.

import { app, on, concept, concepts, setConcept, textOf, isOpen, isActive } from "./state.js";
import { Cancelled } from "./python.js";
import { h, fmtInt, count, segmented, openModal, setEnabled } from "./ui.js";
import { showError } from "./tabs.js";
import { addResultTab } from "./results.js";
import { replaySetup, RESTART_STEPS, openLexiconDialog, reportable, reportError } from "./main.js";

const TYPES = [
  ["regression", "Regression", "One outcome, on PCA components of the texts. Covariates and random effects allowed."],
  ["pls", "PLS", "One numeric outcome. Finds the semantic gradient that predicts it."],
  ["multipls", "Many-outcome PLS", "Two or more numeric outcomes. Finds dimensions shared by them."],
  ["groups", "Groups", "Group labels. Compares the groups' texts."],
];
const TYPE_NAME = Object.fromEntries(TYPES.map(([key, name]) => [key, name]));

const FAMILIES = [
  ["gaussian", "Gaussian", "continuous"],
  ["binomial", "Binomial", "0/1"],
  ["poisson", "Poisson", "counts"],
  ["negativebinomial", "Negative binomial", "counts"],
  ["gamma", "Gamma", "positive"],
  ["inversegaussian", "Inverse Gaussian", "positive"],
];
const FAMILY_NAME = Object.fromEntries(FAMILIES.map(([key, name]) => [key, name]));

// The links glmm takes per family, its default first. Mirrors `_FAMILIES` in
// glmm/__init__.py and must change with it. glmm's table is private; a link it
// does not take fails at Run with glmm's own message, so a stale copy cannot
// give a wrong fit.
const LINKS = {
  gaussian: ["identity"],
  binomial: ["logit", "probit", "cloglog"],
  poisson: ["log"],
  negativebinomial: ["log"],
  gamma: ["log", "inverse"],
  inversegaussian: ["log", "inverse_squared"],
};

const CORRECTIONS = [
  ["holm", "Holm"],
  ["bonferroni", "Bonferroni"],
  ["fdr_bh", "FDR (Benjamini–Hochberg)"],
  ["none", "None"],
];
const CORRECTED = {
  holm: "Holm-corrected",
  bonferroni: "Bonferroni-corrected",
  fdr_bh: "FDR-corrected (Benjamini–Hochberg)",
};

// The steps `run` reports, as indexes into the waiting pop-up's steps.
const RUN_STEPS = { vectors: 0, fit: 1, results: 2 };

// Where the numbers start when the user switches *PCA components* or *PLS
// components* from Auto to a number; ssdiff has no default number for either.
const FIRST_FIXED_K = "10";
const FIRST_PLS_K = "3";

let dialogOpen = false;
let current = null;   // the open dialog's modal

// Closes the dialog if it is open (its tab's worker crashed).
export function closeAnalysis() {
  current?.close();
}

// Asked once at start-up (main.js); asked here only if that answer is not in yet.
async function getDefaults(t) {
  app.defaults ??= await t.python.call("defaults");
  return app.defaults;
}

const parse = (text) => (String(text).trim() === "" ? NaN : Number(text));
const isInt = (min) => (x) => Number.isInteger(x) && x >= min;
const usesFormula = (kind) => kind === "regression" || kind === "pls";

function initialChoices(d) {
  return {
    kind: "regression",
    // The text column of the types with one text; Regression takes its texts from the formula.
    text: { pls: "", multipls: "", groups: "" },
    outcome: { regression: "", pls: "", groups: "" },
    ticked: [],
    formula: { regression: "", pls: "" },
    family: "gaussian",
    pcaFixed: false,
    fixedK: FIRST_FIXED_K,
    // Many-outcome PLS: null while Gradients follows the number of ticked outcomes.
    gradients: { pls: "1", multipls: null },
    rotate: { pls: "words", multipls: "words" },
    // Groups: null until decided for the picked column (ticked when it has more than 5 values).
    medianSplit: null,
    moreOpen: false,
    settings: {
      // One value for every type: they mean the same thing in each.
      shared: {
        window: String(d.ssd.window),
        sif_a: String(d.ssd.sif_a),
        random_state: String(d.pls.random_state),
      },
      pls: {
        kAuto: d.pls.k === "auto",
        k: d.pls.k === "auto" ? FIRST_PLS_K : String(d.pls.k),
        k_max: String(d.pls.k_max),
        n_splits: String(d.pls.n_splits),
        test: d.pls.test,
      },
      multipls: { n_splits: String(d.multipls.n_splits), n_perm: String(d.multipls.n_perm) },
      regression: {
        link: LINKS.gaussian[0],
        k_min: String(d.regression.k_min),
        k_max: String(d.regression.k_max),
        k_step: String(d.regression.k_step),
      },
      groups: { n_perm: String(d.groups.n_perm), correction: d.groups.correction },
    },
  };
}

// The settings under More settings for one type. `visible` false rows keep
// their value and still go to the run, but are not shown, counted or checked.
function settingDefs(kind, a, d) {
  const sh = a.settings.shared;
  const s = a.settings[kind];
  const num = (store, key, label, def, check, visible = true) => ({ type: "num", store, key, label, def, check, visible });
  const rows = [
    num(sh, "window", "Context window (words each side)", d.ssd.window, isInt(1)),
    num(sh, "sif_a", "SIF weight", d.ssd.sif_a, (x) => Number.isFinite(x) && x > 0),
  ];
  if (kind !== "regression") rows.push(num(sh, "random_state", "Random seed", d[kind].random_state, isInt(0)));
  if (kind === "pls") {
    rows.push(
      { type: "k", store: s, label: "PLS components", def: d.pls.k, visible: true },
      num(s, "k_max", "Up to", d.pls.k_max, isInt(1), s.kAuto),
      num(s, "n_splits", "Random splits for the test", d.pls.n_splits, isInt(1), s.test),
      { type: "select", store: s, key: "test", label: "Run the significance test", def: d.pls.test,
        options: [[true, "On"], [false, "Off"]], seg: true, visible: true });
  }
  if (kind === "multipls") {
    rows.push(
      num(s, "n_splits", "Random splits", d.multipls.n_splits, isInt(1)),
      num(s, "n_perm", "Permutations", d.multipls.n_perm, isInt(1)));
  }
  if (kind === "regression") {
    const links = LINKS[a.family];
    const ordered = () => !(parse(s.k_min) > parse(s.k_max));
    rows.push(
      { type: "select", store: s, key: "link", label: "Link", def: links[0],
        options: links.map((l) => [l, l]), visible: links.length > 1 },
      num(s, "k_min", "PCA components from", d.regression.k_min, (x) => isInt(1)(x) && ordered(), !a.pcaFixed),
      num(s, "k_max", "to", d.regression.k_max, (x) => isInt(1)(x) && ordered(), !a.pcaFixed),
      num(s, "k_step", "step", d.regression.k_step, isInt(1), !a.pcaFixed));
  }
  if (kind === "groups") {
    rows.push(
      num(s, "n_perm", "Permutations", d.groups.n_perm, isInt(1)),
      { type: "select", store: s, key: "correction", label: "Correction", def: d.groups.correction,
        options: CORRECTIONS, visible: true });
  }
  return rows;
}

function rowValue(row) {
  if (row.type === "num") return parse(row.store[row.key]);
  if (row.type === "k") return row.store.kAuto ? "auto" : parse(row.store.k);
  return row.store[row.key];
}

function rowValid(row) {
  if (row.type === "num") return row.check(rowValue(row));
  if (row.type === "k") return row.store.kAuto || isInt(1)(rowValue(row));
  return true;
}

const rowChanged = (row) => rowValue(row) !== row.def;

function resetRow(row) {
  if (row.type === "num") row.store[row.key] = String(row.def);
  else if (row.type === "k") {
    row.store.kAuto = row.def === "auto";
    if (!row.store.kAuto) row.store.k = String(row.def);
  } else row.store[row.key] = row.def;
}

function defLabel(row) {
  if (row.type === "k") return row.def === "auto" ? "Auto" : String(row.def);
  if (row.type === "select") return row.options.find(([v]) => v === row.def)?.[1] ?? String(row.def);
  return String(row.def);
}

// Every setting goes to the run; one that is out of range while hidden goes at its default.
function runOptions(a, d) {
  const kind = a.kind;
  const options = {};
  for (const row of settingDefs(kind, a, d)) {
    const value = rowValid(row) ? rowValue(row) : row.def;
    options[row.type === "k" ? "k" : row.key] = value;
  }
  if (kind === "regression") {
    options.family = a.family;
    options.fixed_k = a.pcaFixed ? parse(a.fixedK) : null;
  }
  if (kind === "pls") {
    options.ssd_gradients = parse(a.gradients.pls);
    options.rotate = a.rotate.pls === "off" ? null : a.rotate.pls;
  }
  if (kind === "multipls") {
    options.ssd_gradients = a.gradients.multipls === null ? a.ticked.length : parse(a.gradients.multipls);
    options.rotate = a.rotate.multipls === "off" ? null : a.rotate.multipls;
  }
  if (kind === "groups") options.median_split = !!a.medianSplit;
  return options;
}

// The terms a text term is joined to by * or :, e.g. sex in sex*ssd(text): the text gradient differs by them.
function moderators(formula) {
  const names = new Set();
  for (const m of formula.matchAll(/(\w+)\s*[*:]\s*ssd\(/g)) names.add(m[1]);
  for (const m of formula.matchAll(/ssd\([^()]*\)\s*[*:]\s*(\w+)/g)) names.add(m[1]);
  names.delete("ssd");
  return [...names];
}

function fitSentence(kind, o, formula, nOutcomes) {
  const covariates = /\w/.test(formula.replace(/ssd\([^()]*\)/g, ""));
  const rotating = o.ssd_gradients >= 2 && o.rotate ? `, then rotating ${fmtInt(o.ssd_gradients)} gradients` : "";
  if (kind === "regression") {
    const model = `the ${FAMILY_NAME[o.family]} model`;
    const mods = moderators(formula);
    const tail = (covariates ? " with your covariates" : "")
      + (mods.length ? `, the text gradient differing by ${mods.join(" and ")}` : "");
    return o.fixed_k === null
      ? `Trying ${fmtInt(o.k_min)} to ${fmtInt(o.k_max)} PCA components to find the best number, then fitting ${model}${tail}.`
      : `Fitting ${model} on ${fmtInt(o.fixed_k)} PCA components${tail}.`;
  }
  if (kind === "pls") {
    const auto = o.k === "auto";
    let s = auto ? "Choosing the number of PLS components" : `Fitting PLS with ${count(o.k, "component")}`;
    if (o.test) {
      const splits = `${fmtInt(o.n_splits)} random splits of the data`;
      s += auto ? `, then testing the fit on ${splits}` : ` and testing it on ${splits}`;
    }
    if (covariates) s += ", after taking out the covariates";
    return `${s}${rotating}.`;
  }
  if (kind === "multipls") {
    return `Finding the dimensions shared by the ${fmtInt(nOutcomes)} outcomes, then testing them on `
      + `${fmtInt(o.n_splits)} random splits with ${count(o.n_perm, "permutation")}${rotating}.`;
  }
  const corrected = CORRECTED[o.correction];
  return `Comparing every pair of groups with ${count(o.n_perm, "permutation")}${corrected ? `, ${corrected}` : ""}.`;
}

// xs: the text entries the run uses.
function runSteps(xs, kind, options, formula, nOutcomes) {
  const full = xs.filter((x) => x.fullDoc).length;
  return [
    {
      title: "Building document vectors",
      sentence: full === xs.length ? "Averaging the word vectors of each text into one vector."
        : full === 0 ? "Averaging the word vectors around each lexicon word into one vector per text."
          : "Averaging the word vectors of each text, or around each lexicon word, into one vector per text.",
    },
    { title: "Fitting and testing", sentence: fitSentence(kind, options, formula, nOutcomes) },
    { title: "Preparing results", sentence: "Picking the key words, word clusters and example passages for the results page." },
  ];
}

// "10 cells are not numbers (n/a ×9, ? ×1): treated as missing."
function notNumbersLine(info) {
  const verb = info.not_numbers === 1 ? "is not a number" : "are not numbers";
  const top = info.top.map(([value, n]) => `${value} ×${fmtInt(n)}`).join(", ");
  return `${count(info.not_numbers, "cell")} ${verb} (${top}): treated as missing.`;
}

function notNumbersNote(info) {
  if (info.numbers === 0) return "no numbers";
  if (info.not_numbers === 0) return "";
  return `${count(info.not_numbers, "cell")} ${info.not_numbers === 1 ? "is not a number" : "are not numbers"}`;
}

// "PLS · outcome y · text response (a lexicon of 2 words) · ~ age"
function howLine(xs, kind, outcomes, formula) {
  const label = kind === "groups" ? "groups from" : outcomes.length > 1 ? "outcomes" : "outcome";
  const texts = xs.map((x) => `${x.column} (${x.fullDoc ? "full text" : `a lexicon of ${count(x.lexicon.length, "word")}`})`);
  const parts = [
    TYPE_NAME[kind],
    `${label} ${outcomes.join(", ")}`,
    `${xs.length > 1 ? "texts" : "text"} ${texts.join(", ")}`,
  ];
  if (formula) parts.push(`~ ${formula}`);
  return parts.join(" · ");
}

// The dialog for data tab t, with t's choices (t.analysis). `error` is shown
// at once: the message of a run that failed.
export async function openAnalysis(t, { error = null } = {}) {
  if (dialogOpen) return;
  dialogOpen = true;
  let d, cols, textCols;
  try {
    [d, cols, textCols] = await Promise.all([getDefaults(t), t.python.call("columns"), t.python.call("texts")]);
  } catch (e) {
    dialogOpen = false;
    reportError(t, e);
    return;
  }
  t.analysis ??= initialChoices(d);
  const a = t.analysis;

  // Choices that name columns of an earlier file are dropped.
  const names = new Set(cols.map((c) => c.name));
  for (const kind of Object.keys(a.outcome)) {
    if (a.outcome[kind] && !names.has(a.outcome[kind])) {
      a.outcome[kind] = "";
      if (kind === "groups") a.medianSplit = null;
    }
  }
  a.ticked = a.ticked.filter((n) => names.has(n));
  const colByName = new Map(cols.map((c) => [c.name, c]));
  const tokenized = textCols.filter((x) => x.tokenized);
  for (const kind of Object.keys(a.text)) {
    if (!tokenized.some((x) => x.name === a.text[kind])) a.text[kind] = tokenized[0]?.name ?? "";
  }

  const infoCache = new Map();
  const outcomeInfo = (name) => {
    if (!infoCache.has(name)) {
      infoCache.set(name, t.python.call("outcome_info", [name]).catch((error) => {
        infoCache.delete(name);
        throw error;
      }));
    }
    return infoCache.get(name);
  };

  let seq = 0;               // recounts; a response from an older one is ignored
  let groupsRes = null;      // groups() for the current Groups column and split
  let planRes = null;        // row_plan() for the current choices, null while it is counted
  let lexiconOpen = false;
  let formulaTimer = null;
  let menu = null;
  let closed = false;

  // ── Footer ──
  const errorEl = h("div", { class: "an-error", role: "alert", hidden: true });
  const whyEl = h("span", { class: "an-why" });
  const closeBtn = h("button", { class: "btn", type: "button", onclick: () => modal.close() }, "Close");
  const runBtn = h("button", { class: "btn primary", type: "button", onclick: () => runAnalysis() }, "Run");

  const showErr = (message) => { errorEl.textContent = message; errorEl.hidden = false; };
  const hideErr = () => { errorEl.hidden = true; };

  // ── Type tabs ──
  const tabs = TYPES.map(([key, name, line]) =>
    h("button", {
      class: "an-type", type: "button", role: "tab", dataset: { key },
      onclick: () => { if (a.kind !== key) { a.kind = key; groupsRes = planRes = null; render(); } },
    }, h("b", {}, name), h("span", {}, line)));
  const tabsEl = h("div", { class: "an-types", role: "tablist" }, tabs);

  // ── Concept rows: the concepts of the texts the analysis uses, the tab's own state ──
  const conceptCtl = h("div", { class: "an-ctl an-concepts" });

  // The text entries the analysis uses: the Text dropdown's, or Regression's formula's (from the last row plan).
  function usedTexts() {
    const names = a.kind === "regression" ? (planRes?.texts ?? []).map((r) => r.column) : [a.text[a.kind]];
    return names.map((name) => textOf(t, name)).filter(Boolean);
  }

  function conceptLine(x, named) {
    const seg = segmented([["full", "Full text"], ["lexicon", "Lexicon"]], x.fullDoc ? "full" : "lexicon",
      (v) => setConcept(t, x, { fullDoc: v === "full" }));
    const lex = x.lexicon;
    const words = lex.length
      ? `${count(lex.length, "word")}: ${lex.slice(0, 4).join(", ")}${lex.length > 4 ? ", …" : ""}`
      : count(0, "word");
    return h("div", { class: "an-inline" },
      named ? h("b", {}, x.column) : null,
      seg,
      x.fullDoc ? null : h("span", { class: "muted" }, words),
      x.fullDoc ? null : h("button", { class: "btn small", type: "button", onclick: () => editLexicon(x) }, "Edit…"));
  }

  function showConcept() {
    const xs = usedTexts();
    conceptCtl.replaceChildren(...(xs.length
      ? xs.map((x) => conceptLine(x, xs.length > 1))
      : [h("span", { class: "muted" }, a.kind === "regression" ? "No text in the formula yet." : "Tokenize a text column first.")]));
  }

  async function editLexicon(x) {
    lexiconOpen = true;
    try {
      await openLexiconDialog(t, x);
    } finally {
      lexiconOpen = false;
    }
    if (closed) return;
    showConcept();
    recount();
  }

  const offConcept = on("concept", (x) => {
    if (x !== t) return;
    showConcept();
    if (!lexiconOpen) recount();
    else updateRun();
  });

  // ── Left column parts that change in place ──
  const formEl = h("div", { class: "an-form" });
  const rowsEl = h("div", { class: "an-rows" });
  let infoEl = null;           // the not-numbers line under the outcome (Regression, PLS)
  let medianEl = null;         // Groups: the median-split box with its hint
  let medianBox = null;
  let medianHint = null;
  let groupsTable = null;
  let groupsHint = null;
  let ownInput = null;          // the type's own number: PCA components (Fixed) or Gradients
  let gradNote = null;
  let rotateSeg = null;
  let rotateHint = null;
  const moreEl = h("div", { class: "an-more" });
  let foldCount = null;
  let settingRefreshers = [];

  const lab = (text) => h("div", { class: "an-lab" }, text);
  const split = () => h("div", { class: "an-split" });

  function numberInput(value, onInput, extra = {}) {
    const input = h("input", { type: "number", class: "an-num", step: "any", value, ...extra });
    input.addEventListener("input", () => onInput(input.value));
    return input;
  }

  function textCtl(kind) {
    const select = h("select", { class: "an-select an-text" },
      tokenized.length ? null : h("option", { value: "" }, "—"),
      tokenized.map((x) => h("option", { value: x.name }, x.name)));
    select.value = a.text[kind];
    select.addEventListener("change", () => {
      a.text[kind] = select.value;
      groupsRes = planRes = null;
      showConcept();
      recount();
    });
    return h("div", { class: "an-ctl" }, select);
  }

  function singleOutcome(kind) {
    const select = h("select", { class: "an-select" },
      h("option", { value: "" }, "—"),
      cols.map((c) => h("option", { value: c.name }, c.name)));
    select.value = a.outcome[kind];
    select.addEventListener("change", () => {
      a.outcome[kind] = select.value;
      if (kind === "groups") { a.medianSplit = null; groupsRes = null; }
      recount();
    });
    const ctl = h("div", { class: "an-ctl" }, select);
    if (kind === "groups") {
      medianBox = h("input", { type: "checkbox" });
      medianBox.addEventListener("change", () => { a.medianSplit = medianBox.checked; groupsRes = null; recount(); });
      medianHint = h("p", { class: "an-hint" });
      medianEl = h("div", { class: "an-median", hidden: true },
        h("label", {}, medianBox, " Split at the median"), medianHint);
      ctl.append(medianEl);
    } else {
      infoEl = h("div", { class: "an-warnline", hidden: true });
      ctl.append(h("div", {}, infoEl));
    }
    return ctl;
  }

  function multiOutcomes() {
    const checklist = h("div", { class: "an-checklist" }, cols.map((c) => {
      const box = h("input", { type: "checkbox", checked: a.ticked.includes(c.name) });
      box.addEventListener("change", () => {
        const set = new Set(a.ticked);
        if (box.checked) set.add(c.name); else set.delete(c.name);
        a.ticked = cols.filter((x) => set.has(x.name)).map((x) => x.name);
        followTicked();
        recount();
      });
      const note = h("small", {});
      outcomeInfo(c.name).then((info) => { note.textContent = notNumbersNote(info); }, (e) => showErr(e.message));
      return h("label", { class: "an-check" }, box, h("span", {}, c.name), note);
    }));
    return h("div", { class: "an-ctl" }, checklist,
      h("p", { class: "an-hint" }, "Tick two or more. Cells that are not numbers count as missing."));
  }

  function familyCtl() {
    const select = h("select", { class: "an-select" },
      FAMILIES.map(([key, name, gloss]) => h("option", { value: key }, `${name} (${gloss})`)));
    select.value = a.family;
    select.addEventListener("change", () => {
      a.family = select.value;
      a.settings.regression.link = LINKS[a.family][0];
      renderSettings();
      updateRun();
    });
    return h("div", { class: "an-ctl" }, select);
  }

  function covariatesCtl(kind) {
    const input = h("input", { type: "text", class: "an-formula-text", value: a.formula[kind], spellcheck: "false", autocomplete: "off" });
    input.addEventListener("input", () => {
      a.formula[kind] = input.value;
      clearTimeout(formulaTimer);
      formulaTimer = setTimeout(recount, 250);
    });
    const append = (term) => {
      const current = input.value.trim();
      input.value = current ? `${current} + ${term}` : term;
      a.formula[kind] = input.value;
      recount();
      input.focus();
    };
    const tools = h("div", { class: "an-tools" });
    const ctl = h("div", { class: "an-ctl" },
      h("div", { class: "an-formula" }, h("span", { class: "an-tilde" }, "~"), input), tools);
    if (kind === "regression") {
      ctl.append(h("p", { class: "an-hint" },
        "A text goes in as ssd(<column>). With group*ssd(<column>) its gradient differs by group."));
    }
    const colBtn = h("button", { class: "btn small", type: "button" }, "+ Column ▾");
    colBtn.addEventListener("click", async () => {
      if (menu?.anchor === colBtn) return closeMenu();
      let used;
      try {
        used = new Set(await t.python.call("formula_columns", [input.value]));
      } catch (error) {
        showErr(error.message);
        return;
      }
      // Regression: an "Insert text" item per tokenized text column that is not in the formula yet.
      const texts = kind !== "regression" ? [] : tokenized
        .filter((x) => !new RegExp(`\\bssd\\(\\s*${x.formula_name}\\s*\\)`).test(input.value))
        .map((x) => ({ ...x, text: true }));
      openMenu(colBtn, ctl, [...texts, ...cols.filter((c) => !used.has(c.formula_name))],
        (c) => append(c.text ? `ssd(${c.formula_name})` : c.formula_name));
    });
    tools.append(colBtn);
    if (kind === "regression") {
      const riBtn = h("button", { class: "btn small", type: "button" }, "+ Random intercept ▾");
      riBtn.addEventListener("click", () => {
        if (menu?.anchor === riBtn) return closeMenu();
        openMenu(riBtn, ctl, cols, (c) => append(`(1 | ${c.formula_name})`));
      });
      tools.append(riBtn);
    }
    return ctl;
  }

  function openMenu(anchor, container, items, pick) {
    closeMenu();
    anchor.classList.add("pressed");
    const el = h("div", { class: "an-menu", role: "menu" },
      items.map((c) => {
        const term = c.text ? `ssd(${c.formula_name})` : c.formula_name;
        return h("button", {
          class: "an-menu-item", type: "button", role: "menuitem",
          onclick: () => { closeMenu(); pick(c); },
        },
        h("span", {}, c.name, term !== c.name ? [" → ", h("code", {}, term)] : null),
        h("span", { class: "an-menu-type" }, c.text ? "text" : c.numeric ? "number" : "category"));
      }));
    if (!items.length) el.append(h("div", { class: "an-menu-empty" }, "Every column is in the formula."));
    el.style.left = `${anchor.offsetLeft}px`;
    el.style.top = `${anchor.offsetTop + anchor.offsetHeight + 2}px`;
    container.append(el);
    menu = { el, anchor };
  }

  function closeMenu() {
    if (!menu) return;
    menu.anchor.classList.remove("pressed");
    menu.el.remove();
    menu = null;
  }

  function pcaCtl() {
    const fixedInput = numberInput(a.fixedK, (v) => { a.fixedK = v; checkOwn(); updateRun(); }, { hidden: !a.pcaFixed });
    const seg = segmented([["auto", "Auto"], ["fixed", "Fixed"]], a.pcaFixed ? "fixed" : "auto", (v) => {
      a.pcaFixed = v === "fixed";
      fixedInput.hidden = !a.pcaFixed;
      checkOwn();
      renderSettings();
      updateRun();
    });
    ownInput = fixedInput;
    return h("div", { class: "an-ctl" }, h("div", { class: "an-inline" }, seg, fixedInput),
      h("p", { class: "an-hint" }, "Auto tries a range of numbers and picks one."));
  }

  function gradientsCtl(kind) {
    if (kind === "pls") {
      ownInput = numberInput(a.gradients.pls, (v) => { a.gradients.pls = v; checkOwn(); showRotate(); updateRun(); });
      return h("div", { class: "an-ctl" }, ownInput,
        h("p", { class: "an-hint" }, "1 gives the one gradient that predicts the outcome. 2 or more also gives that many separate gradients."));
    }
    ownInput = numberInput(a.gradients.multipls ?? String(a.ticked.length), (v) => {
      a.gradients.multipls = v;
      checkOwn();
      updateRun();
    });
    gradNote = h("span", { class: "muted" });
    showGradNote();
    return h("div", { class: "an-ctl an-inline" }, ownInput, gradNote);
  }

  function showGradNote() {
    gradNote.textContent = `1 to ${fmtInt(Math.max(a.ticked.length, 1))}; starts at the number of ticked outcomes`;
  }

  // Many-outcome PLS: Gradients follows the ticked count until the user changes it;
  // after that it is only lowered when it exceeds the ticked count.
  function followTicked() {
    const n = a.ticked.length;
    if (a.gradients.multipls !== null && parse(a.gradients.multipls) > n) a.gradients.multipls = String(Math.max(n, 1));
    ownInput.value = a.gradients.multipls ?? String(n);
    showGradNote();
    checkOwn();
  }

  function rotateCtl(kind) {
    const options = kind === "pls"
      ? [["words", "Words"], ["off", "Off"]]
      : [["words", "Words"], ["outcomes", "Outcomes"], ["off", "Off"]];
    rotateSeg = segmented(options, a.rotate[kind], (v) => { a.rotate[kind] = v; });
    rotateHint = h("p", { class: "an-hint" });
    if (kind === "pls") showRotate();
    else rotateHint.textContent = "Turns the gradients toward the words, or so that each one lines up with an outcome.";
    return h("div", { class: "an-ctl" }, rotateSeg, rotateHint);
  }

  // PLS: Rotate is greyed out at 1 gradient.
  function showRotate() {
    if (a.kind !== "pls" || !rotateSeg) return;
    const one = !(parse(a.gradients.pls) >= 2);
    rotateSeg.setDisabled(one);
    rotateHint.textContent = `${one ? "Needs 2 or more gradients. " : ""}Turns the gradients toward the words, so each one is easier to read.`;
  }

  function groupsCtl() {
    groupsTable = h("table", { class: "an-groups" });
    groupsHint = h("p", { class: "an-hint", hidden: true }, "Rows in the analysis per group. Each pair of groups is compared.");
    return h("div", { class: "an-ctl" }, h("div", { class: "an-groups-wrap" }, groupsTable), groupsHint);
  }

  // The dialog's own numbers (PCA components, Gradients): red when out of range.
  function ownValid() {
    if (a.kind === "regression") return !a.pcaFixed || isInt(1)(parse(a.fixedK));
    if (a.kind === "pls") return isInt(1)(parse(a.gradients.pls));
    if (a.kind === "multipls") {
      const g = parse(a.gradients.multipls);
      return a.gradients.multipls === null || (isInt(1)(g) && g <= Math.max(a.ticked.length, 1));
    }
    return true;
  }

  function checkOwn() {
    ownInput?.classList.toggle("invalid", !ownValid());
  }

  // ── More settings ──
  function renderSettings() {
    const rows = settingDefs(a.kind, a, d).filter((r) => r.visible);
    foldCount = h("span", { class: "an-fold-n" });
    const header = h("button", {
      class: "an-fold", type: "button", "aria-expanded": String(a.moreOpen),
      onclick: () => { a.moreOpen = !a.moreOpen; renderSettings(); },
    }, `${a.moreOpen ? "▾" : "▸"} More settings`, foldCount);
    settingRefreshers = [];
    moreEl.replaceChildren(header);
    if (a.moreOpen) moreEl.append(h("div", { class: "an-settings" }, rows.flatMap(settingRow)));
    refreshSettings();
  }

  function refreshSettings() {
    for (const refresh of settingRefreshers) refresh();
    const changed = settingDefs(a.kind, a, d).filter((r) => r.visible && rowChanged(r)).length;
    foldCount.textContent = changed ? ` (${changed} changed)` : "";
  }

  function settingRow(row) {
    const labEl = h("div", { class: "an-set-lab" }, row.label);
    const resetBtn = h("button", {
      class: "link-btn an-reset", type: "button",
      onclick: () => { resetRow(row); renderSettings(); updateRun(); },
    }, "Reset");
    const onInput = () => { refreshSettings(); updateRun(); };
    let input = null;
    const parts = [];
    if (row.type === "num") {
      input = numberInput(row.store[row.key], (v) => { row.store[row.key] = v; onInput(); });
      parts.push(input);
    } else if (row.type === "k") {
      input = numberInput(row.store.k, (v) => { row.store.k = v; onInput(); }, { hidden: row.store.kAuto });
      parts.push(segmented([["auto", "Auto"], ["number", "Number"]], row.store.kAuto ? "auto" : "number", (v) => {
        row.store.kAuto = v === "auto";
        renderSettings();
        updateRun();
      }), input);
    } else if (row.seg) {
      const keyOf = (v) => String(v);
      parts.push(segmented(row.options.map(([v, l]) => [keyOf(v), l]), keyOf(row.store[row.key]), (k) => {
        row.store[row.key] = row.options.find(([v]) => keyOf(v) === k)[0];
        renderSettings();
        updateRun();
      }));
    } else {
      const select = h("select", { class: "an-select" }, row.options.map(([v, l]) => h("option", { value: v }, l)));
      select.value = row.store[row.key];
      select.addEventListener("change", () => { row.store[row.key] = select.value; onInput(); });
      parts.push(select);
    }
    parts.push(h("span", { class: "an-set-def" }, `default ${defLabel(row)}`), resetBtn);
    settingRefreshers.push(() => {
      const changed = rowChanged(row);
      labEl.classList.toggle("chg", changed);
      input?.classList.toggle("chg", changed);
      input?.classList.toggle("invalid", !rowValid(row));
      resetBtn.hidden = !changed;
    });
    return [labEl, h("div", { class: "an-set-ctl" }, parts)];
  }

  // ── Building the left column for the current type ──
  function render() {
    closeMenu();
    hideErr();
    for (const tab of tabs) {
      const on_ = tab.dataset.key === a.kind;
      tab.classList.toggle("on", on_);
      tab.setAttribute("aria-selected", String(on_));
    }
    infoEl = medianEl = medianBox = medianHint = groupsTable = groupsHint = null;
    ownInput = gradNote = rotateSeg = rotateHint = null;
    const kind = a.kind;
    const items = kind === "regression" ? [] : [lab("Text"), textCtl(kind)];
    items.push(lab("Concept"), conceptCtl, split());
    if (kind === "multipls") items.push(lab("Outcomes"), multiOutcomes());
    else items.push(lab(kind === "groups" ? "Groups from" : "Outcome"), singleOutcome(kind));
    if (kind === "regression") items.push(lab("Family"), familyCtl());
    if (usesFormula(kind)) items.push(lab(kind === "regression" ? "Formula" : "Covariates"), covariatesCtl(kind));
    if (kind === "groups") items.push(lab("Groups"), groupsCtl());
    else items.push(split());
    if (kind === "regression") items.push(lab("PCA components"), pcaCtl());
    if (kind === "pls" || kind === "multipls") {
      items.push(lab("Gradients"), gradientsCtl(kind), lab("Rotate"), rotateCtl(kind));
    }
    items.push(moreEl);
    formEl.replaceChildren(...items);
    showConcept();
    checkOwn();
    renderSettings();
    recount();
  }

  // ── Right column and the per-change counts ──
  function currentOutcomes() {
    if (a.kind === "multipls") return [...a.ticked];
    return a.outcome[a.kind] ? [a.outcome[a.kind]] : [];
  }

  async function recount() {
    clearTimeout(formulaTimer);
    const my = ++seq;
    const stale = () => my !== seq || closed;
    hideErr();
    updateRun();
    const kind = a.kind;
    const outcomes = currentOutcomes();
    const formula = usesFormula(kind) ? a.formula[kind] : "";
    const text = kind === "regression" ? null : a.text[kind];
    const x = text ? textOf(t, text) : null;
    try {
      let splitOn = false;
      if (kind === "groups" && outcomes.length && x) {
        const col = colByName.get(outcomes[0]);
        if (col.numeric && a.medianSplit === null) {
          const all = await t.python.call("groups", [col.name, false, text, concept(x)]);
          if (stale()) return;
          a.medianSplit = all.n_values > 5;
        }
        splitOn = col.numeric && a.medianSplit;
        const res = await t.python.call("groups", [col.name, splitOn, text, concept(x)]);
        if (stale()) return;
        groupsRes = res;
        showGroups(col, res, splitOn);
      } else if (kind === "groups") {
        showGroups(null, null, false);
      }
      if (usesFormula(kind) && infoEl) {
        const col = colByName.get(outcomes[0]);
        const info = col && !col.numeric ? await outcomeInfo(col.name) : null;
        if (stale()) return;
        infoEl.hidden = !(info && info.not_numbers > 0);
        if (info) infoEl.textContent = notNumbersLine(info);
      }
      if (kind === "groups" && !outcomes.length) {
        showRows(null);
      } else {
        const plan = await t.python.call("row_plan", [kind, outcomes, formula, text, concepts(t), splitOn]);
        if (stale()) return;
        planRes = plan.problem === null ? plan : { ...plan, texts: [] };
        showConcept();
        showRows(plan, splitOn);
      }
    } catch (error) {
      // A recount queued behind a cancelled run is dropped with the old worker.
      if (!stale() && !(error instanceof Cancelled)) showErr(error.message);
    }
    if (!stale()) updateRun();
  }

  function showGroups(col, res, splitOn) {
    if (!groupsTable) return;
    medianEl.hidden = !col?.numeric;
    if (col?.numeric) {
      medianBox.checked = splitOn;
      medianHint.textContent = `Otherwise ${count(res.n_values, "group")}, one per value.`;
    }
    groupsHint.hidden = !res;
    groupsTable.replaceChildren(...(res?.groups ?? []).map((g) =>
      h("tr", { class: g.kept ? "" : "out" },
        h("td", {}, g.label, g.kept ? null : h("span", { class: "muted" }, ` fewer than ${fmtInt(res.min_size)} rows: left out`)),
        h("td", { class: "n" }, count(g.n, "row")))));
  }

  function showRows(plan, splitOn) {
    const head = h("h4", {}, "Rows in the analysis");
    if (!plan) {
      rowsEl.replaceChildren(head, h("p", { class: "an-empty" }, "Pick a column to count the rows."));
      return;
    }
    if (plan.problem !== null) {
      rowsEl.replaceChildren(head, h("p", { class: "an-empty" }, plan.problem));
      return;
    }
    const kind = a.kind;
    // [count, label] per line
    const lines = [];
    for (const r of plan.texts) {
      const where = plan.texts.length > 1 ? ` in ${r.column}` : "";
      lines.push([r.no_text, `No text${where} (empty or 0 tokens)`]);
      if (!textOf(t, r.column)?.fullDoc) lines.push([r.no_lexicon, `No lexicon word${where}`]);
    }
    lines.push([plan.missing_outcome,
      kind === "groups" ? "Missing group" : kind === "multipls" ? "Missing outcome (in any ticked column)" : "Missing outcome"]);
    if (usesFormula(kind)) lines.push([plan.missing_covariate, "Missing covariate"]);
    if (kind === "groups" && !splitOn) lines.push([plan.group_too_small, "Group too small"]);
    const share = plan.total ? (100 * plan.kept) / plan.total : 0;
    rowsEl.replaceChildren(head,
      h("table", { class: "an-funnel" },
        h("tr", { class: "start" }, h("td", { class: "n" }, fmtInt(plan.total)), h("td", {}, "rows in the file")),
        lines.map(([n, label]) =>
          h("tr", { class: "out" }, h("td", { class: "n" }, `− ${fmtInt(n)}`), h("td", {}, label))),
        h("tr", { class: "kept" }, h("td", { class: "n" }, fmtInt(plan.kept)),
          h("td", {}, `of ${count(plan.total, "row")} in the analysis`))),
      h("div", { class: "an-bar" }, h("span", { style: { width: `${share}%` } })),
      h("p", { class: "an-hint" }, "A row with more than one problem is counted once, at the first. The results show the exact number the fit used."));
  }

  // ── Run ──
  // null when Run can go; otherwise the reason ("" while the groups are still being counted).
  function blockReason() {
    const kind = a.kind;
    if (kind !== "regression" && !a.text[kind]) return "Tokenize a text column first";
    if (kind === "multipls") {
      if (a.ticked.length < 2) return "Tick two or more outcomes";
    } else if (!a.outcome[kind]) return "Pick an outcome";
    if (!planRes) return "";
    if (planRes.problem !== null) return planRes.problem;
    const xs = usedTexts();
    const empty = xs.find((x) => !x.fullDoc && !x.lexicon.length);
    if (empty) return `Add at least one lexicon word${xs.length > 1 ? ` for ${empty.column}` : ""}`;
    if (kind === "groups") {
      if (!groupsRes) return "";
      if (groupsRes.groups.filter((g) => g.kept).length < 2) {
        return `Needs at least two groups of ${fmtInt(groupsRes.min_size)} rows or more`;
      }
    }
    const settingsOk = settingDefs(kind, a, d).every((r) => !r.visible || rowValid(r));
    if (!settingsOk || !ownValid()) return "A setting is out of range";
    return null;
  }

  function updateRun() {
    const reason = blockReason();
    setEnabled(runBtn, reason === null, reason ?? "");
    whyEl.textContent = reason ?? "";
  }

  function runAnalysis() {
    if (blockReason() !== null) return;
    const kind = a.kind;
    const outcomes = currentOutcomes();
    const formula = usesFormula(kind) ? a.formula[kind].trim() : "";
    const text = kind === "regression" ? null : a.text[kind];
    const xs = usedTexts();
    const options = runOptions(a, d);
    modal.close();
    runInTab(t, { kind, outcomes, formula, text, xs, options });
  }

  // ── The dialog ──
  const modal = openModal({
    title: "Run analysis",
    className: "analysis-dlg",
    body: [tabsEl, h("div", { class: "an-body" }, formEl, rowsEl)],
    footer: [errorEl, whyEl, closeBtn, runBtn],
    onClose: () => {
      closed = true;
      seq++;
      clearTimeout(formulaTimer);
      offConcept();
      current = null;
      dialogOpen = false;
    },
  });
  current = modal;

  modal.root.addEventListener("mousedown", (e) => {
    if (menu && !menu.el.contains(e.target) && !menu.anchor.contains(e.target)) closeMenu();
  });
  // Esc closes an open menu first, not the whole dialog.
  modal.root.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && menu) {
      e.preventDefault();
      e.stopPropagation();
      closeMenu();
    }
  });

  render();
  if (error) showErr(error);
}

// A failure reopens the dialog with the error if the user is on the tab,
// otherwise it goes to the tab's red bar; the choices stay in t.analysis.
// xs: the text entries the run uses.
async function runInTab(t, { kind, outcomes, formula, text, xs, options }) {
  const how = howLine(xs, kind, outcomes, formula);
  let cancelled = false;
  let wait = null;
  const running = {
    heading: `Running ${TYPE_NAME[kind]}`,
    steps: runSteps(xs, kind, options, formula, outcomes.length),
    cancel: {
      label: "Cancel run",
      note: "Cancel restarts Python; tokenizing runs again.",
      onCancel: async () => {
        if (cancelled) return;
        cancelled = true;
        t.python.restart();
        wait.set({
          heading: "Restarting Python",
          sentence: "The run was cancelled. Python starts again and repeats the setup, so your data, word pack and lexicon are kept.",
          steps: RESTART_STEPS,
          cancel: null,
        });
        try {
          await replaySetup(wait, t);
        } catch (error) {
          if (!(error instanceof Cancelled)) showError(t, error.message);
        } finally {
          wait.close();
        }
      },
    },
  };
  try {
    wait = t.wait.show(running);
    // A macrotask lets an already-resolved toolsReady() win the race.
    const toolsIn = await Promise.race([
      t.python.toolsReady().then(() => true),
      new Promise((resolve) => setTimeout(resolve, 0, false)),
    ]);
    if (!toolsIn) {
      wait.set({
        heading: "Loading the analysis tools",
        sentence: "Downloading the statistics packages the analysis needs. This happens once per visit.",
        steps: null,
        cancel: null,
      });
      await t.python.toolsReady();
      wait.set({ ...running, sentence: running.steps[0].sentence });
    }
    let at = 0;
    const pack = t.pack?.fullName ?? null;
    const result = await t.python.call("run", [kind, outcomes, formula, text, concepts(t), options], {
      onProgress: (step) => {
        const i = RUN_STEPS[step];
        if (i !== undefined && i > at) { at = i; wait.step(i); }
      },
    });
    wait.close();
    if (isOpen(t)) addResultTab(t, { html: result.html, analysis: TYPE_NAME[kind], how, gradients: result.gradients, pack });
  } catch (error) {
    if (cancelled) return;
    wait?.close();
    if (!reportable(t, error)) return;
    // The dialog may be open already, for another tab: then the error goes to the red bar.
    if (isActive(t) && !dialogOpen) openAnalysis(t, { error: error.message });
    else showError(t, error.message);
  }
}
