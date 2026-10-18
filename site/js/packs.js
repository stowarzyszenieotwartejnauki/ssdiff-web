// Word packs: where they are kept, finding a language's pack, downloading it,
// and opening it in a data tab's Python. Draws the Language group of the tab toolbar.
//
// The pack files are shared by every tab: the first tab that picks a language
// finds or downloads its pack, and later tabs with that language wait on the
// same promise. Each tab's worker opens its own copy of the pack.
//
// A download follows ssdiff/wordpack/fetch.py, so Python can trust a file the
// page wrote: it is written as <full name>.wordpack.part and gets its final
// name only after its size and SHA-256 match index.json.

import { Cancelled } from "./python.js";
import { app, activeTab, isOpen, emit } from "./state.js";
import { h, openModal } from "./ui.js";
import { showError } from "./tabs.js";
import { ensurePython } from "./main.js";

const LABELS = { en: "English, informal (Dolma)", "en-wiki": "English, formal (Wiki)" };
// Bytes written and hashed per step: few enough messages to the worker, little memory held.
const BATCH = 1 << 20;

let groupEl = null;
let fillEl = null;
let reconnectHandle = null;   // a linked folder whose permission Chrome wants asked again, on a click
let packDir = null;           // the folder packs are kept in (linked or browser storage), once known this visit
const packFiles = new Map();  // full name -> Promise<File>; a rejected one is removed, so a later pick tries again
const found = new Map();      // full name -> File, once its promise has resolved
// {fullName, controller, loaded, total, tab} while a download runs; `tab` is
// the data tab whose worker hashes it. One download runs at a time.
let download = null;
let downloads = Promise.resolve();

// The user stopped it (Cancel, or closed the storage dialog): not reported as an error.
class Stopped extends Error {}
export const isStopped = (e) => e instanceof Stopped;
// A failed request or a file that does not match the index: tried again as in fetch.py.
class Retryable extends Error {}

export function chosenFullName(t) {
  return app.languages.find((l) => l.tag === t.language)?.full_name ?? null;
}

// Whether tab t's pack is on disk and its File is known.
export function hasPackFile(t) {
  return found.has(chosenFullName(t));
}

export function packFile(t) {
  return packFiles.get(chosenFullName(t)) ?? Promise.reject(new Error("Pick a language first"));
}

// {loaded, total} of the download of this pack, or null when it is not downloading.
export function downloadProgress(fullName) {
  return download?.fullName === fullName ? { loaded: download.loaded, total: download.total } : null;
}

// Opens tab t's pack in its worker, unless it is open there already.
export async function openPack(t) {
  const file = await packFile(t);
  if (t.pack?.file === file) return t.pack.fullName;
  const { full_name: fullName } = await t.python.call("open_pack", [{ $file: "pack" }], { files: { pack: file } });
  t.pack = { fullName, file };
  emit("pack", t);
  return fullName;
}

// Called by the page right after t.python.restart(). The download's running
// SHA-256 lives in Python, so a restart of the worker hashing it means
// starting that download again from zero.
export function pythonRestarted(t) {
  t.epoch++;
}

// On page load: a linked folder whose permission is no longer granted shows Reconnect.
// Nothing asks for permission here: Chrome allows that only after a click.
export async function initPacks() {
  try {
    if ((await idbGet("storage")) === "folder") {
      const handle = await idbGet("folder");
      if (handle && (await handle.queryPermission({ mode: "readwrite" })) !== "granted") reconnectHandle = handle;
    }
  } catch {
    // IndexedDB blocked (private window): no choice was kept, the dialog asks on the first pick.
  }
  renderLanguageGroup();
}

// Draws the active data tab's Language group.
export function renderLanguageGroup(el) {
  if (el) groupEl = el;
  if (!groupEl) return;
  fillEl = null;
  const t = activeTab();
  groupEl.replaceChildren(t?.kind === "data" ? languageControls(t) : "");
}

