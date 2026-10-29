"""The browser against the pinned native Python on the real pack; run.py runs this after generate.py.

PARITY_PACK is the real pack's path; parity/out/ holds the native outputs.
"""

import json
import os
from pathlib import Path

import pytest
from playwright.sync_api import sync_playwright  # a plain import: a missing Playwright fails the run

import cases

ROOT = Path(__file__).resolve().parents[1]
OUT = ROOT / "parity" / "out"

pytestmark = pytest.mark.skipif(not os.environ.get("PARITY_PACK") or not OUT.exists(),
                                reason="run parity/run.py: it sets PARITY_PACK and writes parity/out/")


def test_browser_matches_native(tmp_path):
    survey = tmp_path / "survey.csv"
    cases.survey_csv(survey, cases.REFERENCE_WORDS)
    server = cases.serve(ROOT / "site", {"survey.csv": survey, "pack.wordpack": Path(os.environ["PARITY_PACK"])})
    try:
        with sync_playwright() as p:
            browser = p.chromium.launch()
            got = cases.play(cases.browser(browser.new_page(), server, ["survey.csv", "pack.wordpack"]),
                             cases.REFERENCE, reference=True)
            browser.close()
    finally:
        server.shutdown()
    differences = {}
    for name, output in got.items():
        found = cases.compare(json.loads((OUT / f"{name}.json").read_text(encoding="utf-8")), output)
        if found:
            differences[name] = found[:10]
    assert differences == {}
