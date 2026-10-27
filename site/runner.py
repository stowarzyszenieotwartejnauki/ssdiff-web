"""The app's Python side: the loaded table, its text columns, the pack, and the calls the page makes.

worker.js runs every call through `dispatch` (JSON in, JSON out), except
`hash_update`, which gets its bytes directly. Row numbers are 0-based
positions in the table; column names are the sheet's names.
"""

from __future__ import annotations

import codecs
import csv
import hashlib
import inspect
import json
import os
import re
import tempfile
from collections import Counter

import numpy as np

import ssdiff
from ssdiff import SSD, Embeddings
from ssdiff.backends.group import MIN_GROUP_SIZE
from ssdiff.backends.group import median_split as split_at_median
from ssdiff.lang_config import WORDPACK_TAGS
from ssdiff.results import GroupResult, MultiPLSResult, PLSResult, RegressionResult
from ssdiff.results.page import _clean, _kind, _regression_leaves, save_page
from ssdiff.wordpack import fetch

_file: str | None = None  # name of the loaded data file
_columns: list[str] = []
_cells: dict[str, list[str]] = {}  # column -> its cells as text, one per row
_numeric: dict[str, bool] = {}
_formula_names: dict[str, str] = {}
_texts: dict[str, SSD | None] = {}  # text column -> its SSD, None until it is tokenized
_emb = None
_sha = None

# Plain decimal numbers only: float() would also take "nan", "inf" and "1_000".
_NUMBER = re.compile(r"[+-]?(?:[0-9]+\.?[0-9]*|\.[0-9]+)(?:[eE][+-]?[0-9]+)?")
# "3,5" as Polish or German Excel writes it into a CSV.
_DECIMAL_COMMA = re.compile(r"[+-]?[0-9]+,[0-9]+")
# A text term of a regression formula, ssd(<formula name>).
_SSD_TERM = re.compile(r"\bssd\(\s*([^()]*?)\s*\)")

_FITS = {"pls": "fit_pls", "multipls": "fit_multipls", "regression": "fit_regression", "groups": "fit_groups"}
_SSD_OPTIONS = ("window", "sif_a")

# Reasons a row is left out that are not about one text, in the order they are checked after the
# texts' own (no_text, no_lexicon per text); a row counts under the first one.
_OTHER_REASONS = ("missing_outcome", "missing_covariate", "group_too_small")


# ── Reading the data file ─────────────────────────────────────


def _number(cell: str) -> float | None:
    text = cell.strip()
    if not _NUMBER.fullmatch(text):
        return None
    value = float(text)
    return value if np.isfinite(value) else None


def _encoding(path: str) -> str:
    """utf-8-sig when the whole file is UTF-8, else cp1252; checked 1 MB at a time."""
    decoder = codecs.getincrementaldecoder("utf-8")()
    with open(path, "rb") as f:
        try:
            while chunk := f.read(1 << 20):
                decoder.decode(chunk)
            decoder.decode(b"", final=True)
        except UnicodeDecodeError:
            return "cp1252"
    return "utf-8-sig"


def _read_csv(path: str, filename: str, notes: list[str]):
    """The file's rows one at a time. Read from the file, not from one decoded string: the whole
    text plus io.StringIO (4 bytes per character) took about 7x the file size at the peak."""
    encoding = _encoding(path)
    if encoding == "cp1252":
        notes.append("Not UTF-8: read as Windows-1252")
    with open(path, encoding=encoding, errors="replace", newline="") as f:
        if filename.lower().endswith(".tsv"):
            delimiter = "\t"
        else:
            sample = f.read(64 * 1024)
            f.seek(0)
            try:
                delimiter = csv.Sniffer().sniff(sample, delimiters=",;\t").delimiter
            except csv.Error:
                # The Sniffer wants the same number of cells on every line, which short rows break.
                # Then the separator is the candidate the header line has most of ("," when it has none).
                delimiter = max(",;\t", key=sample.split("\n", 1)[0].count)
        reader = csv.reader(f, delimiter=delimiter)
        width = None
        for row in reader:
            if width is None:
                width = len(row)
            elif len(row) > width:
                raise ValueError(f"Line {reader.line_num} has {len(row)} cells, but the header has {width}.")
            yield row


