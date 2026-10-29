"""The runner.py requests the parity run and the goldens are made of, and how to play them natively or in a browser.

Stdlib only: generate.py imports this in the pinned ssdiff's venv, the tests in the dev venv.
A case's output is what `runner.run` (or `runner.contrast`) returns, with the report's HTML
replaced by its data object.
"""

from __future__ import annotations

import csv
import functools
import http.server
import json
import math
import random
import re
import threading
from pathlib import Path

# The 48-key test pack has these words ("duck" is masked); the outcome words come first.
GOLDEN_WORDS = ["dog", "dogs", "cat", "blue", "green", "people", "like", "swim", "duck", "never", "happens", "they"]
REFERENCE_WORDS = GOLDEN_WORDS + [
    "house", "money", "work", "happy", "sad", "friend", "family", "city", "water", "food", "music", "school",
    "car", "tree", "love", "good", "bad", "big", "small", "old", "young", "fast", "slow", "night", "morning",
]
TEXTS = ["response", "note"]

FULL = {"full_doc": True, "lexicon": []}
LEXICON = {"full_doc": False, "lexicon": ["dog", "dogs", "cat"]}
OPTIONS = {"window": 3, "sif_a": 1e-3, "random_state": 2137}

# One per fit kind, on the test pack.
GOLDEN = [
    {"name": "pls", "kind": "pls", "outcomes": ["y"], "formula": "age", "concepts": {"response": LEXICON}},
    # The documents span 11 of the pack's 16 dimensions; a k past that fits noise.
    {"name": "regression", "kind": "regression", "outcomes": ["y"], "formula": "ssd(response)",
     "options": {"fixed_k": 6}},
    {"name": "multipls", "kind": "multipls", "outcomes": ["y", "y2"]},
    {"name": "groups", "kind": "groups", "outcomes": ["group"]},
]

# On the real pack. The documents span at most 36 dimensions (37 words), so the PCA sweep stops at 30.
REFERENCE = [
    {"name": "pls_full", "kind": "pls", "outcomes": ["y"]},
    {"name": "pls_lexicon_covariate", "kind": "pls", "outcomes": ["y"], "formula": "age",
     "concepts": {"response": LEXICON}},
    {"name": "pls_k2_gradients3", "kind": "pls", "outcomes": ["y"], "options": {"k": 2, "ssd_gradients": 3}},
    {"name": "pls_window5_sif", "kind": "pls", "outcomes": ["y"], "options": {"window": 5, "sif_a": 1e-2}},
    {"name": "regression", "kind": "regression", "outcomes": ["y"], "formula": "ssd(response)",
     "options": {"k_max": 30}},
    {"name": "regression_fixed_k", "kind": "regression", "outcomes": ["y"], "formula": "age + ssd(response)",
     "concepts": {"response": LEXICON}, "options": {"fixed_k": 10}},
    {"name": "regression_two_texts", "kind": "regression", "outcomes": ["y"],
     "formula": "age + group*ssd(response) + ssd(note)", "options": {"k_max": 30}},
    {"name": "multipls", "kind": "multipls", "outcomes": ["y", "y2"]},
    {"name": "multipls_rotate_outcomes", "kind": "multipls", "outcomes": ["y", "y2"],
     "options": {"rotate": "outcomes"}},
    {"name": "groups", "kind": "groups", "outcomes": ["group"]},
    {"name": "groups_median_split", "kind": "groups", "outcomes": ["y"], "options": {"median_split": True}},
    {"name": "contrast", "contrast": "multipls"},
]

# Pack vectors are float32 (eps 1.2e-7) and the wasm and x86-64 builds sum them in different
# orders: values differ by up to ~3e-7. The sweep's z-scores divide that by their spread across K
# (~0.2), so ATOL is 5x the z-score noise (~1.5e-6); RTOL covers the large values (F, norms).
RTOL = 1e-5
ATOL = 1e-5
# These report tables rank rows by float32 cosines: rows within ~1e-7 of each other swap places
# (and words change cluster) between the two builds. The goldens leave them out, since the test
# pack's few words make such ties common. The reference outputs keep the snippets as unordered
# rows and the clusters without their top snippet; only cluster_words is left out.
UNSTABLE_TABLES = ("snippets", "cluster_snippets", "clusters", "cluster_words")


def survey_csv(path: Path, words: list[str], n: int = 120, seed: int = 7) -> None:
    """A survey whose y follows words[0:3] and y2 words[3:5]; every 40th text, from row 7, is empty.
    Seeded stdlib random: its stream does not change between Python versions."""
    rng = random.Random(seed)
    with open(path, "w", newline="", encoding="utf-8") as f:
        w = csv.writer(f)
        w.writerow(["response", "note", "y", "y2", "group", "age"])
        for i in range(n):
            text = rng.choices(words, k=rng.randint(4, 12))
            y = text.count(words[0]) + text.count(words[1]) - text.count(words[2]) + rng.gauss(0, 1)
            y2 = text.count(words[3]) - text.count(words[4]) + rng.gauss(0, 1)
            note = rng.choices(words, k=rng.randint(3, 8))
            w.writerow(["" if i % 40 == 7 else " ".join(text), " ".join(note), f"{y:.4f}", f"{y2:.4f}",
                        "ab"[i % 2], str(18 + i % 40)])


