"""runner.py under native Python, on the fixture pack and a CSV made from its keys."""

import csv
import importlib.util
import json
import sys
from pathlib import Path

import numpy as np
import pytest

ROOT = Path(__file__).resolve().parents[1]
PACK = ROOT / "tests" / "fixtures" / "fixture.wordpack"

N = 200
EMPTY_TEXT = [3, 50, 97, 140, 199]
NA_SCORE = [10, 11, 12]  # "n/a" in score
NO_AGE = [20, 21]  # empty age
SMALL_GROUP = list(range(150, 155))  # group "d": fewer than 20 rows
WORDS = ["dog", "dogs", "cat", "blue", "green", "people", "like", "swim", "duck", "never", "happens", "they"]


@pytest.fixture(scope="module")
def runner():
    # No __pycache__ inside site/, the folder that is deployed.
    sys.dont_write_bytecode = True
    # The ssdiff wheel the site ships, not the installed one (a pure-Python wheel imports from the zip).
    # Works only while no test module imports ssdiff before this fixture runs.
    manifest = ROOT / "site" / "wheels" / "manifest.json"
    if manifest.exists():
        sys.path.insert(0, str(manifest.parent / json.loads(manifest.read_text())["ssdiff"]))
    spec = importlib.util.spec_from_file_location("runner", ROOT / "site" / "runner.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


@pytest.fixture(scope="module")
def table(runner, tmp_path_factory):
    """The CSV loaded, its two text columns checked, the pack open and both texts tokenized."""
    rng = np.random.default_rng(7)
    path = tmp_path_factory.mktemp("data") / "survey.csv"
    with open(path, "w", newline="", encoding="utf-8") as f:
        w = csv.writer(f)
        w.writerow(["response", "y1", "y2 (1-5)", "group", "age", "score", "note", "ssd"])
        for i in range(N):
            words = list(rng.choice(WORDS, size=rng.integers(4, 10)))
            text = "" if i in EMPTY_TEXT else " ".join(words)
            note = " ".join(rng.choice(WORDS, size=rng.integers(3, 8)))
            y1 = words.count("dog") + words.count("dogs") - words.count("cat") + rng.normal()
            y2 = words.count("blue") - words.count("green") + rng.normal()
            group = "d" if i in SMALL_GROUP else "abc"[i % 3]
            age = "" if i in NO_AGE else str(int(rng.integers(18, 70)))
            score = "n/a" if i in NA_SCORE else f"{y1 + rng.normal():.3f}"
            w.writerow([text, f"{y1:.4f}", f"{y2:.4f}", group, age, score, note, str(i % 7)])

    loaded = runner.load_table(str(path), "survey.csv")
    assert loaded["columns"] == ["response", "y1", "y2 (1-5)", "group", "age", "score", "note", "ssd"]
    assert loaded["numeric"] == [False, True, True, False, True, False, False, True]
    assert loaded["n_rows"] == N and all(len(c) == N for c in loaded["cells"]) and loaded["notes"] == []
    assert runner.check_text("response") == {"empty": EMPTY_TEXT}
    assert runner.check_text("note") == {"empty": []}
    assert runner.open_pack(str(PACK)) == {"full_name": "en-fixture-1"}
    tokens = runner.tokenize("response")
    assert len(tokens["tokens"]) == N
    assert tokens["no_tokens"] == EMPTY_TEXT
    assert tokens["median"] > 0
    runner.tokenize("note")
    return loaded


FULL = {"full_doc": True, "lexicon": []}
LEXICON = {"full_doc": False, "lexicon": ["dog", "dogs", "cat"]}
CONCEPTS = {"response": FULL, "note": FULL}
OPTIONS = {"window": 3, "sif_a": 1e-3, "rotate": "words", "family": "gaussian", "link": None,
           "fixed_k": None, "median_split": False, "random_state": 2137}


def test_row_plan_counts_each_row_under_its_first_reason(runner, table):
    plan = runner.row_plan("regression", ["score"], "age + ssd(response)", None, CONCEPTS, False)
    assert plan == {"problem": None, "total": N, "kept": N - 5 - 3 - 2,
                    "texts": [{"column": "response", "no_text": 5, "no_lexicon": 0}],
                    "missing_outcome": 3, "missing_covariate": 2, "group_too_small": 0}

    plan = runner.row_plan("groups", ["group"], "", "response", CONCEPTS, False)
    assert plan["group_too_small"] == len(SMALL_GROUP)
    assert plan["kept"] == N - 5 - len(SMALL_GROUP)
    small = [g for g in runner.groups("group", False, "response", FULL)["groups"] if not g["kept"]]
    assert small == [{"label": "d", "n": 5, "kept": False}]
    halves = runner.groups("y1", True, "response", FULL)["groups"]
    assert [g["label"] for g in halves] == ["low", "high"] and sum(g["n"] for g in halves) == N - 5


def test_row_plan_names_what_stops_a_regression(runner, table):
    # Two tokenized texts: the formula has to say which ones it uses.
    assert runner.row_plan("regression", ["score"], "age", None, CONCEPTS, False)["problem"] is not None
    assert "y1 is not a text column" in runner.row_plan("regression", ["score"], "ssd(y1)", None, CONCEPTS, False)["problem"]
    plan = runner.row_plan("regression", ["score"], "ssd(note) + ssd(response)", None,
                           {"response": LEXICON, "note": FULL}, False)
    assert [t["column"] for t in plan["texts"]] == ["note", "response"]
    assert plan["texts"][1]["no_lexicon"] > 0

    # With one text column, a formula without a text term gets + ssd(<that column>).
    runner.remove_text("note")
    try:
        plan = runner.row_plan("regression", ["score"], "age", None, CONCEPTS, False)
        assert plan["problem"] is None and [t["column"] for t in plan["texts"]] == ["response"]
    finally:
        runner.check_text("note")
        runner.tokenize("note")


@pytest.mark.parametrize("kind, outcomes, formula, text, concept, page_kind, labels", [
    ("pls", ["y1"], "age", "response", LEXICON, "pls", ["β"]),
    ("regression", ["score"], "ssd(response)", None, FULL, "pca_ols", ["ssd(response)"]),
    ("multipls", ["y1", "y2 (1-5)"], "", "response", FULL, "multipls", None),
    ("groups", ["group"], "", "response", FULL, "groups", ["a vs b", "a vs c", "b vs c"]),
])
def test_run_returns_the_results_page(runner, table, kind, outcomes, formula, text, concept, page_kind, labels):
    steps = []
    out = runner.run(kind, outcomes, formula, text, {"response": concept}, OPTIONS, progress=steps.append)
    assert steps == ["vectors", "fit", "results"]
    assert out["kind"] == page_kind
    assert f'"kind": "{page_kind}"' in out["html"]
    assert '"title": "survey.csv"' in out["html"]
    if labels is not None:
        assert [g["label"] for g in out["gradients"]] == labels
    assert all(len(g["vector"]) == 16 for g in out["gradients"])


def test_run_fits_two_texts_with_an_interaction(runner, table):
    out = runner.run("regression", ["score"], "age + group*ssd(response) + ssd(note)", None, CONCEPTS, OPTIONS)
    assert out["kind"] == "pca_ols"
    labels = [g["label"] for g in out["gradients"]]
    assert labels == ["ssd(response)", "groupb:ssd(response)", "groupc:ssd(response)", "groupd:ssd(response)",
                      "ssd(note)"]
    assert out["html"].count('"key": "groupb:ssd(response)"') == 1


def test_contrast_of_two_gradients(runner, table):
    grads = runner.run("multipls", ["y1", "y2 (1-5)"], "", "response", {"response": FULL}, OPTIONS)["gradients"]
    out = runner.contrast(grads[0]["vector"], grads[1]["vector"], ["dim 1", "dim 2"])
    assert out["kind"] == "contrast"
    assert '"label": "dim 1 \u2212 dim 2"' in out["html"] or '"label": "dim 1 − dim 2"' in out["html"]


def test_dispatch_returns_json(runner, table):
    names = [c["formula_name"] for c in json.loads(runner.dispatch("columns", "[]", None))]
    # Text columns are not offered, and "ssd" is the text term's name in a formula.
    assert names == ["y1", "y2_1_5_", "group", "age", "score", "ssd_2"]
    texts = json.loads(runner.dispatch("texts", "[]", None))
    assert texts == [{"name": "response", "formula_name": "response", "tokenized": True},
                     {"name": "note", "formula_name": "note", "tokenized": True}]
    info = json.loads(runner.dispatch("outcome_info", json.dumps(["score"]), None))
    assert info == {"not_numbers": 3, "top": [["n/a", 3]], "numbers": N - 3}
    cov = json.loads(runner.dispatch("coverage", json.dumps(["response", ["dog", "cat"], "y1"]), None))
    assert cov["var_type"] == "continuous" and len(cov["tokens"]) == 2
    with pytest.raises(ValueError):
        runner.dispatch("_floats", json.dumps(["y1"]), None)


def test_load_table_reads_the_first_sheet_of_a_workbook(runner, tmp_path):
    pytest.importorskip("python_calamine")
    openpyxl = pytest.importorskip("openpyxl")
    book = openpyxl.Workbook()
    sheet = book.active
    sheet.title = "Responses"
    sheet.append(["text", "n"])
    sheet.append(["a dog", 3])
    sheet.append(["a cat", 2.5])
    book.create_sheet("Other")
    path = tmp_path / "book.xlsx"
    book.save(path)
    loaded = runner.load_table(str(path), "book.xlsx")
    assert loaded["cells"] == [["a dog", "a cat"], ["3", "2.5"]]
    assert loaded["numeric"] == [False, True]
    assert loaded["notes"] == ['Sheet 1 of 2: "Responses"']


def test_load_table_reads_a_messy_csv(runner, tmp_path):
    # Semicolons, a short row, an empty and a repeated header, and a Windows-1252 "é".
    path = tmp_path / "messy.csv"
    path.write_bytes(b"text;a;;a\r\ncaf\xe9 au lait;1;2;3\r\nshort;4\r\n")
    loaded = runner.load_table(str(path), "messy.csv")
    assert loaded["columns"] == ["text", "a", "column 3", "column 4"]
    assert loaded["cells"] == [["café au lait", "short"], ["1", "4"], ["2", ""], ["3", ""]]
    assert loaded["notes"] == ["Not UTF-8: read as Windows-1252", "Empty or repeated headers renamed: column 3, column 4"]

    # Decimal commas in all-number columns become points; text keeps its commas.
    path.write_text("tekst;wynik;kody\nlubię psy, bardzo;3,5;1,3\nkoty;4;2\n", encoding="utf-8")
    loaded = runner.load_table(str(path), "messy.csv")
    assert loaded["cells"] == [["lubię psy, bardzo", "koty"], ["3.5", "4"], ["1.3", "2"]]
    assert loaded["numeric"] == [False, True, True]
    assert loaded["notes"] == ["Decimal commas read as decimal points: wynik, kody"]

    path.write_text("a,b\n1,2\n1,2,3\n", encoding="utf-8")
    with pytest.raises(ValueError, match="Line 3 has 3 cells, but the header has 2"):
        runner.load_table(str(path), "messy.csv")