def _decimal_commas(cells: dict[str, list[str]], notes: list[str]) -> None:
    """Turns "3,5" into "3.5" in each column whose cells are all numbers, one at least with a decimal comma.
    A column of multi-select codes ("1,3") is turned too, so the note names the columns."""
    turned = []
    for column, values in cells.items():
        if any(_DECIMAL_COMMA.fullmatch(v.strip()) for v in values) and all(
                not v.strip() or _number(v) is not None or _DECIMAL_COMMA.fullmatch(v.strip()) for v in values):
            values[:] = [v.replace(",", ".") for v in values]
            turned.append(column)
    if turned:
        notes.append("Decimal commas read as decimal points: " + ", ".join(turned))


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
    global _file, _columns, _cells, _numeric, _formula_names, _texts
    notes = []
    delimited = filename.lower().endswith((".csv", ".tsv"))
    rows = iter(_read_csv(path, filename, notes) if delimited else _read_workbook(path, notes))
    header = next(rows, None)
    if header is None:
        raise ValueError(f"{filename} is empty.")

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

    # Straight into columns, keeping no list per row: blank rows are dropped, short rows padded.
    lists = [[] for _ in columns]
    for row in rows:
        if any(c.strip() for c in row):
            for j, values in enumerate(lists):
                values.append(row[j] if j < len(row) else "")
    cells = dict(zip(columns, lists))
    if delimited:
        _decimal_commas(cells, notes)
    numeric = {c: all(_number(v) is not None for v in vals if v.strip()) for c, vals in cells.items()}
    # "ssd" names the text term in a formula, so a column called ssd becomes ssd_2. A text column
    # is passed to ssdiff.fit_regression as a keyword named by its formula name, so that function's
    # own parameter names are taken too.
    used: set[str] = {"ssd", *inspect.signature(ssdiff.fit_regression).parameters}

    _file, _columns, _cells, _numeric = filename, columns, cells, numeric
    _formula_names = {c: _formula_name(c, used) for c in columns}
    _texts = {}
    # Column by column: a list per row would be a second copy of the table in Python.
    return {"columns": columns, "cells": lists, "n_rows": len(lists[0]) if lists else 0,
            "numeric": [numeric[c] for c in columns], "notes": notes}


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
    """Makes `column` a text column (kept as it is if it already is one) and lists its empty rows."""
    cells = _column(column)
    _texts.setdefault(column, None)
    return {"empty": [i for i, c in enumerate(cells) if not c.strip()]}


def remove_text(column):
    _texts.pop(column, None)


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
    global _emb
    emb = Embeddings.load(path)
    _emb = emb
    # Tokens came from the old pack: every text column is tokenized again.
    for column in _texts:
        _texts[column] = None
    return {"full_name": f"{emb.name}-{emb.version}"}


# ── Tokens and the lexicon ────────────────────────────────────


def tokenize(column):
    if _emb is None:
        raise ValueError("Open a word pack first.")
    ssd = _texts[column] = SSD(_column(column), embeddings=_emb)
    tokens = [len(doc) for doc in ssd.docs]
    return {
        "tokens": tokens,
        "no_tokens": [i for i, n in enumerate(tokens) if n == 0],
        "median": float(np.median(tokens)) if tokens else 0.0,
    }


def _ssd(column: str) -> SSD:
    ssd = _texts.get(column)
    if ssd is None:
        raise ValueError(f"Tokenize the text column {column} first.")
    return ssd


def _outcome(column: str) -> tuple[object, str]:
    """The outcome for the lexicon functions: numbers for a numeric column, labels for any other."""
    _column(column)
    if _numeric[column]:
        return _floats(column), "continuous"
    return _labels(column), "categorical"


def word_info(column, words):
    ssd = _ssd(column)
    texts = {r["token"]: r["freq"] for r in ssd.token_stats(None, words)}
    return [{"word": w, "in_pack": w in _emb, "texts": texts[w]} for w in words]


def suggest_near(column, words):
    ssd = _ssd(column)
    seeds = [w for w in words if w in _emb]
    if not seeds:
        return []
    found = ssd.suggest_lexicon(None, seeds=seeds)
    return [{"word": s.token, "seed": s.seed, "cos": s.cos, "texts": s.freq} for s in found.suggestions]