function languageControls(t) {
  if (download && download.fullName === chosenFullName(t)) {
    fillEl = h("span", { class: "fill", style: { width: barWidth() } });
    return h("span", { class: "ribbar" },
      h("span", { class: "lbl" }, `Downloading ${download.fullName}`),
      h("span", { class: "track" }, fillEl),
      h("button", { class: "btn small", type: "button", onclick: () => download?.controller.abort() }, "Cancel"));
  }
  if (reconnectHandle) {
    return h("button", { class: "btn", type: "button", onclick: reconnect }, "Reconnect ~/.wordpacks");
  }
  if (!app.languages.length) {
    return h("select", { disabled: true }, h("option", {}, "Loading…"));
  }
  const select = h("select", { onchange: () => pickLanguage(t, select.value) },
    h("option", { value: "", disabled: true, hidden: true }, "Pick a language"),
    app.languages.map(({ tag, full_name }) => h("option", { value: tag }, LABELS[tag] ?? full_name)));
  select.value = t.language ?? "";
  return select;
}

async function reconnect() {
  try {
    if ((await reconnectHandle.requestPermission({ mode: "readwrite" })) === "granted") packDir = reconnectHandle;
  } catch (e) {
    showError(activeTab(), e.message);
  }
  // Refused or failed: the next language pick asks again where packs are kept.
  reconnectHandle = null;
  renderLanguageGroup();
}

export function pickLanguage(t, tag) {
  const fullName = app.languages.find((l) => l.tag === tag).full_name;
  t.language = tag;
  app.lastLanguage = tag;
  emit("pack", t);
  if (packFiles.has(fullName)) {
    renderLanguageGroup();  // its pack may be downloading already: the bar shows here too
    return;
  }
  const promise = locate(fullName, t);
  packFiles.set(fullName, promise);
  promise.then(
    (file) => { found.set(fullName, file); },
    (e) => {
      if (packFiles.get(fullName) === promise) packFiles.delete(fullName);
      if (app.languages.find((l) => l.tag === app.lastLanguage)?.full_name === fullName) app.lastLanguage = null;
      for (const x of app.tabs) {
        if (x.kind !== "data" || chosenFullName(x) !== fullName) continue;
        x.language = null;
        emit("pack", x);
        if (!(e instanceof Stopped)) showError(x, e.message);
      }
      renderLanguageGroup();
    });
}

async function locate(fullName, t) {
  packDir ??= await storageDir();
  if (!packDir) throw new Stopped("No place to keep word packs was chosen");
  try {
    return await (await packDir.getFileHandle(`${fullName}.wordpack`)).getFile();
  } catch (e) {
    if (e.name !== "NotFoundError") throw e;
  }
  // A pack picked while another downloads waits for that one to finish.
  const mine = downloads.then(() => downloadPack(packDir, fullName, t));
  downloads = mine.catch(() => {});
  return mine;
}

// ---- Where packs are kept ----

async function storageDir() {
  let choice = null;
  let handle = null;
  try {
    choice = await idbGet("storage");
    if (choice === "folder") handle = await idbGet("folder");
  } catch {
    // IndexedDB blocked: ask, as on a first visit.
  }
  if (handle && (await handle.queryPermission({ mode: "readwrite" })) === "granted") return handle;
  if (choice === "browser") return browserDir();
  return chooseStorage();
}

async function browserDir() {
  navigator.storage.persist?.().catch(() => {});
  return navigator.storage.getDirectory();
}

// Resolves with a directory handle, or null when the dialog is closed.
function chooseStorage() {
  return new Promise((resolve) => {
    let result = null;
    const done = (dir) => { result = dir; modal.close(); };
    const fail = (e) => { showError(activeTab(), e.message); modal.close(); };

    const keepInBrowser = async () => {
      try {
        await idbSet("storage", "browser").catch(() => {});  // not kept when IndexedDB is blocked: asked again next visit
        done(await browserDir());
      } catch (e) { fail(e); }
    };

    const linkFolder = async () => {
      let handle;
      try {
        handle = await window.showDirectoryPicker({ mode: "readwrite" });
      } catch {
        // Folder dialog closed or access refused: browser storage this time, and the choice is not kept.
        try { done(await browserDir()); } catch (e) { fail(e); }
        return;
      }
      if (handle.name !== ".wordpacks" && !window.confirm(
        `Packs will be kept in '${handle.name}'. Python looks in ~/.wordpacks unless WORDPACK_CACHE is set. Use this folder anyway?`)) return;
      await idbSet("storage", "folder").catch(() => {});
      await idbSet("folder", handle).catch(() => {});
      done(handle);
    };

    const body = "showDirectoryPicker" in window
      ? [
        h("div", { class: "store-option" },
          h("button", { class: "btn primary", type: "button", onclick: linkFolder }, "Use ~/.wordpacks folder"),
          h("div", { class: "store-recommended" }, "Highly recommended: shared with other wordpack users"),
          h("ul", { class: "store-hints muted" },
            h("li", {}, folderHint()),
            h("li", {}, "Not there yet: create it with the dialog's New Folder button."),
            h("li", {}, "When Chrome asks, answer Allow on every visit."))),
        h("div", { class: "store-option" },
          h("button", { class: "btn", type: "button", onclick: keepInBrowser }, "Keep in browser data")),
      ]
      : [
        h("p", { class: "muted" }, "Your browser cannot use ~/.wordpacks. Chrome or Edge can share packs with Python."),
        h("div", { class: "store-option" },
          h("button", { class: "btn primary", type: "button", onclick: keepInBrowser }, "Keep in browser data")),
      ];

    const modal = openModal({ title: "Where to keep word packs", className: "store-dlg", body, onClose: () => resolve(result) });
  });
}

