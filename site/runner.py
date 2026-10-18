"""The app's Python side: the loaded table, the text column, the pack and the corpus, and the calls the page makes.

worker.js runs every call through `dispatch` (JSON in, JSON out), except
`hash_update`, which gets its bytes directly. Row numbers are 0-based
positions in the table; column names are the sheet's names.
"""

from __future__ import annotations

import csv
import hashlib
import inspect
import io
import json
import os
import re
import tempfile
from collections import Counter

import numpy as np

from ssdiff import SSD, Corpus, Embeddings
from ssdiff.backends.group import MIN_GROUP_SIZE
from ssdiff.lang_config import WORDPACK_TAGS
from ssdiff.results.page import _clean, _kind, save_page
from ssdiff.wordpack import fetch

_file: str | None = None  # name of the loaded data file
_columns: list[str] = []
_cells: dict[str, list[str]] = {}  # column -> its cells as text, one per row
_numeric: dict[str, bool] = {}
_formula_names: dict[str, str] = {}
_text: str | None = None
_emb = None
_corpus = None
_sha = None

# Plain decimal numbers only: float() would also take "nan", "inf" and "1_000".
_NUMBER = re.compile(r"[+-]?(?:[0-9]+\.?[0-9]*|\.[0-9]+)(?:[eE][+-]?[0-9]+)?")

_FITS = {"pls": "fit_pls", "multipls": "fit_multipls", "regression": "fit_regression", "groups": "fit_groups"}
_SSD_OPTIONS = ("window", "sif_a")

# Reasons a row is left out, in the order they are checked; a row counts under the first one.
_REASONS = ("no_text", "no_lexicon", "missing_outcome", "missing_covariate", "group_too_small")


# ── Reading the data file ─────────────────────────────────────


def _number(cell: str) -> float | None:
    text = cell.strip()
    if not _NUMBER.fullmatch(text):
        return None
    value = float(text)
    return value if np.isfinite(value) else None


def _decode(raw: bytes, notes: list[str]) -> str:
    try:
        return raw.decode("utf-8-sig")
    except UnicodeDecodeError:
        notes.append("Not UTF-8: read as Windows-1252")
        return raw.decode("cp1252", errors="replace")


def _read_csv(path: str, filename: str, notes: list[str]) -> list[list[str]]:
    with open(path, "rb") as f:
        text = _decode(f.read(), notes)
    if filename.lower().endswith(".tsv"):
        delimiter = "\t"
    else:
        try:
            delimiter = csv.Sniffer().sniff(text[: 64 * 1024], delimiters=",;\t").delimiter
        except csv.Error:
            # The Sniffer wants the same number of cells on every line, which short rows break.
            # Then the separator is the candidate the header line has most of ("," when it has none).
            header = text.split("\n", 1)[0]
            delimiter = max(",;\t", key=header.count)
    reader = csv.reader(io.StringIO(text, newline=""), delimiter=delimiter)
    rows = []
    width = None
    for row in reader:
        if width is None:
            width = len(row)
        elif len(row) > width:
            raise ValueError(f"Line {reader.line_num} has {len(row)} cells, but the header has {width}.")
        rows.append(row)
    return rows


def _shown(value) -> str:
    """A workbook cell as the sheet shows it: 3, not 3.0."""
    if isinstance(value, bool):
        return "TRUE" if value else "FALSE"
    if isinstance(value, float):
        return str(int(value)) if value.is_integer() and abs(value) < 1e15 else repr(value)
    return str(value)


def _read_workbook(path: str, notes: list[str]) -> list[list[str]]:
    from python_calamine import CalamineWorkbook

    book = CalamineWorkbook.from_path(path)
    names = book.sheet_names
    if len(names) > 1:
        notes.append(f'Sheet 1 of {len(names)}: "{names[0]}"')
    return [[_shown(v) for v in row] for row in book.get_sheet_by_index(0).to_python()]


def _formula_name(name: str, used: set[str]) -> str:
    """glmm's formula parser takes letters (any script), digits and _, not starting with a digit."""
    base = re.sub(r"\W+", "_", name)
    if base[:1].isdigit():
        base = "_" + base
    out, n = base, 1
    while out in used:
        n += 1
        out = f"{base}_{n}"
    used.add(out)
    return out