def suggest_by(column, outcome):
    ssd = _ssd(column)
    y, var_type = _outcome(outcome)
    found = ssd.suggest_lexicon(y, var_type=var_type)
    return [{"word": s.token, "rank": s.rank, "texts": s.freq} for s in found.suggestions]


def coverage(column, words, outcome=None):
    ssd = _ssd(column)
    s = ssd.coverage_summary(None, words)
    out = {k: s[k] for k in ("docs_any", "cov_all", "hits_mean", "hits_median", "types_mean")}
    out["n_none"] = len(ssd.docs) - s["docs_any"]
    if outcome is None:
        return out | {"var_type": None, "q1": None, "q4": None, "corr_any": None, "tokens": None}
    y, var_type = _outcome(outcome)
    by = ssd.coverage_summary(y, words, var_type=var_type)
    tokens = []
    for r in ssd.token_stats(y, words, var_type=var_type):
        corr = r["corr"]
        penalty = min(1.0, abs(corr) / 0.30) if corr is not None and np.isfinite(corr) else None
        tokens.append({"token": r["token"], "texts": r["freq"], "cov_bal": r["cov_bal"],
                       "corr": corr, "penalty": penalty, "rank": r["rank"]})
    return out | {"var_type": var_type, "q1": by["q1"], "q4": by["q4"], "corr_any": by["corr_any"], "tokens": tokens}


# ── The analysis dialog ───────────────────────────────────────


def columns():
    """The columns an analysis can take as outcome or covariate: every one that is not a text column."""
    return [
        {"name": c, "formula_name": _formula_names[c], "numeric": _numeric[c],
         "n_empty": sum(1 for v in _cells[c] if not v.strip())}
        for c in _columns if c not in _texts
    ]


def texts():
    return [{"name": c, "formula_name": _formula_names[c], "tokenized": _texts[c] is not None}
            for c in _columns if c in _texts]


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
    return [_formula_names[c] for c in _columns if c not in _texts and _formula_names[c] in words]


def _formula_cols(kind: str, formula: str) -> list[str]:
    """Sheet names of the columns the formula uses; Many-outcome PLS and Groups take no formula."""
    if kind not in ("pls", "regression"):
        return []
    used = set(formula_columns(formula))
    return [c for c in _columns if c not in _texts and _formula_names[c] in used]


def _run_texts(kind: str, formula: str, text: str | None) -> tuple[list[str], str, str | None]:
    """The text columns a run uses, its formula's right side, and why it cannot run (None when it can).

    A regression takes its texts from the formula's ssd(<name>) terms. A formula without one gets
    `+ ssd(<name>)` when exactly one text column is tokenized, as ssdiff appends `+ ssd()` for one text.
    """
    rhs = (formula or "").strip()
    if kind != "regression":
        if text not in _texts:
            return [], rhs, "Pick a text column."
        if _texts[text] is None:
            return [], rhs, f"Tokenize {text} first."
        return [text], rhs, None
    names = list(dict.fromkeys(_SSD_TERM.findall(rhs)))
    if not names:
        tokenized = [c for c in _columns if _texts.get(c) is not None]
        if len(tokenized) != 1:
            return [], rhs, "Put the texts in the formula: ssd(<text column>)."
        term = f"ssd({_formula_names[tokenized[0]]})"
        return tokenized, f"{rhs} + {term}" if rhs else term, None
    by_name = {_formula_names[c]: c for c in _texts}
    used = []
    for name in names:
        column = by_name.get(name)
        if column is None:
            return [], rhs, (f"ssd({name}): {name} is not a text column." if name
                             else "ssd() needs a text column: ssd(<text column>).")
        if _texts[column] is None:
            return [], rhs, f"Tokenize {column} first."
        used.append(column)
    return used, rhs, None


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


def _has_text(column: str, concept: dict) -> np.ndarray:
    """Per row of one text column: 0 when it has text (and, in Lexicon mode, a lexicon word), 1 when no text, 2 when no lexicon word."""
    docs = _ssd(column).docs
    lexicon = set(concept.get("lexicon") or [])
    reason = np.zeros(len(docs), dtype=int)
    for i, (cell, doc) in enumerate(zip(_column(column), docs)):
        if not cell.strip() or not doc:
            reason[i] = 1
        elif not concept.get("full_doc") and not lexicon.intersection(doc):
            reason[i] = 2
    return reason


