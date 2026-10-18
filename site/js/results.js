// Result tabs: one per finished run, the report in an iframe. The iframe is
// kept while its tab is hidden, so the report keeps its scroll position and
// its own inner tab.
import { h, dropdown } from "./ui.js";
import { app, on, isActive, nextTabId } from "./state.js";
import { resultsLook } from "./appearance.js";
import { addTab, switchTo, syncChrome } from "./tabs.js";

// data-embedded hides the report's own Export button: the toolbar has it instead.
const withLook = (html) => html.replace(/<html\b/i, `<html data-embedded data-theme="${resultsLook()}"`);

let titleEl = null;
let howEl = null;
let shown = null;   // the result tab the bar shows

// The tab toolbar's part for a result tab: its title, how it was made, and the
// report's Export menu, which the report itself writes (window.ssdReport in
// ssdiff's page_template.html), so the tables export as sorted on screen.
export function initResultBar(el) {
  titleEl = h("span", { class: "results-title" });
  howEl = h("span", { class: "results-how" });
  const button = h("button", { class: "btn primary", type: "button" }, "Export report ▾");
  const menu = dropdown(button, () => {
    const report = shown.frame.contentWindow.ssdReport;
    return h("div", { class: "popup-menu narrow", role: "menu" },
      report
        ? report.formats.map((ext) => h("button", {
          class: "popup-item", type: "button", role: "menuitem",
          onclick: () => { menu.close(); report.export(ext); },
        }, `.${ext}`))
        : h("h5", {}, "The report is still loading"));
  });
  el.append(h("div", { class: "results-head" }, titleEl, howEl), button);
}

export function showResultBar(r) {
  shown = r;
  titleEl.textContent = `${r.title} · ${r.fileName}`;
  howEl.textContent = r.how;
}

// A finished run of data tab t. `analysis` names it ("PLS"); `how` is the line
// saying how it was made. The tab opens at once if the user is still on t,
// otherwise it waits with a dot.
export function addResultTab(t, { html, analysis, how }) {
  t.runs++;
  const r = {
    kind: "result", id: nextTabId(), data: t, title: `${analysis} #${t.runs}`,
    fileName: t.fileName, analysis, how, dot: false,
  };
  r.frame = h("iframe", { class: "results-frame", title: `Results: ${r.title}`, srcdoc: withLook(html) });
  r.pane = h("div", { class: "pane" }, r.frame);
  document.getElementById("sheet").append(r.pane);
  addTab(r);
  if (isActive(t)) {
    switchTo(r);
  } else {
    r.dot = true;
    syncChrome();
  }
}

on("theme", () => {
  for (const r of app.tabs) {
    const doc = r.kind === "result" ? r.frame.contentDocument?.documentElement : null;
    if (doc) doc.dataset.theme = resultsLook();
  }
});
