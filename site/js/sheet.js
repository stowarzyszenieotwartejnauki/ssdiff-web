// The read-only sheet of a data tab (Tabulator, virtual rows). Each data tab
// has its own (createSheet); a hidden one stays built and laid out.
//
// Row objects are built once per table; marks (empty texts, rows with no
// tokens) live in Sets that the row formatter reads, so a new text column or
// Tokenize only swaps the column definitions, which re-runs the formatter.

import { TabulatorFull as Tabulator } from "https://cdn.jsdelivr.net/npm/tabulator-tables@6.6.1/dist/js/tabulator_esm.min.mjs";
import { h } from "./ui.js";
import { showError } from "./tabs.js";

const TOKENS_FIELD = "_tok";
// Column j's cells live under "c<j>": header names can hold dots, which Tabulator reads as nested fields.
const field = (j) => `c${j}`;
const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

// Draws data tab `t` (its table, textColumn, emptyRows, tokens, problemOnly) into `el`.
export function createSheet(el, t, { onUseAsText }) {
  // What the columns and the row formatter currently show; changed only together with the columns.
  let textField = null;
  let tokens = null;          // runner.tokenize() result shown in the tokens column, or null
  let empty = new Set();
  let noTokens = new Set();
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
      textField = null;
      tokens = null;
      table.setColumns([]);
      await table.clearData();
      return;
    }
    const data = t.table.rows.map((cells, n) => {
      const row = { _n: n };
      for (let j = 0; j < cells.length; j++) row[field(j)] = cells[j];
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
    const index = t.textColumn === null ? -1 : t.table.columns.indexOf(t.textColumn);
    textField = index < 0 ? null : field(index);
    tokens = textField ? t.tokens : null;
    empty = new Set(textField ? t.emptyRows : []);
    noTokens = new Set(tokens ? tokens.no_tokens : []);
    problems = new Set([...empty, ...noTokens]);
  }

  function applyFilter() {
    if (t.problemOnly) table.setFilter((data) => problems.has(data._n));
    else table.clearFilter();
  }

  function formatRow(row) {
    const n = row.getData()._n;
    row.getElement().classList.toggle("problem", problems.has(n));
    if (textField) markCell(row, textField, empty.has(n));
    if (tokens) markCell(row, TOKENS_FIELD, noTokens.has(n));
  }

  function markCell(row, columnField, bad) {
    const cell = row.getCell(columnField);  // false when the column is not shown
    if (cell) cell.getElement().classList.toggle("empty-cell", bad);
  }

  function columnDefs() {
    const { columns, numeric, rows } = t.table;
    const defs = [{
      title: "",
      field: "_n",
      frozen: true,
      resizable: false,
      // Wide enough for the last row's number at the largest font size.
      width: 20 + 10 * String(rows.length).length,
      hozAlign: "right",
      cssClass: "rownum",
      formatter: (cell) => cell.getValue() + 1,
    }];
    columns.forEach((name, j) => {
      const isText = field(j) === textField;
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
        def.tooltip = (e, cell) => (empty.has(cell.getRow().getData()._n) ? "Empty text" : "");
      } else {
        def.headerMenu = [{ label: "Use as text column", action: () => onUseAsText(name) }];
      }
      defs.push(def);
      if (isText && tokens) defs.push(tokensDef());
    });
    return defs;
  }

  function tokensDef() {
    const counts = tokens.tokens;
    const n = (row) => counts[row.getData()._n];
    return {
      title: "tokens",
      field: TOKENS_FIELD,
      cssClass: "tok-col",
      hozAlign: "right",
      formatter: (cell) => n(cell.getRow()),
      sorter: (a, b, aRow, bRow) => n(aRow) - n(bRow),
      tooltip: (e, cell) => (noTokens.has(cell.getRow().getData()._n) ? "No tokens" : ""),
    };
  }

  return {
    // A new t.table (or none).
    showTable: () => schedule("table"),
    // A new text column, empty rows or tokens.
    refreshMarks: () => schedule("marks"),
    // t.problemOnly changed.
    refreshFilter: () => enqueue(async () => { if (t.table) applyFilter(); }),
    destroy() {
      destroyed = true;
      built.then(() => table.destroy());
    },
  };
}