def load_table(path, filename):
    global _file, _columns, _cells, _numeric, _formula_names, _text, _corpus
    notes = []
    if filename.lower().endswith((".csv", ".tsv")):
        rows = _read_csv(path, filename, notes)
    else:
        rows = _read_workbook(path, notes)
    if not rows:
        raise ValueError(f"{filename} is empty.")
    header, body = rows[0], [r for r in rows[1:] if any(c.strip() for c in r)]
    width = len(header)

    columns, renamed, seen = [], [], set()
    for i, name in enumerate(header, start=1):
        if not name.strip() or name in seen:
            name = f"column {i}"
            while name in seen or name in header[i:]:
                name += "_"
            renamed.append(name)
        seen.add(name)
        columns.append(name)
    if renamed:
        notes.append("Empty or repeated headers renamed: " + ", ".join(renamed))

    body = [r + [""] * (width - len(r)) for r in body]
    cells = {c: [r[j] for r in body] for j, c in enumerate(columns)}
    numeric = {c: all(_number(v) is not None for v in vals if v.strip()) for c, vals in cells.items()}
    used: set[str] = set()

    _file, _columns, _cells, _numeric = filename, columns, cells, numeric
    _formula_names = {c: _formula_name(c, used) for c in columns}
    _text, _corpus = None, None
    return {"columns": columns, "rows": body, "numeric": [numeric[c] for c in columns], "notes": notes}


def _column(name: str) -> list[str]:
    if name not in _cells:
        raise ValueError(f"No column named {name!r}.")
    return _cells[name]


def _floats(name: str) -> np.ndarray:
    """A column as numbers; empty and non-number cells are NaN."""
    return np.array([np.nan if (v := _number(c)) is None else v for c in _column(name)], dtype=float)


def _labels(name: str) -> list[str | None]:
    return [c if c.strip() else None for c in _column(name)]


def check_text(column):
    global _text, _corpus
    cells = _column(column)
    _text, _corpus = column, None
    return {"empty": [i for i, c in enumerate(cells) if not c.strip()]}


# ── Packs ─────────────────────────────────────────────────────


def languages():
    tags, files = [], set()
    for tag, (file, _message) in WORDPACK_TAGS.items():
        if tag == "default" or file in files:
            continue
        files.add(file)
        tags.append({"tag": tag, "full_name": file.removesuffix(".wordpack")})
    return {"tags": tags, "hosts": fetch.HOSTS, "retries": fetch.RETRIES}


def pack_entry(full_name, index):
    if not isinstance(index, dict) or not isinstance(index.get("packs"), dict):
        raise ValueError("index.json does not have the expected contents")
    entry = fetch.entry(index, full_name)
    return {"file": entry["file"], "size": entry["size"], "sha256": entry["sha256"]}


def hash_start():
    global _sha
    _sha = hashlib.sha256()


def hash_update(chunk):
    # Under Pyodide the chunk is a JsProxy of a Uint8Array.
    _sha.update(chunk if isinstance(chunk, (bytes, bytearray, memoryview)) else chunk.to_bytes())


def hash_done():
    return _sha.hexdigest()


def open_pack(path):
    global _emb, _corpus
    emb = Embeddings.load(path)
    _emb, _corpus = emb, None
    return {"full_name": f"{emb.name}-{emb.version}"}


# ── Tokens and the lexicon ────────────────────────────────────


def tokenize(column):
    global _text, _corpus
    if _emb is None:
        raise ValueError("Open a word pack first.")
    texts = _column(column)
    _text, _corpus = column, Corpus(texts, embeddings=_emb)
    tokens = [len(doc) for doc in _corpus.docs]
    return {
        "tokens": tokens,
        "no_tokens": [i for i, n in enumerate(tokens) if n == 0],
        "median": float(np.median(tokens)) if tokens else 0.0,
    }


def _need_corpus():
    if _corpus is None:
        raise ValueError("Tokenize the text first.")
    return _corpus


def _outcome(column: str) -> tuple[object, str]:
    """y for the lexicon functions: numbers for a numeric column, labels for any other."""
    _column(column)
    if _numeric[column]:
        return _floats(column), "continuous"
    return _labels(column), "categorical"


def word_info(words):
    corpus = _need_corpus()
    texts = {r["token"]: r["freq"] for r in corpus.token_stats(None, words)}
    return [{"word": w, "in_pack": w in _emb, "texts": texts[w]} for w in words]


def suggest_near(words):
    corpus = _need_corpus()
    seeds = [w for w in words if w in _emb]
    if not seeds:
        return []
    found = corpus.suggest_lexicon(None, seeds=seeds, embeddings=_emb)
    return [{"word": s.token, "seed": s.seed, "cos": s.cos, "texts": s.freq} for s in found.suggestions]


def suggest_by(column):
    corpus = _need_corpus()
    y, var_type = _outcome(column)
    found = corpus.suggest_lexicon(y, var_type=var_type)
    return [{"word": s.token, "rank": s.rank, "texts": s.freq} for s in found.suggestions]