def _drop_column(table: dict, name: str) -> None:
    i = table["columns"].index(name)
    del table["columns"][i]
    for row in table["rows"]:
        del row[i]


def _output(result: dict, reference: bool) -> dict:
    found = re.search(r'<script type="application/json" id="ssd-data">(.*?)</script>', result.pop("html"), re.S)
    page = json.loads(found.group(1))
    del page["created"]
    for unit in page["units"]:
        tables = unit["tables"]
        for name in UNSTABLE_TABLES if not reference else ("cluster_words",):
            tables.pop(name, None)
        if not reference:
            continue
        if "clusters" in tables:
            _drop_column(tables["clusters"], "top_snippet")
        for name in ("snippets", "cluster_snippets"):
            if name in tables:
                # snippet_id is the rank; rows sort by their non-float cells, which ties leave alone.
                _drop_column(tables[name], "snippet_id")
                tables[name]["rows"].sort(key=lambda row: json.dumps([v for v in row if not isinstance(v, float)]))
    return result | {"page": page}


def play(call, cases: list[dict], reference: bool = False) -> dict[str, dict]:
    """Plays `cases` through `call(name, *args)` on the files "survey.csv" and "pack.wordpack";
    `reference` keeps more of the report (see UNSTABLE_TABLES)."""
    call("load_table", {"$file": "survey.csv"}, "survey.csv")
    for column in TEXTS:
        call("check_text", column)
    call("open_pack", {"$file": "pack.wordpack"})
    for column in TEXTS:
        call("tokenize", column)
    out = {}
    for case in cases:
        if "contrast" in case:
            g1, g2 = out[case["contrast"]]["gradients"][:2]
            result = call("contrast", g1["vector"], g2["vector"], [g1["label"], g2["label"]])
        else:
            concepts = {column: FULL for column in TEXTS} | case.get("concepts", {})
            result = call("run", case["kind"], case["outcomes"], case.get("formula", ""), "response", concepts,
                          OPTIONS | case.get("options", {}))
        out[case["name"]] = _output(result, reference)
    return out


def native(runner, files: dict[str, Path]):
    """`call` for play() on runner.py imported in this process; `files` maps the file names to paths."""
    def call(name, *args):
        args = [str(files[a["$file"]]) if isinstance(a, dict) and "$file" in a else a for a in args]
        return json.loads(runner.dispatch(name, json.dumps(args), None))
    return call


class _Handler(http.server.SimpleHTTPRequestHandler):
    files: dict[str, Path] = {}

    def translate_path(self, path):
        name = path.split("?", 1)[0].removeprefix("/files/")
        if path.startswith("/files/") and name in self.files:
            return str(self.files[name])
        return super().translate_path(path)

    def log_message(self, *args):
        pass


def serve(site: Path, files: dict[str, Path]) -> http.server.ThreadingHTTPServer:
    """An HTTP server on 127.0.0.1 for `site`, with each of `files` under /files/<name>; call .shutdown() at the end."""
    handler = type("Handler", (_Handler,), {"files": files})
    server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), functools.partial(handler, directory=site))
    threading.Thread(target=server.serve_forever, daemon=True).start()
    return server


def browser(page, server, files: list[str]):
    """`call` for play() on a worker of the site `server` serves, as the app makes calls (js/python.js)."""
    base = f"http://127.0.0.1:{server.server_port}"
    # Any page of the site's origin: index.html would start the app's own worker as well.
    page.goto(f"{base}/wheels/manifest.json")
    page.evaluate("""async (names) => {
        const { Python } = await import("/js/python.js");
        window.files = {};
        for (const name of names) window.files[name] = new File([await (await fetch(`/files/${name}`)).blob()], name);
        window.py = new Python();
    }""", files)

    def call(name, *args):
        return page.evaluate("""([name, args]) => window.py.call(name, args, { files: window.files })
            .catch((e) => { throw new Error(e.traceback || e.message); })""", [name, list(args)])
    return call


def compare(expected, got, path: str = "") -> list[str]:
    """Where `got` differs from `expected`: numbers within RTOL/ATOL, everything else exactly."""
    if isinstance(expected, dict) and isinstance(got, dict):
        if expected.keys() != got.keys():
            return [f"{path}: keys {sorted(expected)} != {sorted(got)}"]
        return [d for k in expected for d in compare(expected[k], got[k], f"{path}.{k}")]
    if isinstance(expected, list) and isinstance(got, list):
        if len(expected) != len(got):
            return [f"{path}: length {len(expected)} != {len(got)}"]
        return [d for i, (e, g) in enumerate(zip(expected, got)) for d in compare(e, g, f"{path}[{i}]")]
    numbers = all(isinstance(v, (int, float)) and not isinstance(v, bool) for v in (expected, got))
    if numbers and math.isclose(expected, got, rel_tol=RTOL, abs_tol=ATOL):
        return []
    return [] if expected == got else [f"{path}: {expected!r} != {got!r}"]