def _plan(kind, outcomes, formula, text, concepts, median_split) -> dict:
    """Which rows a run uses and why the others are left out.

    `reason` holds, per row, 0 when the run uses it, else 1 + the index in `names` of the first
    reason it is left out. `names` lists ("no_text", column) and ("no_lexicon", column) for each
    text of the run, then (reason, None) for _OTHER_REASONS.
    """
    if kind not in _FITS:
        raise ValueError(f"Unknown analysis {kind!r}.")
    used, rhs, problem = _run_texts(kind, formula, text)
    plan = {"texts": used, "rhs": rhs, "problem": problem}
    if problem is not None:
        return plan
    names = [(r, c) for c in used for r in ("no_text", "no_lexicon")] + [(r, None) for r in _OTHER_REASONS]
    code = {name: i + 1 for i, name in enumerate(names)}
    reason = np.zeros(len(_cells[_columns[0]]), dtype=int)
    for column in used:
        has = _has_text(column, concepts[column])
        reason[(reason == 0) & (has == 1)] = code[("no_text", column)]
        reason[(reason == 0) & (has == 2)] = code[("no_lexicon", column)]
    for column in outcomes:
        missing = (np.array([k is None for k in _group_keys(column)], dtype=bool) if kind == "groups"
                   else np.isnan(_floats(column)))
        reason[(reason == 0) & missing] = code[("missing_outcome", None)]
    for column in _formula_cols(kind, rhs):
        empty = np.array([not c.strip() for c in _cells[column]], dtype=bool)
        reason[(reason == 0) & empty] = code[("missing_covariate", None)]
    if kind == "groups" and not _split(outcomes[0], median_split):
        keys = _group_keys(outcomes[0])
        sizes = Counter(k for k, r in zip(keys, reason) if r == 0)
        small = np.array([sizes[k] < MIN_GROUP_SIZE for k in keys], dtype=bool)
        reason[(reason == 0) & small] = code[("group_too_small", None)]
    plan.update(reason=reason, names=names, code=code)
    return plan


def row_plan(kind, outcomes, formula, text, concepts, median_split):
    plan = _plan(kind, outcomes, formula, text, concepts, median_split)
    if plan["problem"] is not None:
        return {"problem": plan["problem"]}
    reason, names = plan["reason"], plan["names"]
    counts = np.bincount(reason, minlength=len(names) + 1)
    n = {name: int(counts[i + 1]) for i, name in enumerate(names)}
    out = {"problem": None, "total": len(reason), "kept": int(counts[0]),
           "texts": [{"column": c, "no_text": n[("no_text", c)], "no_lexicon": n[("no_lexicon", c)]}
                     for c in plan["texts"]]}
    out.update({r: n[(r, None)] for r in _OTHER_REASONS})
    return out


def groups(column, median_split, text, concept):
    rows = [(c, k) for c, k, r in zip(_column(column), _group_keys(column), _has_text(text, concept))
            if r == 0 and k is not None]
    counted = [c for c, _ in rows]
    labels, sizes = {}, Counter()
    for c, key in rows:
        labels.setdefault(key, c)  # the label is the first cell with that value, as the sheet shows it
        sizes[key] += 1
    if _split(column, median_split):
        # ssdiff's own split, so its error (every value the same) shows in the dialog, not at Run.
        y = np.array([_number(c) for c in counted], dtype=float)
        labels = split_at_median(y) if len(y) else np.array([], dtype=object)
        out = [{"label": g, "n": (n := int((labels == g).sum())), "kept": n > 0} for g in ("low", "high")]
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


def _gradients(result) -> list[dict]:
    """Each gradient of a result, labelled as the results page labels its unit (mirrors page.py's unit labels)."""
    if isinstance(result, RegressionResult):
        leaves = [(key, leaf) for _, key, leaf in _regression_leaves(result)]
    elif isinstance(result, GroupResult):
        lab = lambda g: str(result.group_labels.get(g, g))  # noqa: E731
        leaves = [(f"{lab(g1)} vs {lab(g2)}", result[(g1, g2)]) for g1, g2 in result.keys()]
    elif isinstance(result, MultiPLSResult):
        leaves = [(result._key_repr(key), result[key]) for key in result.keys()]
    else:
        # PLSResult or PCAOLSResult: the fit's own gradient, then PLS's rotated ones (ssd_gradients >= 2).
        leaves = [(getattr(result, "_term", None) or "β", result)]
        if isinstance(result, PLSResult):
            leaves += [(result._key_repr(key), result[key]) for key in result.keys()]
    return [{"label": label, "vector": np.asarray(leaf.gradient, dtype=float).tolist()} for label, leaf in leaves]


