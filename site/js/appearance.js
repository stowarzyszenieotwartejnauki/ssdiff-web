// The Appearance menu. The initial theme and size are set by the inline script
// in index.html, which reads the same localStorage keys.
import { h, dropdown } from "./ui.js";
import { emit } from "./state.js";

const THEMES = [
  ["midnight", "Midnight"], ["violet", "Violet"], ["emerald", "Emerald"], ["rose", "Rose"],
  ["amber", "Amber"], ["slate", "Slate"], ["crisp", "Crisp"], ["warm", "Warm"],
];
const SIZES = [["12", "Smallest (12 px)"], ["13", "Small (13 px)"], ["15", "Default (15 px)"], ["17", "Large (17 px)"]];
const LIGHT_THEMES = new Set(["crisp", "warm"]);
const root = document.documentElement;

export function resultsLook() {
  return LIGHT_THEMES.has(root.dataset.appTheme) ? "light" : "dark";
}

// Until a theme is picked, the page follows the system's light or dark setting.
window.matchMedia?.("(prefers-color-scheme: dark)").addEventListener("change", (e) => {
  try { if (localStorage.getItem("ssd-theme")) return; } catch { /* storage blocked: nothing was saved */ }
  root.dataset.appTheme = e.matches ? "midnight" : "crisp";
  emit("theme", root.dataset.appTheme);
});

function save(key, value) {
  try { localStorage.setItem(key, value); } catch { /* storage blocked: the choice lasts for this visit */ }
}

// Colours come from themes.css: each theme is applied for a moment and read
// back; nothing is painted in between.
function swatchColours() {
  const original = root.dataset.appTheme;
  const colours = {};
  for (const [key] of THEMES) {
    root.dataset.appTheme = key;
    const css = getComputedStyle(root);
    colours[key] = ["--bg-base", "--bg-surface", "--accent"].map((p) => css.getPropertyValue(p).trim());
  }
  root.dataset.appTheme = original;
  return colours;
}

export function initAppearance(containerEl) {
  const colours = swatchColours();
  const button = h("button", { class: "btn", type: "button" }, "Appearance ▾");
  containerEl.append(h("div", { class: "appearance" }, button));

  const item = (label, isOn, onPick, swatch) =>
    h("button", { class: `popup-item${isOn ? " on" : ""}`, type: "button", role: "menuitemradio", "aria-checked": String(isOn), onclick: onPick },
      h("span", { class: "popup-chk" }, isOn ? "✓" : ""),
      swatch ? h("span", { class: "appearance-sw" }, swatch.map((c) => h("i", { style: { background: c } }))) : null,
      label);

  const build = () => {
    const theme = root.dataset.appTheme;
    const size = root.dataset.fontSize;
    return h("div", { class: "popup-menu", role: "menu" },
      h("h5", {}, "Theme"),
      THEMES.map(([key, label]) => item(label, key === theme, () => {
        root.dataset.appTheme = key;
        save("ssd-theme", key);
        emit("theme", key);
        menu.refresh();
      }, colours[key])),
      h("hr"),
      h("h5", {}, "Font size"),
      SIZES.map(([key, label]) => item(label, key === size, () => {
        root.dataset.fontSize = key;
        save("ssd-font-size", key);
        menu.refresh();
      })));
  };

  const menu = dropdown(button, build);
}