def coverage(words, column=None):
    corpus = _need_corpus()
    s = corpus.coverage_summary(None, words)
    out = {k: s[k] for k in ("docs_any", "cov_all", "hits_mean", "hits_median", "types_mean")}
    out["n_none"] = len(corpus.docs) - s["docs_any"]
    if column is None:
        return out | {"var_type": None, "q1": None, "q4": None, "corr_any": None, "tokens": None}
    y, var_type = _outcome(column)
    by = corpus.coverage_summary(y, words, var_type=var_type)
    tokens = []
    for r in corpus.token_stats(y, words, var_type=var_type):
        corr = r["corr"]
        penalty = min(1.0, abs(corr) / 0.30) if corr is not None and np.isfinite(corr) else None
        tokens.append({"token": r["token"], "texts": r["freq"], "cov_bal": r["cov_bal"],
                       "corr": corr, "penalty": penalty, "rank": r["rank"]})
    return out | {"var_type": var_type, "q1": by["q1"], "q4": by["q4"], "corr_any": by["corr_any"], "tokens": tokens}


# ── The analysis dialog ───────────────────────────────────────


def columns():
    return [
        {"name": c, "formula_name": _formula_names[c], "numeric": _numeric[c],
         "n_empty": sum(1 for v in _cells[c] if not v.strip())}
        for c in _columns if c != _text
    ]


def outcome_info(column):
    cells = _column(column)
    others = Counter(c for c in cells if c.strip() and _number(c) is None)
    return {
        "not_numbers": sum(others.values()),
        "top": [[v, n] for v, n in others.most_common(3)],
        "numbers": sum(1 for c in cells if _number(c) is not None),
    }


def formula_columns(formula):
    words = set(re.findall(r"\w+", formula or ""))
    return [_formula_names[c] for c in _columns if c != _text and _formula_names[c] in words]


def _formula_cols(kind: str, formula: str) -> list[str]:
    """Sheet names of the columns the formula uses; Many-outcome PLS and Groups take no formula."""
    if kind not in ("pls", "regression"):
        return []
    used = set(formula_columns(formula))
    return [c for c in _columns if c != _text and _formula_names[c] in used]


def _split(column: str, median_split: bool) -> bool:
    # A column that is not numeric cannot be split at the median.
    return bool(median_split) and _numeric[column]


def _group_keys(column: str) -> list:
    """Each row's group as SSD forms it; None when the row has no group.

    SSD reads y as numbers whenever every label converts with float(), so a
    column of "3", "5" and "NaN" is grouped by value (3 and 3.0 are one group),
    with NaN missing. Any other column is grouped by its text.
    """
    cells = _column(column)
    try:
        values = [float(c) if c.strip() else None for c in cells]
    except ValueError:
        return [c if c.strip() else None for c in cells]
    return [v if v is not None and np.isfinite(v) else None for v in values]


def _has_text(concept: dict) -> np.ndarray:
    """Reasons 1 and 2 per row: 0 when the row has text (and, in Lexicon mode, a lexicon word)."""
    corpus = _need_corpus()
    lexicon = set(concept.get("lexicon") or [])
    reason = np.zeros(len(corpus.docs), dtype=int)
    for i, (cell, doc) in enumerate(zip(_column(_text), corpus.docs)):
        if not cell.strip() or not doc:
            reason[i] = 1
        elif not concept.get("full_doc") and not lexicon.intersection(doc):
            reason[i] = 2
    return reason


def _reasons(kind, outcomes, formula, concept, median_split) -> np.ndarray:
    """Per row: 0 when the analysis uses it, else the number (1-5) of the first reason it is left out."""
    if kind not in _FITS:
        raise ValueError(f"Unknown analysis {kind!r}.")
    reason = _has_text(concept)
    for column in outcomes:
        missing = (np.array([k is None for k in _group_keys(column)], dtype=bool) if kind == "groups"
                   else np.isnan(_floats(column)))
        reason[(reason == 0) & missing] = 3
    for column in _formula_cols(kind, formula):
        reason[(reason == 0) & np.array([not c.strip() for c in _cells[column]], dtype=bool)] = 4
    if kind == "groups" and not _split(outcomes[0], median_split):
        keys = _group_keys(outcomes[0])
        sizes = Counter(k for k, r in zip(keys, reason) if r == 0)
        small = np.array([sizes[k] < MIN_GROUP_SIZE for k in keys], dtype=bool)
        reason[(reason == 0) & small] = 5
    return reason


def row_plan(kind, outcomes, formula, concept, median_split):
    reason = _reasons(kind, outcomes, formula, concept, median_split)
    counts = np.bincount(reason, minlength=len(_REASONS) + 1)
    out = {"total": len(reason), "kept": int(counts[0])}
    out.update({name: int(counts[i + 1]) for i, name in enumerate(_REASONS)})
    return out


