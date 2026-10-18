// The waiting pop-up. Each data tab has its own (createWait), drawn over that
// tab's toolbar and sheet; the main toolbar and the tab strip stay usable.
// A new show() while the pop-up is up takes it over: its content is replaced
// and the older controller turns inert, so its late calls (even close) change nothing.
import { h } from "./ui.js";

const SHOW_AFTER_MS = 500;

let quotesPromise = null;

function loadQuotes() {
  quotesPromise ??= fetch(new URL("../quotes.json", import.meta.url))
    .then((r) => (r.ok ? r.json() : []))
    .catch(() => []);
  return quotesPromise;
}

const readingMs = (text) =>
  Math.max(3000, (text.split(/\s+/).length / 180) * 60000 + 2500);

export function mmss(ms) {
  const s = Math.max(0, Math.floor(ms / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

function fmtMB(bytes, total) {
  return (bytes / 1e6).toFixed(total < 10e6 ? 1 : 0);
}


// All quotes sit in one grid cell and only the current one is visible, so the
// area keeps the height of the longest quote whatever is shown.
// timer.id holds the pending switch to the next quote, for the caller to clear.
function buildQuoteBox(quotes, timer) {
  const items = quotes.map((q) =>
    h("div", { class: "wait-quote-item" },
      h("div", { class: "wait-quote-text" }, `“${q.quote}”`),
      h("div", { class: "wait-quote-by" }, `— ${q.author}`)));
  const box = h("div", { class: "wait-quote" }, items);
  let current = -1;
  const next = () => {
    if (items.length === 0) return;
    let i;
    do { i = Math.floor(Math.random() * items.length); } while (items.length > 1 && i === current);
    items[current]?.classList.remove("on");
    items[i].classList.add("on");
    current = i;
    timer.id = setTimeout(next, readingMs(quotes[i].quote));
  };
  next();
  return box;
}

function render(c, view) {
  const parts = [h("h4", {}, c.heading)];
  if (c.sentence) parts.push(h("p", { class: "wait-say" }, c.sentence));

  const bar = c.progress && c.progress.total
    ? h("div", { class: "wait-bar" },
        h("span", { class: "wait-bar-label" }, "Downloading"),
        h("span", { class: "wait-track" },
          h("span", { class: "wait-fill", style: { width: `${Math.min(100, (100 * c.progress.loaded) / c.progress.total)}%` } })),
        h("span", { class: "wait-bar-size" },
          `${fmtMB(c.progress.loaded, c.progress.total)} of ${fmtMB(c.progress.total, c.progress.total)} MB`))
    : null;

  if (c.steps.length) {
    const items = c.steps.map((s, i) => {
      const state = i < c.stepIndex ? "done" : i === c.stepIndex ? "now" : "todo";
      const time = h("span", { class: "wait-t" });
      if (state === "done") time.textContent = c.stepTimes[i] === undefined ? "" : mmss(c.stepTimes[i]);
      else if (state === "now") time.dataset.live = "step";
      return h("li", { class: state }, h("b", {}), s.title, time);
    });
    if (bar) items.splice(Math.max(c.stepIndex, 0) + 1, 0, h("li", { class: "wait-bar-row" }, bar));
    parts.push(h("ul", { class: "wait-steps" }, items));
  } else if (bar) {
    parts.push(bar);
  }
  if (!c.steps.length && !bar) parts.push(h("p", { class: "wait-time", dataset: { live: "total" } }));

  if (c.cancel) {
    parts.push(h("div", { class: "wait-foot" },
      h("span", { class: "wait-hint" }, c.cancel.note ?? ""),
      h("button", { class: "btn", type: "button", onclick: () => c.cancel.onCancel?.() }, c.cancel.label ?? "Cancel")));
  }
  view.top.replaceChildren(...parts);
  tick(c, view);
}

function tick(c, view) {
  const now = performance.now();
  for (const el of view.top.querySelectorAll("[data-live]")) {
    el.textContent = mmss(now - (el.dataset.live === "step" ? c.stepStart : c.start));
  }
}

// One data tab's pop-up, drawn in `parent` (which must be positioned).
// onChange() runs when it comes up or goes away. setVisible(false) hides it
// while its tab is not the active one; it keeps running underneath.
export function createWait({ parent, onChange }) {
  let active = null;     // the controller that owns the pop-up
  let layer = null;
  let view = null;       // {top, quoteBox}
  let tickTimer = null;
  const quoteTimer = { id: null };
  let visible = true;

  function openLayer() {
    view = { top: h("div"), quoteBox: h("div", { class: "wait-quote-slot" }) };
    layer = h("div", { class: "wait-layer", hidden: !visible },
      h("div", { class: "wait-card", role: "status" }, view.top, view.quoteBox));
    parent.append(layer);
    tickTimer = setInterval(() => { if (active && view) tick(active, view); }, 500);
    // The quotes may arrive after this pop-up closed and another opened.
    const slot = view.quoteBox;
    loadQuotes().then((quotes) => {
      if (view?.quoteBox === slot && quotes.length) slot.replaceChildren(buildQuoteBox(quotes, quoteTimer));
    });
  }

  function destroyLayer() {
    clearInterval(tickTimer);
    clearTimeout(quoteTimer.id);
    layer?.remove();
    layer = view = null;
  }

  // The layer is up at once, fully transparent, so the tab is blocked from
  // the first moment; it turns visible only after the wait has lasted 500 ms.
  function show({ heading = "", sentence = "", steps = [], cancel = null } = {}) {
    const start = performance.now();
    const c = { heading, sentence: steps[0]?.sentence ?? sentence, baseSentence: sentence, steps, cancel, stepIndex: steps.length ? 0 : -1, stepStart: start, stepTimes: [], progress: null, start, revealTimer: null };
    const mine = () => active === c;
    const paint = () => { if (mine()) render(c, view); };

    if (active) clearTimeout(active.revealTimer);
    active = c;
    const wasOpen = !!layer;
    if (!wasOpen) openLayer();
    const reveal = () => { if (mine()) layer.classList.add("shown"); };
    if (wasOpen && layer.classList.contains("shown")) reveal();
    else c.revealTimer = setTimeout(reveal, SHOW_AFTER_MS);
    render(c, view);
    if (!wasOpen) onChange?.();

    return {
      step(i) {
        if (!mine()) return;
        const now = performance.now();
        for (let k = Math.max(c.stepIndex, 0); k < i; k++) {
          c.stepTimes[k] = k === c.stepIndex ? now - c.stepStart : 0;
        }
        c.stepIndex = i;
        c.stepStart = now;
        c.sentence = c.steps[i]?.sentence ?? c.baseSentence;
        paint();
      },
      progress(loaded, total) {
        if (!mine()) return;
        c.progress = loaded === null || loaded === undefined ? null : { loaded, total };
        paint();
      },
      set(next = {}) {
        if (!mine()) return;
        if ("heading" in next) c.heading = next.heading;
        if ("sentence" in next) c.sentence = c.baseSentence = next.sentence;
        if ("steps" in next) {
          c.steps = next.steps ?? [];
          c.stepIndex = c.steps.length ? 0 : -1;
          c.stepTimes = [];
          c.stepStart = performance.now();
        }
        if ("cancel" in next) c.cancel = next.cancel;
        c.start = performance.now();
        paint();
      },
      close() {
        if (!mine()) return;
        clearTimeout(c.revealTimer);
        active = null;
        destroyLayer();
        onChange?.();
      },
    };
  }

  return {
    show,
    get up() { return active !== null; },
    get heading() { return active?.heading ?? ""; },
    setVisible(on) {
      visible = on;
      if (layer) layer.hidden = !on;
    },
    // The tab is closed: the pop-up goes without telling anyone.
    destroy() {
      if (active) clearTimeout(active.revealTimer);
      active = null;
      destroyLayer();
    },
  };
}
