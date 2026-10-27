// The lexicon dialog: chosen words and suggestions on the left, coverage on the right.

import { Cancelled } from "./python.js";
import { setConcept, textOf } from "./state.js";
import { h, fmtInt, count, fmtNum, fmtMedian, segmented, openModal } from "./ui.js";

const DRAG_TYPE = "application/x-ssd-word";

function fmtPct(x) {
  return x === null || x === undefined ? "—" : `${(x * 100).toFixed(1)}%`;
}

let current = null;   // the open dialog's modal

// Closes the dialog if it is open (its tab's worker crashed).
export function closeLexicon() {
  current?.close();
}

// The lexicon of text entry x of data tab t, in t's worker. Every call here takes x's column first.
export function openLexicon(t, x) {
  const call = (name, args) => t.python.call(name, [x.column, ...args]);
  return new Promise((resolve) => {
    let mode = "near";       // "near" | "ranked"
    let column = null;       // the outcome column picked on the right, only used in this dialog
    let infoPromise = Promise.resolve([]);  // word_info for the current word list
    let suggestRows = [];    // last suggestions shown, re-filtered at once when a word moves up
    let rankedCache = null;  // {column, promise}: suggest_by does not depend on the word list
    let docsAny = null;

    // ---- Error line ----
    const errorLine = h("div", { class: "lex-error", role: "alert", hidden: true });
    const fail = (err) => {
      if (err instanceof Cancelled) return;
      errorLine.textContent = err.message;
      errorLine.hidden = false;
    };

    // Each part keeps only the answer to its newest request; a slower answer
    // to an older word list is dropped instead of drawn over a newer one.
    function latest(busyEl) {
      let n = 0;
      return (promise, render) => {
        const mine = ++n;
        busyEl.classList.add("lex-busy");
        return promise.then(
          (value) => { if (mine === n) { busyEl.classList.remove("lex-busy"); render(value); } },
          (err) => { if (mine === n) { busyEl.classList.remove("lex-busy"); fail(err); } });
      };
    }

    // ---- Left, top: chosen words ----
    const headWords = h("small");
    const chips = h("div", { class: "lex-chips" });
    const input = h("input", {
      type: "text", class: "lex-input", placeholder: "Type a word, Enter to add…",
      "aria-label": "Add a word",
      onkeydown: (e) => {
        if (e.key !== "Enter" || e.isComposing) return;
        e.preventDefault();
        const word = input.value;
        if (word.trim() === "") return;
        input.value = "";
        addWord(word);
      },
    });
    const chosenPane = h("div", { class: "lex-pane lex-chosen" },
      h("h4", {}, "Chosen words ", headWords),
      chips,
      h("div", { class: "lex-add" }, input),
      h("p", { class: "muted lex-note" },
        "The number is how many texts contain the word. A lexicon matches exact tokens: list each form (stress, stressed, stressful)."));

    chosenPane.addEventListener("dragover", (e) => {
      if (!e.dataTransfer.types.includes(DRAG_TYPE)) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = "copy";
      chosenPane.classList.add("drop");
    });
    chosenPane.addEventListener("dragleave", (e) => {
      if (!chosenPane.contains(e.relatedTarget)) chosenPane.classList.remove("drop");
    });
    chosenPane.addEventListener("drop", (e) => {
      chosenPane.classList.remove("drop");
      const word = e.dataTransfer.getData(DRAG_TYPE);
      if (!word) return;
      e.preventDefault();
      addWord(word);
    });

    function updateHead() {
      const n = x.lexicon.length;
      headWords.textContent = n === 0 ? "" :
        `${count(n, "word")} · in ${docsAny === null ? "…" : count(docsAny, "text")}`;
    }

    // info: [{word, in_pack, texts}] for the current words, or null while it is fetched.
    function renderChips(info) {
      const byWord = new Map((info ?? []).map((r) => [r.word, r]));
      chips.replaceChildren(...x.lexicon.map((word) => {
        const r = byWord.get(word);
        const miss = r && !r.in_pack;
        return h("span", { class: miss ? "lex-chip miss" : "lex-chip", title: miss ? "Not in the wordpack: it can never match" : null },
          h("span", { class: "lex-word" }, word),
          h("small", {}, !r ? "…" : miss ? "not in pack" : fmtInt(r.texts)),
          h("button", {
            type: "button", class: "lex-x", title: `Remove ${word}`, "aria-label": `Remove ${word}`,
            onclick: () => removeWord(word),
          }, "✕"));
      }));
      updateHead();
    }

    // ---- Left, bottom: suggestions ----
    const sugList = h("div", { class: "lex-sug-list" });
    const switcher = segmented([["near", "Near chosen words"], ["ranked", "Ranked by outcome"]], mode, (m) => {
      mode = m;
      errorLine.hidden = true;
      suggestRows = [];
      refreshSuggestions();
    });
    const sugPane = h("div", { class: "lex-pane lex-sug" },
      h("h4", {}, "Suggested ", switcher),
      sugList,
      h("p", { class: "muted lex-note" },
        "Click the box, or drag the row into Chosen words: the word moves up at once. The list refills from the new chosen words. ",
        h("b", {}, "Ranked by outcome"), " uses the column picked on the right."));
    const sugSeq = latest(sugList);

    function suggestionRow(r) {
      const meta = mode === "near"
        ? h("span", { class: "lex-meta" }, "near ", h("i", {}, r.seed), ` · cos ${fmtNum(r.cos, 2)}`)
        : h("span", { class: "lex-meta" }, `rank ${fmtNum(r.rank, 3)}`);
      const row = h("div", { class: "lex-sug-row" },
        h("button", {
          type: "button", class: "lex-box", title: `Add ${r.word}`, "aria-label": `Add ${r.word}`,
          onclick: () => addWord(r.word),
        }),
        h("span", { class: "lex-word" }, r.word),
        meta,
        h("span", { class: "lex-n" }, count(r.texts, "text")));
      const grip = h("span", {
        class: "lex-grip", draggable: "true", title: "Drag into Chosen words", "aria-hidden": "true",
        ondragstart: (e) => {
          e.dataTransfer.setData(DRAG_TYPE, r.word);
          e.dataTransfer.setData("text/plain", r.word);
          e.dataTransfer.effectAllowed = "copy";
          e.dataTransfer.setDragImage(row, 12, 12);
          row.classList.add("drag");
        },
        ondragend: () => row.classList.remove("drag"),
      }, "⋮⋮");
      row.append(grip);
      return row;
    }

    function renderSuggestions(rows) {
      suggestRows = rows;
      const chosen = new Set(x.lexicon);
      const shown = rows.filter((r) => !chosen.has(r.word));
      sugList.replaceChildren(...(shown.length
        ? shown.map(suggestionRow)
        : [h("p", { class: "muted" }, "No suggestions.")]));
    }

    function sugText(text) {
      suggestRows = [];
      sugList.replaceChildren(h("p", { class: "muted" }, text));
    }

    // Also supersedes a request still running, so its answer is not drawn later.
    function sugMessage(text) {
      sugSeq(Promise.resolve(), () => sugText(text));
    }

    function refreshSuggestions() {
      if (mode === "near") {
        if (x.lexicon.length === 0) return sugMessage("Add a word to see words near it.");
        sugSeq(infoPromise.then((info) => {
          const seeds = info.filter((r) => r.in_pack).map((r) => r.word);
          return seeds.length ? call("suggest_near", [seeds]) : null;
        }), (rows) => {
          if (rows === null) sugText("None of the chosen words is in the pack, so there are no words near them.");
          else renderSuggestions(rows);
        });
      } else {
        if (column === null) return sugMessage("Pick a column on the right to rank words by it.");
        if (rankedCache?.column !== column) {
          const promise = call("suggest_by", [column]);
          rankedCache = { column, promise };
          promise.catch(() => { if (rankedCache?.promise === promise) rankedCache = null; });
        }
        sugSeq(rankedCache.promise, renderSuggestions);
      }
    }

    // ---- Right, top: coverage without an outcome ----
    const covTop = h("div", { class: "lex-cov-top" });
    const topPane = h("div", { class: "lex-pane" },
      h("h4", {}, "Coverage ", h("small", {}, "no outcome needed")),
      covTop);

    // ---- Right, bottom: against an outcome ----
    const picker = h("select", {
      "aria-label": "Outcome column",
      onchange: () => {
        column = picker.value === "" ? null : picker.value;
        errorLine.hidden = true;
        refreshCoverage();
        if (mode === "ranked") refreshSuggestions();
      },
    }, h("option", { value: "" }, "Pick a column…"),
    ...t.table.columns
      .filter((c) => !textOf(t, c))
      .map((c) => h("option", { value: c }, c)));
    const binNote = h("small");
    const covBottom = h("div", { class: "lex-cov-bottom" });
    const bottomPane = h("div", { class: "lex-pane lex-outcome" },
      h("h4", {}, "Against an outcome ", h("span", { class: "lex-picker" }, picker, binNote)),
      covBottom);
    const right = h("div", { class: "lex-col lex-right" }, topPane, bottomPane);
    const covSeq = latest(right);

    const kpi = (value, label) => h("div", { class: "lex-kpi" },
      h("div", { class: "lex-v" }, value), h("div", { class: "lex-k" }, label));

    function renderCoverage(c) {
      docsAny = c.docs_any;
      updateHead();
      const total = c.docs_any + c.n_none;
      covTop.replaceChildren(
        h("div", { class: "lex-kpis" },
          kpi(fmtPct(c.cov_all), `texts with a lexicon word (${fmtInt(c.docs_any)} of ${fmtInt(total)})`),
          kpi(fmtNum(c.hits_mean, 2), `lexicon hits per text, mean (median ${fmtMedian(c.hits_median)})`),
          kpi(fmtNum(c.types_mean, 2), "different lexicon words per text, mean")),
        h("p", { class: "muted lex-note" }, `Texts with no lexicon word: ${fmtInt(c.n_none)}.`));

      if (column === null) {
        binNote.textContent = "";
        covBottom.replaceChildren(h("p", { class: "muted" }, "Pick a column to see coverage against it."));
        return;
      }
      const categorical = c.var_type === "categorical";
      binNote.textContent = categorical ? "categorical: one bin per group" : "numeric: 4 quantile bins";
      const maxBal = Math.max(0, ...c.tokens.map((t) => t.cov_bal ?? 0));
      covBottom.replaceChildren(
        h("div", { class: "lex-kpis" },
          kpi(fmtPct(c.q1), categorical ? "coverage, lowest of the groups" : `coverage, lowest quarter of ${column}`),
          kpi(fmtPct(c.q4), categorical ? "coverage, highest of the groups" : "coverage, highest quarter"),
          kpi(fmtNum(c.corr_any, 2), categorical
            ? `Cramér's V of “has a lexicon word” with ${column}`
            : `corr. of “has a lexicon word” with ${column}`)),
        h("table", { class: "lex-table" },
          h("thead", {}, h("tr", {},
            ...["word", "texts", "balanced cov.", "corr", "penalty", "rank"].map((t) => h("th", {}, t)))),
          h("tbody", {}, ...c.tokens.map((t) => h("tr", {},
            h("td", {}, t.token),
            h("td", {}, fmtInt(t.texts)),
            h("td", {},
              h("span", { class: "lex-bar", style: { width: `${maxBal > 0 ? Math.round(60 * (t.cov_bal ?? 0) / maxBal) : 0}px` } }),
              ` ${fmtNum(t.cov_bal, 3)}`),
            h("td", {}, fmtNum(t.corr, 2)),
            h("td", { class: t.penalty > 0 ? "lex-pen" : null }, fmtNum(t.penalty, 2)),
            h("td", { class: t.rank === 0 ? "lex-zero" : null }, fmtNum(t.rank, 3)))))),
        h("p", { class: "muted lex-note" },
          "rank = balanced coverage × (1 − penalty), penalty = min(1, |corr| / 0.30). The column is used only here, not as the analysis outcome."));
    }

    function refreshCoverage() {
      if (x.lexicon.length === 0) {
        docsAny = null;
        binNote.textContent = "";
        covSeq(Promise.resolve(), () => {
          covTop.replaceChildren(h("p", { class: "muted" }, "Add words to see their coverage."));
          covBottom.replaceChildren();
        });
        return;
      }
      covSeq(call("coverage", [[...x.lexicon], column]), renderCoverage);
    }

    // ---- Changes to the word list ----
    const chipsSeq = latest(chips);

    function wordsChanged(words) {
      setConcept(t, x, { lexicon: words });
      errorLine.hidden = true;
      docsAny = null;
      renderChips(null);
      if (suggestRows.length) renderSuggestions(suggestRows);
      refreshAll();
    }

    function refreshAll() {
      const words = [...x.lexicon];
      infoPromise = words.length ? call("word_info", [words]) : Promise.resolve([]);
      infoPromise.catch(() => {});
      chipsSeq(infoPromise, renderChips);
      refreshCoverage();
      refreshSuggestions();
    }

    // Tokens are exact, so a word is kept as typed (no trimming or lower-casing).
    function addWord(word) {
      if (x.lexicon.includes(word)) return;
      wordsChanged([...x.lexicon, word]);
    }

    function removeWord(word) {
      wordsChanged(x.lexicon.filter((w) => w !== word));
    }

    // ---- The dialog ----
    const body = h("div", { class: "lex-body" },
      errorLine,
      h("div", { class: "lex-grid" },
        h("div", { class: "lex-col lex-left" }, chosenPane, sugPane),
        right));
    const modal = openModal({
      title: `Lexicon · ${x.column}`,
      className: "lex-dlg",
      body,
      footer: [
        h("span", { class: "muted lex-foot-note" }, "Statistics update after each change."),
        h("button", { type: "button", class: "btn primary", onclick: () => modal.close() }, "Done"),
      ],
      onClose: () => {
        current = null;
        resolve();
      },
    });
    current = modal;

    renderChips(null);
    refreshAll();
    input.focus();
  });
}
