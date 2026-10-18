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
    spec = importlib.util.spec_from_file_location("runner", ROOT / "site" / "runner.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


@pytest.fixture(scope="module")
def table(runner, tmp_path_factory):
    """The CSV loaded, the text column checked, the pack open and the text tokenized."""
    rng = np.random.default_rng(7)
    path = tmp_path_factory.mktemp("data") / "survey.csv"
    with open(path, "w", newline="", encoding="utf-8") as f:
        w = csv.writer(f)
        w.writerow(["response", "y1", "y2 (1-5)", "group", "age", "score"])
        for i in range(N):
            words = list(rng.choice(WORDS, size=rng.integers(4, 10)))
            text = "" if i in EMPTY_TEXT else " ".join(words)
            y1 = words.count("dog") + words.count("dogs") - words.count("cat") + rng.normal()
            y2 = words.count("blue") - words.count("green") + rng.normal()
            group = "d" if i in SMALL_GROUP else "abc"[i % 3]
            age = "" if i in NO_AGE else str(int(rng.integers(18, 70)))
            score = "n/a" if i in NA_SCORE else f"{y1 + rng.normal():.3f}"
            w.writerow([text, f"{y1:.4f}", f"{y2:.4f}", group, age, score])

    loaded = runner.load_table(str(path), "survey.csv")
    assert loaded["columns"] == ["response", "y1", "y2 (1-5)", "group", "age", "score"]
    assert loaded["numeric"] == [False, True, True, False, True, False]
    assert len(loaded["rows"]) == N and loaded["notes"] == []
    assert runner.check_text("response") == {"empty": EMPTY_TEXT}
    assert runner.open_pack(str(PACK)) == {"full_name": "en-fixture-1"}
    tokens = runner.tokenize("response")
    assert len(tokens["tokens"]) == N
    assert tokens["no_tokens"] == EMPTY_TEXT
    assert tokens["median"] > 0
    return loaded


FULL = {"full_doc": True, "lexicon": []}
LEXICON = {"full_doc": False, "lexicon": ["dog", "dogs", "cat"]}


def test_row_plan_counts_each_row_under_its_first_reason(runner, table):
    plan = runner.row_plan("regression", ["score"], "age", FULL, False)
    assert plan == {"total": N, "kept": N - 5 - 3 - 2, "no_text": 5, "no_lexicon": 0,
                    "missing_outcome": 3, "missing_covariate": 2, "group_too_small": 0}

    plan = runner.row_plan("groups", ["group"], "", FULL, False)
    assert plan["group_too_small"] == len(SMALL_GROUP)
    assert plan["kept"] == N - 5 - len(SMALL_GROUP)
    small = [g for g in runner.groups("group", False, FULL)["groups"] if not g["kept"]]
    assert small == [{"label": "d", "n": 5, "kept": False}]


@pytest.mark.parametrize("kind, outcomes, formula, concept, page_kind", [
    ("pls", ["y1"], "age", LEXICON, "pls"),
    ("regression", ["score"], "", FULL, "pca_ols"),
    ("multipls", ["y1", "y2 (1-5)"], "", FULL, "multipls"),
    ("groups", ["group"], "", FULL, "groups"),
])
def test_run_returns_the_results_page(runner, table, kind, outcomes, formula, concept, page_kind):
    steps = []
    options = {"window": 3, "sif_a": 1e-3, "rotate": "words", "family": "gaussian", "link": None,
               "fixed_k": None, "median_split": False, "random_state": 2137}
    out = runner.run(kind, outcomes, formula, concept, options, progress=steps.append)
    assert steps == ["vectors", "fit", "results"]
    assert out["kind"] == page_kind
    assert f'"kind": "{page_kind}"' in out["html"]
    assert '"title": "survey.csv"' in out["html"]


def test_dispatch_returns_json(runner, table):
    names = [c["formula_name"] for c in json.loads(runner.dispatch("columns", "[]", None))]
    assert names == ["y1", "y2_1_5_", "group", "age", "score"]
    info = json.loads(runner.dispatch("outcome_info", json.dumps(["score"]), None))
    assert info == {"not_numbers": 3, "top": [["n/a", 3]], "numbers": N - 3}
    cov = json.loads(runner.dispatch("coverage", json.dumps([["dog", "cat"], "y1"]), None))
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
    assert loaded["rows"] == [["a dog", "3"], ["a cat", "2.5"]]
    assert loaded["numeric"] == [False, True]
    assert loaded["notes"] == ['Sheet 1 of 2: "Responses"']