function folderHint() {
  const platform = navigator.userAgentData?.platform || navigator.platform || "";
  if (/win/i.test(platform)) return "Windows: pick C:\\Users\\<name>\\.wordpacks.";
  if (/mac/i.test(platform)) return "macOS: Cmd+Shift+. shows hidden folders, or Cmd+Shift+G and type ~/.wordpacks.";
  return "Linux: Ctrl+H shows hidden folders; pick .wordpacks in the home folder.";
}

// ---- Download ----

// A data tab still open whose language is this pack, to hash the download in.
function hasher(fullName, preferred) {
  if (isOpen(preferred) && chosenFullName(preferred) === fullName) return preferred;
  return app.tabs.find((x) => x.kind === "data" && chosenFullName(x) === fullName) ?? null;
}

async function downloadPack(dir, fullName, t) {
  const tab = hasher(fullName, t);
  if (!tab) throw new Stopped("No tab needs the pack any more");
  const controller = new AbortController();
  download = { fullName, controller, loaded: 0, total: 0, tab };
  renderLanguageGroup();
  let file = null;
  try {
    for (;;) {
      const startEpoch = download.tab.epoch;
      ensurePython(download.tab);
      try {
        file = await fetchPack(dir, fullName, controller.signal, startEpoch);
        return file;
      } catch (e) {
        if (controller.signal.aborted) throw new Stopped("The download was cancelled");
        // Its tab was closed: another tab waiting for the pack starts it again in its own worker.
        if (!isOpen(download.tab)) {
          download.tab = hasher(fullName, null);
          if (!download.tab) throw new Stopped("No tab needs the pack any more");
          continue;
        }
        if (!(e instanceof Cancelled) && download.tab.epoch === startEpoch) {
          throw new Error(`Could not download ${fullName}: ${e.message}`);
        }
        // Python restarted and lost the running hash: start again from zero.
      }
    }
  } finally {
    download = null;
    if (!file) await dir.removeEntry(`${fullName}.wordpack.part`).catch(() => {});
    emit("download", null);
    renderLanguageGroup();
  }
}

async function fetchPack(dir, fullName, signal, startEpoch) {
  const index = await fetchIndex(signal);
  const entry = await download.tab.python.call("pack_entry", [fullName, index]);
  const tries = app.retries + 1;
  const failures = [];
  for (const host of app.hosts) {
    for (let attempt = 1; attempt <= tries; attempt++) {
      try {
        return await fetchOnce(dir, fullName, `${host}/${entry.file}`, entry, signal, startEpoch);
      } catch (e) {
        if (!(e instanceof Retryable)) throw e;
        if (attempt === tries) failures.push(`${host}: ${e.message}`);
      }
    }
  }
  throw new Error(`no host gave its file in ${tries} tries each (${failures.join("; ")})`);
}

async function fetchIndex(signal) {
  const tries = app.retries + 1;
  const failures = [];
  for (const host of app.hosts) {
    for (let attempt = 1; attempt <= tries; attempt++) {
      try {
        const response = await fetch(`${host}/index.json`, { signal, cache: "no-cache" });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const index = await response.json();
        const packs = index?.packs;
        if (typeof packs !== "object" || packs === null || Array.isArray(packs)) {
          throw new Error("index.json does not have the expected contents");
        }
        return index;
      } catch (e) {
        if (signal.aborted) throw e;
        if (attempt === tries) failures.push(`${host}: ${e.message}`);
      }
    }
  }
  throw new Error(`no host answered for index.json in ${tries} tries each (${failures.join("; ")})`);
}

