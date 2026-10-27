// The read-only sheet of a data tab (Tabulator, virtual rows). Each data tab
// has its own (createSheet); a hidden one stays built and laid out.
//
// Row objects are built once per table; marks (empty texts, rows with no
// tokens, per text column) live in Sets that the row formatter reads, so a
// text column added or removed, or Tokenize, only swaps the column
// definitions, which re-runs the formatter.

import { TabulatorFull as Tabulator } from "https://cdn.jsdelivr.net/npm/tabulator-tables@6.6.1/dist/js/tabulator_esm.min.mjs";
import { h } from "./ui.js";
import { showError } from "./tabs.js";

// Column j's cells live under "c<j>": header names can hold dots, which Tabulator reads as nested fields.
const field = (j) => `c${j}`;
// The tokens column shown after a tokenized text column.
const tokensField = (textField) => `_tok_${textField}`;
const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

// Draws data tab `t` (its table, texts, problemOnly) into `el`.
export function createSheet(el, t, { onAddText }) {
  // What the columns and the row formatter currently show; changed only together with the columns.
  // marks: text column's field -> {empty, tokens (runner.tokenize() result or null), noTokens}.
  let marks = new Map();
  let problems = new Set();

  const holder = h("div", { class: "sheet-table" });
  el.append(holder);
  const table = new Tabulator(holder, {
    height: "100%",
    layout: "fitData",
    renderVertical: "virtual",
    index: "_n",
    placeholder: "Open a data file, or drop one on the page.",
    columnDefaults: { maxInitialWidth: 320, resizable: true },
    rowFormatter: formatRow,
    data: [],
    columns: [],
  });
  const built = new Promise((resolve) => table.on("tableBuilt", resolve));
  let destroyed = false;

  // Updates run one after another; a burst of them collapses into one.
  let chain = Promise.resolve();
  let pending = null;

  function enqueue(fn) {
    chain = chain.then(async () => {
      await built;
      if (!destroyed) await fn();
    }).catch((e) => showError(t, `The sheet could not be drawn: ${e?.message ?? e}`));
  }

  function schedule(kind) {
    if (pending) {
      if (kind === "table") pending = "table";
      return;
    }
    pending = kind;
    enqueue(async () => {
      const job = pending;
      pending = null;
      if (job === "table") await loadTable();
      else applyMarks();
    });
  }

  async function loadTable() {
    if (!t.table) {
      marks = new Map();
      problems = new Set();
      table.setColumns([]);
      await table.clearData();
      return;
    }
    const { cells, n_rows: nRows } = t.table;
    const data = Array.from({ length: nRows }, (_, n) => {
      const row = { _n: n };
      for (let j = 0; j < cells.length; j++) row[field(j)] = cells[j][n];
      return row;
    });
    readMarks();
    table.setColumns(columnDefs());
    await table.setData(data);
    applyFilter();
  }

  function applyMarks() {
    if (!t.table) return;
    readMarks();
    table.setColumns(columnDefs());
    applyFilter();
  }

  function readMarks() {
    marks = new Map();
    for (const x of t.texts) {
      const j = t.table.columns.indexOf(x.column);
      if (j < 0) continue;
      marks.set(field(j), { empty: new Set(x.emptyRows), tokens: x.tokens, noTokens: new Set(x.tokens?.no_tokens ?? []) });
    }
    problems = new Set([...marks.values()].flatMap((m) => [...m.empty, ...m.noTokens]));
  }

  function applyFilter() {
    if (t.problemOnly) table.setFilter((data) => problems.has(data._n));
    else table.clearFilter();
  }

  function formatRow(row) {
    const n = row.getData()._n;
    row.getElement().classList.toggle("problem", problems.has(n));
    for (const [textField, m] of marks) {
      markCell(row, textField, m.empty.has(n));
      if (m.tokens) markCell(row, tokensField(textField), m.noTokens.has(n));
    }
  }

  function markCell(row, columnField, bad) {
    const cell = row.getCell(columnField);  // false when the column is not shown
    if (cell) cell.getElement().classList.toggle("empty-cell", bad);
  }

  function columnDefs() {
    const { columns, numeric, n_rows: nRows } = t.table;
    const defs = [{
      title: "",
      field: "_n",
      frozen: true,
      resizable: false,
      // Wide enough for the last row's number at the largest font size.
      width: 20 + 10 * String(nRows).length,
      hozAlign: "right",
      cssClass: "rownum",
      formatter: (cell) => cell.getValue() + 1,
    }];
    columns.forEach((name, j) => {
      const m = marks.get(field(j));
      const isText = !!m;
      const def = {
        title: name,
        field: field(j),
        // Header names come from the file: built as nodes, never as HTML.
        titleFormatter: () => (isText
          ? h("span", {}, name, h("span", { class: "text-tag" }, "TEXT"))
          : document.createTextNode(name)),
        hozAlign: numeric[j] ? "right" : "left",
        sorter: numeric[j] ? "number" : (a, b) => collator.compare(a ?? "", b ?? ""),
      };
      if (isText) {
        def.cssClass = "text-col";
        def.tooltip = (e, cell) => (m.empty.has(cell.getRow().getData()._n) ? "Empty text" : "");
      } else {
        def.headerMenu = [{ label: "Add as text column", action: () => onAddText(name) }];
      }
      defs.push(def);
      if (isText && m.tokens) defs.push(tokensDef(field(j), m));
    });
    return defs;
  }

  function tokensDef(textField, m) {
    const counts = m.tokens.tokens;
    const n = (row) => counts[row.getData()._n];
    return {
      title: "tokens",
      field: tokensField(textField),
      cssClass: "tok-col",
      hozAlign: "right",
      formatter: (cell) => n(cell.getRow()),
      sorter: (a, b, aRow, bRow) => n(aRow) - n(bRow),
      tooltip: (e, cell) => (m.noTokens.has(cell.getRow().getData()._n) ? "No tokens" : ""),
    };
  }

  return {
    // A new t.table (or none).
    showTable: () => schedule("table"),
    // A text column added or removed, or its tokens.
    refreshMarks: () => schedule("marks"),
    // t.problemOnly changed.
    refreshFilter: () => enqueue(async () => { if (t.table) applyFilter(); }),
    destroy() {
      destroyed = true;
      built.then(() => table.destroy());
    },
  };
}
