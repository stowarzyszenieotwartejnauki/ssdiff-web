// Module worker: loads Pyodide, installs the wheels, and runs runner.py's calls.
// Messages are described in js/python.js.

import { loadPyodide } from "https://cdn.jsdelivr.net/pyodide/v314.0.7/full/pyodide.mjs";

const INDEX_URL = "https://cdn.jsdelivr.net/pyodide/v314.0.7/full/";
const base = new URL(".", import.meta.url);

let py = null;
let runner = null;
let toolsReady = null;
// Calls run one after another: Python is single-threaded, and a call that
// waits for the tools must not let a later call overtake it.
let chain = Promise.resolve();

const post = (msg) => self.postMessage(msg);

async function install(micropip, file) {
  await micropip.install.callKwargs(new URL(`wheels/${file}`, base).href, { deps: false });
}

async function fetchOk(path) {
  const response = await fetch(new URL(path, base));
  if (!response.ok) throw new Error(`${path}: HTTP ${response.status}`);
  return response;
}

async function boot() {
  post({ type: "boot", phase: "python", label: "Starting Python" });
  py = await loadPyodide({ indexURL: INDEX_URL });

  post({ type: "boot", phase: "packages", label: "Loading numpy" });
  await py.loadPackage(["numpy", "micropip"]);
  const manifest = await (await fetchOk("wheels/manifest.json")).json();
  const micropip = py.pyimport("micropip");
  await install(micropip, manifest.ssdiff);

  const source = await (await fetchOk("runner.py")).text();
  py.FS.writeFile("/home/pyodide/runner.py", source);
  runner = py.pyimport("runner");
  post({ type: "boot", phase: "ready", label: "Python is ready" });

  // The screen does not wait for these: importing ssdiff loads neither plskit nor glmm.
  post({ type: "boot", phase: "tools", label: "Loading the analysis tools" });
  toolsReady = (async () => {
    await py.loadPackage(["python-calamine"]);
    await install(micropip, manifest.plskit);
    await install(micropip, manifest.glmm);
    post({ type: "boot", phase: "tools-ready", label: "Analysis tools ready" });
  })();
  // Not fatal: the screen keeps working; the calls that need the tools fail with this message.
  toolsReady.catch((e) => post({ type: "boot", phase: "tools-failed", label: `Could not load the analysis tools: ${e?.message ?? e}` }));
}

function mount(id, files, args) {
  return args.map((arg) => {
    if (arg && typeof arg === "object" && "$file" in arg) {
      const file = files[arg.$file];
      const dir = `/mnt/${id}-${arg.$file}`;
      py.FS.mkdirTree(dir);
      py.FS.mount(py.FS.filesystems.WORKERFS, { files: [file] }, dir);
      return `${dir}/${file.name}`;
    }
    return arg;
  });
}

function needsTools(msg) {
  if (msg.call === "run") return true;
  if (msg.call === "load_table") return !/\.(csv|tsv)$/i.test(msg.args[1] ?? "");
  return false;
}

async function handle(msg) {
  const { id } = msg;
  try {
    if (!runner) {
      post({ type: "error", id, message: "Python did not start. Reload the page to try again.", pyType: null, traceback: "" });
      return;
    }
    if (needsTools(msg)) {
      try {
        await toolsReady;
      } catch (e) {
        post({ type: "error", id, message: `Could not load the analysis tools: ${e?.message ?? e}`, pyType: null, traceback: "" });
        return;
      }
    }
    let value;
    if (msg.call === "hash_update") {
      runner.hash_update(new Uint8Array(msg.chunk));
      value = null;
    } else {
      const args = mount(id, msg.files ?? {}, msg.args ?? []);
      const progress = (step) => post({ type: "progress", id, step });
      value = JSON.parse(runner.dispatch(msg.call, JSON.stringify(args), progress));
    }
    post({ type: "result", id, value });
  } catch (e) {
    if (py && e instanceof py.ffi.PythonError) {
      const lines = String(e.message).trim().split("\n");
      const last = lines[lines.length - 1];
      const message = last.startsWith(`${e.type}: `) ? last.slice(e.type.length + 2) : last;
      post({ type: "error", id, message, pyType: e.type, traceback: e.message });
    } else {
      // A JS-side failure (out of memory, a wasm trap): Python cannot be trusted any more.
      post({ type: "fatal", message: String(e?.message ?? e) });
    }
  }
}

const booted = boot().catch((e) => post({ type: "fatal", message: String(e?.message ?? e) }));

self.onmessage = ({ data: msg }) => {
  chain = chain.then(() => booted).then(() => handle(msg)).catch(() => {});
};
