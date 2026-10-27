// Result tabs: one per finished run, the report in an iframe. The iframe is
// kept while its tab is hidden, so the report keeps its scroll position and
// its own inner tab. A result tab keeps its gradients, so two of them can be
// contrasted in its data tab's worker (Contrast with…).
import { h, dropdown, openModal, setEnabled } from "./ui.js";
import { app, on, isActive, isOpen, nextTabId } from "./state.js";
import { Cancelled } from "./python.js";
import { resultsLook } from "./appearance.js";
import { addTab, switchTo, syncChrome } from "./tabs.js";

// data-embedded hides the report's own Export button: the toolbar has it instead.
const withLook = (html) => html.replace(/<html\b/i, `<html data-embedded data-theme="${resultsLook()}"`);

let titleEl = null;
let howEl = null;
let contrastBtn = null;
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
  contrastBtn = h("button", { class: "btn", type: "button", onclick: () => openContrast(shown) }, "Contrast with…");
  el.append(h("div", { class: "results-head" }, titleEl, howEl), contrastBtn, button);
}

export function showResultBar(r) {
  shown = r;
  titleEl.textContent = `${r.title} · ${r.fileName}`;
  howEl.textContent = r.how;
  contrastBtn.hidden = !r.gradients.length;
}

// A finished run of data tab t. `analysis` names it ("PLS"); `how` is the line
// saying how it was made; `gradients` are runner.run()'s [{label, vector}],
// from the pack named `pack`. The tab opens at once if the user is still on t
// (or on `from`, the result tab it was made from), otherwise it waits with a dot.
export function addResultTab(t, { html, analysis, how, gradients = [], pack = null, from = null }) {
  t.runs++;
  const r = {
    kind: "result", id: nextTabId(), data: t, title: `${analysis} #${t.runs}`,
    fileName: t.fileName, analysis, how, gradients, pack, dot: false,
  };
  r.frame = h("iframe", { class: "results-frame", title: `Results: ${r.title}`, srcdoc: withLook(html) });
  r.pane = h("div", { class: "pane" }, r.frame);
  document.getElementById("sheet").append(r.pane);
  addTab(r);
  if (isActive(t) || (from && isActive(from))) {
    switchTo(r);
  } else {
    r.dot = true;
    syncChrome();
  }
}

// ---- Contrast between two gradients of one data tab ----

// The gradients of data tab t's result tabs that came from the pack open in t's worker now.
function gradientsOf(t) {
  const out = [];
  for (const r of app.tabs) {
    if (r.kind !== "result" || r.data !== t || !r.pack || r.pack !== t.pack?.fullName) continue;
    r.gradients.forEach((g, i) => out.push({ r, i, g, label: `${r.title} · ${g.label}` }));
  }
  return out;
}

// The first gradient is one of result tab r's, the second any gradient of its data tab.
function openContrast(r) {
  const t = r.data;
  const all = gradientsOf(t);
  const own = all.filter((e) => e.r === r);
  const option = (e, k) => h("option", { value: String(k) }, e.label);
  const first = h("select", { class: "an-select" }, own.map(option));
  const second = h("select", { class: "an-select" }, all.map(option));
  const errorEl = h("div", { class: "an-error", role: "alert", hidden: true });
  const runBtn = h("button", { class: "btn primary", type: "button", onclick: run }, "Run");
  let running = false;

  // The second list starts at a gradient other than the first.
  const other = all.findIndex((e) => e !== own[0]);
  if (other >= 0) second.value = String(other);
  const pick = () => [own[Number(first.value)], all[Number(second.value)]];
  const check = () => {
    const [a, b] = pick();
    const why = running ? "Working…" : !a || !b ? "Needs two gradients" : a === b ? "Pick two different gradients" : "";
    setEnabled(runBtn, !why, why);
  };
  first.addEventListener("change", check);
  second.addEventListener("change", check);

  const body = own.length
    ? h("div", { class: "contrast-form" },
      h("label", {}, h("span", { class: "an-lab" }, "Gradient"), first),
      h("label", {}, h("span", { class: "an-lab" }, "Contrast with"), second),
      h("p", { class: "an-hint" },
        "The gradient of the difference between the two, shown by its words and clusters. It has no test and no snippets."))
    : h("p", { class: "muted" }, "This result's word pack is not open in its data tab any more.");
  const modal = openModal({
    title: "Contrast",
    className: "contrast-dlg",
    body: [body, errorEl],
    footer: [h("button", { class: "btn", type: "button", onclick: () => modal.close() }, "Close"), runBtn],
  });
  check();

  // The dialog stays open until the result is in, so an error is shown in it.
  async function run() {
    const [a, b] = pick();
    running = true;
    errorEl.hidden = true;
    check();
    try {
      const labels = [a.label, b.label];
      const result = await t.python.call("contrast", [a.g.vector, b.g.vector, labels]);
      modal.close();
      if (isOpen(t)) {
        addResultTab(t, { html: result.html, analysis: "Contrast", how: `Contrast · ${labels[0]} − ${labels[1]}`, from: r });
      }
    } catch (error) {
      if (error instanceof Cancelled) return modal.close();
      errorEl.textContent = error.message;
      errorEl.hidden = false;
    } finally {
      running = false;
      check();
    }
  }
}

on("theme", () => {
  for (const r of app.tabs) {
    const doc = r.kind === "result" ? r.frame.contentDocument?.documentElement : null;
    if (doc) doc.dataset.theme = resultsLook();
  }
});
