"""Native results of runner.py requests, run by the pinned ssdiff (run.py calls this in its venv).

    python parity/generate.py [golden] [reference]    (both when none is named)

- golden: the GOLDEN cases on tests/fixtures/test.wordpack, into tests/goldens/, plus versions.json.
- reference: the REFERENCE cases on the real pack (fetched by name), into parity/out/ (not committed).
"""

from __future__ import annotations

import importlib.metadata
import importlib.util
import json
import sys
import tempfile
import tomllib
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))  # run.py runs this with -I, which leaves it out
import cases  # noqa: E402

ROOT = Path(__file__).resolve().parents[1]
PINS = tomllib.loads((ROOT / "parity" / "parity.toml").read_text())
GOLDENS = ROOT / "tests" / "goldens"
OUT = ROOT / "parity" / "out"


def _runner():
    sys.dont_write_bytecode = True  # no __pycache__ in site/, the folder that is deployed
    spec = importlib.util.spec_from_file_location("runner", ROOT / "site" / "runner.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def _write(folder: Path, outputs: dict[str, dict]) -> None:
    folder.mkdir(parents=True, exist_ok=True)
    for name, output in outputs.items():
        (folder / f"{name}.json").write_text(json.dumps(output, ensure_ascii=False) + "\n", encoding="utf-8")
        print(f"{(folder / name).relative_to(ROOT)}.json")


def _play(case_list: list[dict], words: list[str], pack: Path, reference: bool) -> dict[str, dict]:
    with tempfile.TemporaryDirectory() as tmp:
        csv = Path(tmp) / "survey.csv"
        cases.survey_csv(csv, words)
        return cases.play(cases.native(_runner(), {"survey.csv": csv, "pack.wordpack": pack}), case_list,
                          reference)


def main() -> None:
    parts = sys.argv[1:] or ["golden", "reference"]
    if "golden" in parts:
        _write(GOLDENS, _play(cases.GOLDEN, cases.GOLDEN_WORDS, ROOT / "tests" / "fixtures" / "test.wordpack",
                               False))
        versions = {name: importlib.metadata.version(name) for name in ("ssdiff", "plskit", "glmm", "numpy")}
        versions |= {"pack": PINS["pack"], "testpack": PINS["testpack"]}
        (GOLDENS / "versions.json").write_text(json.dumps(versions, indent=2) + "\n")
        print("tests/goldens/versions.json")
    if "reference" in parts:
        from ssdiff.wordpack import fetch

        _write(OUT, _play(cases.REFERENCE, cases.REFERENCE_WORDS, Path(fetch.resolve(PINS["pack"])), True))


if __name__ == "__main__":
    main()