async function fetchOnce(dir, fullName, url, entry, signal, startEpoch) {
  const network = (e) => (signal.aborted ? e : new Retryable(e.message));
  const { tab } = download;
  let response;
  try {
    response = await fetch(url, { signal });
  } catch (e) {
    throw network(e);
  }
  if (!response.ok) throw new Retryable(`HTTP ${response.status}`);

  const part = `${fullName}.wordpack.part`;
  await tab.python.call("hash_start");
  const handle = await dir.getFileHandle(part, { create: true });
  const writable = await handle.createWritable();  // starts empty: an earlier try's bytes are dropped
  const reader = response.body.getReader();
  let size = 0;
  let batch = new Uint8Array(BATCH);
  let filled = 0;

  // `bytes` must own its whole buffer: the buffer is moved to the worker, not copied.
  const flush = async (bytes) => {
    await writable.write(bytes);
    await tab.python.hashUpdate(bytes.buffer);
    if (tab.epoch !== startEpoch) throw new Error("Python restarted");
    progress(size, entry.size);
  };

  try {
    for (;;) {
      let chunk;
      try {
        chunk = await reader.read();
      } catch (e) {
        throw network(e);
      }
      if (chunk.done) break;
      let value = chunk.value;
      size += value.byteLength;
      while (value.byteLength) {
        const n = Math.min(value.byteLength, BATCH - filled);
        batch.set(value.subarray(0, n), filled);
        filled += n;
        value = value.subarray(n);
        if (filled === BATCH) {
          await flush(batch);
          batch = new Uint8Array(BATCH);
          filled = 0;
        }
      }
    }
    if (filled) await flush(batch.slice(0, filled));
    await writable.close();
  } catch (e) {
    await writable.abort().catch(() => {});
    reader.cancel().catch(() => {});
    throw e;
  }

  const digest = await tab.python.call("hash_done");
  if (tab.epoch !== startEpoch) throw new Error("Python restarted");
  if (size !== entry.size || digest !== entry.sha256) {
    throw new Retryable(
      `got ${size} bytes with SHA-256 ${digest}; the index lists ${entry.size} bytes with SHA-256 ${entry.sha256}`);
  }
  return finish(dir, handle, part, `${fullName}.wordpack`);
}

function progress(loaded, total) {
  Object.assign(download, { loaded, total });
  if (fillEl) fillEl.style.width = barWidth();
  emit("download", { fullName: download.fullName, loaded, total });
}

const barWidth = () => `${download.total ? (100 * download.loaded) / download.total : 0}%`;

// Gives the checked .part file its final name.
async function finish(dir, handle, part, name) {
  if (typeof handle.move === "function") {
    try {
      await handle.move(name);
      return (await dir.getFileHandle(name)).getFile();
    } catch {
      // Some browsers cannot rename in a linked folder: copy instead.
    }
  }
  const target = await dir.getFileHandle(name, { create: true });
  try {
    await (await handle.getFile()).stream().pipeTo(await target.createWritable());
  } catch (e) {
    // locate() trusts any file under the final name, so a failed copy must not leave one.
    await dir.removeEntry(name).catch(() => {});
    throw e;
  }
  await dir.removeEntry(part);
  return (await dir.getFileHandle(name)).getFile();
}

// ---- IndexedDB: the storage choice and the linked folder's handle ----
// (a directory handle can be kept only in IndexedDB)

function idb(mode, op) {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open("ssd-wordpacks", 1);
    open.onupgradeneeded = () => open.result.createObjectStore("kv");
    open.onerror = () => reject(open.error);
    open.onsuccess = () => {
      const db = open.result;
      const tx = db.transaction("kv", mode);
      const request = op(tx.objectStore("kv"));
      tx.oncomplete = () => { db.close(); resolve(request.result); };
      tx.onerror = tx.onabort = () => { db.close(); reject(tx.error); };
    };
  });
}

const idbGet = (key) => idb("readonly", (store) => store.get(key));
const idbSet = (key, value) => idb("readwrite", (store) => store.put(value, key));
