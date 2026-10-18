// The page's side of the worker that runs Python. Each data tab has its own
// Python object, so each data set lives in its own worker.
//
// call(name, args) runs runner.<name>(*args) in the worker and resolves with
// its JSON result. Calls run one at a time, in the order they are made.

export class PythonError extends Error {
  constructor({ message, pyType, traceback }) {
    super(message);
    this.name = "PythonError";
    this.pyType = pyType;
    this.traceback = traceback;
  }
}

// A call that was pending when the worker was restarted or closed.
export class Cancelled extends Error {
  constructor() {
    super("Cancelled");
    this.name = "Cancelled";
  }
}

function deferred() {
  let resolve, reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  promise.catch(() => {});  // a start-up failure is reported through onBoot/onFatal
  return { promise, resolve, reject };
}

// Starts its worker when created.
export class Python {
  #worker = null;
  #nextId = 1;
  #pending = new Map();
  #bootListeners = new Set();
  #fatalListeners = new Set();
  #ready = null;
  #tools = null;
  #closed = false;

  constructor() {
    this.#start();
  }

  #start() {
    this.#ready = deferred();
    this.#tools = deferred();
    this.#worker = new Worker(new URL("../worker.js", import.meta.url), { type: "module" });
    this.#worker.onmessage = ({ data }) => this.#onMessage(data);
    this.#worker.onerror = (event) => {
      event.preventDefault?.();
      this.#onMessage({ type: "fatal", message: event.message || "the Python worker stopped" });
    };
  }

  #failAll(error) {
    for (const { reject } of this.#pending.values()) reject(error);
    this.#pending.clear();
  }

  // Ends the current worker at once; everything waiting on it rejects with Cancelled.
  #stop() {
    this.#worker.terminate();
    const error = new Cancelled();
    this.#ready.reject(error);
    this.#tools.reject(error);
    this.#failAll(error);
  }

  #onMessage(msg) {
    if (msg.type === "boot") {
      if (msg.phase === "ready") this.#ready.resolve();
      if (msg.phase === "tools-ready") this.#tools.resolve();
      if (msg.phase === "tools-failed") this.#tools.reject(new Error(msg.label));
      for (const fn of this.#bootListeners) fn(msg);
      return;
    }
    if (msg.type === "fatal") {
      const error = new Error(msg.message);
      this.#ready.reject(error);
      this.#tools.reject(error);
      this.#failAll(error);
      for (const fn of this.#fatalListeners) fn(msg.message);
      return;
    }
    const entry = this.#pending.get(msg.id);
    if (!entry) return;
    if (msg.type === "progress") {
      entry.onProgress?.(msg.step);
    } else if (msg.type === "result") {
      this.#pending.delete(msg.id);
      entry.resolve(msg.value);
    } else if (msg.type === "error") {
      this.#pending.delete(msg.id);
      entry.reject(new PythonError(msg));
    }
  }

  #send(msg, entry, transfer) {
    if (this.#closed) return Promise.reject(new Cancelled());
    const id = this.#nextId++;
    return new Promise((resolve, reject) => {
      this.#pending.set(id, { resolve, reject, ...entry });
      this.#worker.postMessage({ id, ...msg }, transfer ?? []);
    });
  }

  // Resolves when runner.py is imported and calls can be made.
  ready() {
    return this.#ready.promise;
  }

  // Resolves when python-calamine, plskit and glmm are installed.
  toolsReady() {
    return this.#tools.promise;
  }

  // options.files: {key: File}; an argument {"$file": key} becomes the file's path in Python.
  // options.onProgress(step): steps a call reports (run: "vectors", "fit", "results").
  call(name, args = [], { files, onProgress } = {}) {
    return this.#send({ call: name, args, files }, { onProgress });
  }

  // SHA-256 of a download goes through Python's hashlib; the chunk is moved, not copied.
  hashUpdate(chunk) {
    return this.#send({ call: "hash_update", chunk }, {}, [chunk]);
  }

  // Ends the worker at once (also mid-call) and starts a new one.
  // Pending calls reject with Cancelled. The caller replays the setup.
  restart() {
    this.#stop();
    this.#start();
  }

  // Ends the worker for good: what it held in Python goes with it.
  close() {
    if (this.#closed) return;
    this.#closed = true;
    this.#stop();
  }

  onBoot(fn) {
    this.#bootListeners.add(fn);
  }

  onFatal(fn) {
    this.#fatalListeners.add(fn);
  }
}