def _page_html(result, dataset: dict) -> str:
    with tempfile.TemporaryDirectory() as tmp:
        path = os.path.join(tmp, "report.html")
        save_page(result, path, title=_file, dataset=dataset)
        with open(path, encoding="utf-8") as f:
            return f.read()


def run(kind, outcomes, formula, text, concepts, options, progress=None):
    def step(name):
        if progress is not None:
            progress(name)

    plan = _plan(kind, outcomes, formula, text, concepts, options.get("median_split", False))
    if plan["problem"] is not None:
        raise ValueError(plan["problem"])
    reason, code, rhs, used = plan["reason"], plan["code"], plan["rhs"], plan["texts"]
    out_of_plan = (reason == code[("missing_outcome", None)]) | (reason == code[("missing_covariate", None)])
    data = {_formula_names[c]: _data_column(c) for c in _formula_cols(kind, rhs)}

    if kind == "multipls":
        data = {}
        for column in outcomes:
            values = _floats(column)
            values[out_of_plan] = np.nan
            data[column] = values
        outcome = list(outcomes)
    elif kind == "groups":
        keys = _group_keys(outcomes[0])
        if all(k is None or isinstance(k, float) for k in keys):
            outcome = np.array([np.nan if k is None else k for k in keys], dtype=float)
            outcome[out_of_plan] = np.nan
        else:
            outcome = [None if out else k for k, out in zip(keys, out_of_plan)]
    else:
        y = _floats(outcomes[0])
        y[out_of_plan] = np.nan
        outcome = y
        if kind == "regression" or rhs:
            # The formula's left side is the outcome, read from data under its formula name.
            name = _formula_names[outcomes[0]]
            data[name] = y
            outcome = f"{name} ~ {rhs}"

    step("vectors")
    ssd_args = {k: options[k] for k in _SSD_OPTIONS if options.get(k) is not None}
    models = {}
    for column in used:
        full_doc = bool(concepts[column].get("full_doc"))
        lexicon = [] if full_doc else list(concepts[column].get("lexicon") or [])
        models[column] = _texts[column].with_lexicon(lexicon, use_full_doc=full_doc, **ssd_args)
        models[column].n_kept  # builds the document vectors in this step

    step("fit")
    if kind == "regression":
        fit = ssdiff.fit_regression
        fixed = {"formula": outcome, "data": data, **{_formula_names[c]: m for c, m in models.items()}}
    else:
        fit = getattr(models[used[0]], _FITS[kind])
        fixed = {"outcome": outcome, "data": data or None}
    accepted = inspect.signature(fit).parameters
    fit_args = {
        k: v for k, v in options.items()
        if k in accepted and k not in _SSD_OPTIONS and (v is not None or k == "rotate")
    }
    if "median_split" in fit_args:
        fit_args["median_split"] = _split(outcomes[0], fit_args["median_split"])
    result = fit(**fixed, **fit_args)

    step("results")
    html = _page_html(result, {"file": _file, "rows": len(reason)})
    return {"html": html, "kind": _kind(result), "gradients": _gradients(result)}


def contrast(g1, g2, labels):
    if _emb is None:
        raise ValueError("Open a word pack first.")
    result = ssdiff.contrast(np.asarray(g1, dtype=float), np.asarray(g2, dtype=float), _emb, labels=tuple(labels))
    return {"html": _page_html(result, {"file": _file}), "kind": _kind(result)}


# ── Entry point for worker.js ─────────────────────────────────


def dispatch(name, args_json, progress):
    fn = globals().get(name)
    if name.startswith("_") or name == "dispatch" or not inspect.isfunction(fn) or fn.__module__ != __name__:
        raise ValueError(f"No runner call named {name!r}.")
    args = json.loads(args_json)
    value = fn(*args, progress=progress) if name == "run" else fn(*args)
    return json.dumps(_clean(value), allow_nan=False)
