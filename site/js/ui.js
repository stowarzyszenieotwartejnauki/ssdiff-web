// Small DOM helpers shared by the screen and the dialogs.

// h("button", {class: "btn", onclick: fn, title: "..."}, "Text", childNode)
// Props starting with "on" become listeners; "class", "text", "html", "style"
// (an object) and "dataset" (an object) are set directly; anything else
// becomes an attribute, skipped when null/false.
export function h(tag, props = {}, ...children) {
  const el = document.createElement(tag);
  for (const [key, value] of Object.entries(props ?? {})) {
    if (value === null || value === undefined || value === false) continue;
    if (key.startsWith("on") && typeof value === "function") el.addEventListener(key.slice(2), value);
    else if (key === "class") el.className = value;
    else if (key === "text") el.textContent = value;
    else if (key === "html") el.innerHTML = value;
    else if (key === "style") Object.assign(el.style, value);
    else if (key === "dataset") Object.assign(el.dataset, value);
    else if (key in el && typeof value !== "string") el[key] = value;
    else el.setAttribute(key, value === true ? "" : value);
  }
  for (const child of children.flat()) {
    if (child === null || child === undefined || child === false) continue;
    el.append(child instanceof Node ? child : document.createTextNode(String(child)));
  }
  return el;
}

export function fmtInt(n) {
  return Number(n).toLocaleString("en-US");
}

// "1 text", "3,208 texts"
export function count(n, one, many = `${one}s`) {
  return `${fmtInt(n)} ${n === 1 ? one : many}`;
}

export function fmtNum(x, digits = 2) {
  if (x === null || x === undefined || Number.isNaN(x)) return "—";
  return Number(x).toFixed(digits);
}

// A median of whole counts is a whole or a half number.
export function fmtMedian(m) {
  if (m === null || m === undefined || Number.isNaN(m)) return "—";
  return Number.isInteger(m) ? fmtInt(m) : m.toFixed(1);
}

// A segmented switch: segmented([["full", "Full text"], ["lexicon", "Lexicon"]], "lexicon", fn).
// Returns the element; el.set(value) changes the shown value without calling onChange,
// el.setDisabled(bool) greys it out.
export function segmented(options, value, onChange) {
  const el = h("span", { class: "seg", role: "radiogroup" });
  const buttons = options.map(([key, label]) =>
    h("button", {
      type: "button", role: "radio", dataset: { key },
      onclick: () => { if (!el.classList.contains("disabled") && key !== el.value) { el.set(key); onChange(key); } },
    }, label));
  el.append(...buttons);
  el.set = (v) => {
    el.value = v;
    for (const b of buttons) {
      const on = b.dataset.key === v;
      b.classList.toggle("on", on);
      b.setAttribute("aria-checked", on);
    }
  };
  el.setDisabled = (d) => {
    el.classList.toggle("disabled", d);
    for (const b of buttons) b.disabled = d;
  };
  el.set(value);
  return el;
}

// A modal dialog on a native <dialog>. Dialogs stack: a second one opens on top.
// Returns {root, body, footer, close}. onClose runs once, however it closes (✕, Esc, close()).
export function openModal({ title, className = "", body, footer, onClose }) {
  const closeBtn = h("button", { class: "icon-btn", type: "button", title: "Close", "aria-label": "Close" }, "✕");
  const bodyEl = h("div", { class: "dlg-body" }, body);
  const footerEl = footer ? h("div", { class: "dlg-footer" }, footer) : null;
  const root = h("dialog", { class: `dlg ${className}` },
    h("div", { class: "dlg-head" }, h("span", { class: "dlg-title" }, title), closeBtn),
    bodyEl,
    footerEl);
  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    root.close();
    root.remove();
    onClose?.();
  };
  closeBtn.addEventListener("click", close);
  root.addEventListener("cancel", (e) => { e.preventDefault(); close(); });
  document.body.append(root);
  root.showModal();
  return { root, body: bodyEl, footer: footerEl, close };
}

// A button that opens a menu below it, its right edge under the button's.
// build() returns the menu element (class "popup-menu"); a click outside or Esc closes it.
// Returns {close, refresh}: refresh() rebuilds the open menu in place.
export function dropdown(button, build) {
  let menu = null;
  button.setAttribute("aria-haspopup", "true");
  button.setAttribute("aria-expanded", "false");

  const close = () => {
    if (!menu) return;
    menu.remove();
    menu = null;
    button.setAttribute("aria-expanded", "false");
    document.removeEventListener("pointerdown", onOutside, true);
    document.removeEventListener("keydown", onKey, true);
  };
  const onOutside = (e) => { if (!menu.contains(e.target) && !button.contains(e.target)) close(); };
  const onKey = (e) => { if (e.key === "Escape") { e.stopPropagation(); close(); button.focus(); } };
  const place = () => {
    const r = button.getBoundingClientRect();
    menu.style.top = `${r.bottom + 4}px`;
    menu.style.right = `${Math.max(8, window.innerWidth - r.right)}px`;
  };

  button.addEventListener("click", () => {
    if (menu) return close();
    menu = build();
    document.body.append(menu);
    place();
    button.setAttribute("aria-expanded", "true");
    document.addEventListener("pointerdown", onOutside, true);
    document.addEventListener("keydown", onKey, true);
  });

  return {
    close,
    refresh() {
      if (!menu) return;
      const old = menu;
      menu = build();
      old.replaceWith(menu);
      place();
    },
  };
}

// Disabled controls say why in their tooltip.
export function setEnabled(el, enabled, reason = "") {
  el.disabled = !enabled;
  el.title = enabled ? (el.dataset.title ?? "") : reason;
}