def groups(column, median_split, concept):
    rows = [(c, k) for c, k, r in zip(_column(column), _group_keys(column), _has_text(concept))
            if r == 0 and k is not None]
    counted = [c for c, _ in rows]
    labels, sizes = {}, Counter()
    for c, key in rows:
        labels.setdefault(key, c)  # the label is the first cell with that value, as the sheet shows it
        sizes[key] += 1
    if _split(column, median_split):
        # The same split as ssdiff's median_split: ties fill "low" up to half the rows.
        y = np.array([_number(c) for c in counted], dtype=float)
        med = float(np.median(y)) if len(y) else 0.0
        below, tied = int((y < med).sum()), int((y == med).sum())
        low = below + min(tied, max(0, len(y) // 2 - below))
        out = [{"label": "low", "n": low, "kept": True}, {"label": "high", "n": len(y) - low, "kept": True}]
    else:
        out = [{"label": labels[k], "n": sizes[k], "kept": sizes[k] >= MIN_GROUP_SIZE}
               for k in sorted(sizes)]
    return {"groups": out, "n_values": len(sizes), "min_size": MIN_GROUP_SIZE}


def _plain_defaults(fn) -> dict:
    return {
        p.name: p.default for p in inspect.signature(fn).parameters.values()
        if p.kind is p.KEYWORD_ONLY and (p.default is None or isinstance(p.default, (bool, int, float, str)))
    }


def defaults():
    ssd = _plain_defaults(SSD.__init__)
    out = {"ssd": {k: ssd[k] for k in _SSD_OPTIONS}}
    for kind, method in _FITS.items():
        out[kind] = _plain_defaults(getattr(SSD, method))
    return out


def _data_column(column: str):
    """A formula column as glmm takes it: floats with NaN, or strings with None."""
    if _numeric[column]:
        return _floats(column)
    return np.array(_labels(column), dtype=object)


def run(kind, outcomes, formula, concept, options, progress=None):
    def step(name):
        if progress is not None:
            progress(name)

    reason = _reasons(kind, outcomes, formula, concept, options.get("median_split", False))
    out_of_plan = (reason == 3) | (reason == 4)
    text = (formula or "").strip()
    fit_formula = "~ " + text if text and kind in ("pls", "regression") else None
    data = {_formula_names[c]: _data_column(c) for c in _formula_cols(kind, formula)} or None

    if kind == "multipls":
        data = {}
        for column in outcomes:
            values = _floats(column)
            values[out_of_plan] = np.nan
            data[column] = values
        y = list(outcomes)
    elif kind == "groups":
        keys = _group_keys(outcomes[0])
        if all(k is None or isinstance(k, float) for k in keys):
            y = np.array([np.nan if k is None else k for k in keys], dtype=float)
            y[out_of_plan] = np.nan
        else:
            y = [None if out else k for k, out in zip(keys, out_of_plan)]
    else:
        y = _floats(outcomes[0])
        y[out_of_plan] = np.nan

    step("vectors")
    ssd_args = {k: options[k] for k in _SSD_OPTIONS if options.get(k) is not None}
    full_doc = bool(concept.get("full_doc"))
    model = SSD(_emb, _need_corpus(), y, None if full_doc else list(concept.get("lexicon") or []),
                use_full_doc=full_doc, data=data, **ssd_args)

    step("fit")
    fit = getattr(model, _FITS[kind])
    accepted = inspect.signature(fit).parameters
    fit_args = {
        k: v for k, v in options.items()
        if k in accepted and k not in _SSD_OPTIONS and (v is not None or k == "rotate")
    }
    if "median_split" in fit_args:
        fit_args["median_split"] = _split(outcomes[0], fit_args["median_split"])
    if fit_formula is not None:
        fit_args["formula"] = fit_formula
    result = fit(**fit_args)

    step("results")
    with tempfile.TemporaryDirectory() as tmp:
        path = os.path.join(tmp, "report.html")
        save_page(result, path, title=_file, dataset={"file": _file, "rows": len(reason)})
        with open(path, encoding="utf-8") as f:
            html = f.read()
    return {"html": html, "kind": _kind(result)}


# ── Entry point for worker.js ─────────────────────────────────


def dispatch(name, args_json, progress):
    fn = globals().get(name)
    if name.startswith("_") or name == "dispatch" or not inspect.isfunction(fn) or fn.__module__ != __name__:
        raise ValueError(f"No runner call named {name!r}.")
    args = json.loads(args_json)
    value = fn(*args, progress=progress) if name == "run" else fn(*args)
    return json.dumps(_clean(value), allow_nan=False)
