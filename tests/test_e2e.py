"""The whole app in a headless browser: load a CSV, download and open a pack, tokenize, run each analysis;
a second text column, a regression on both texts with an interaction, and a contrast of two of its gradients;
then a second data tab with its own worker, a run in it while the first tab is used, and closing the first.
Last, the golden PLS case run in a worker against tests/goldens/.

The wordpack host is replaced by the fixture pack (48 words), served
under the English pack's name. Pyodide itself comes from jsDelivr, so this
test needs the network.
"""

import csv
import hashlib
import json
import sys
import zipfile
from pathlib import Path

import numpy as np
import pytest

playwright = pytest.importorskip("playwright.sync_api")

ROOT = Path(__file__).resolve().parents[1]
SITE = ROOT / "site"
PACK = ROOT / "tests" / "fixtures" / "test.wordpack"
GOLDENS = ROOT / "tests" / "goldens"
sys.path.insert(0, str(ROOT / "parity"))
import cases  # noqa: E402
HOST = "https://resources.s-on.pl/wordpacks"
WORDS = ["dog", "dogs", "cat", "blue", "green", "people", "like", "swim", "duck", "never", "happens", "they"]
SLOW = 180_000  # ms: the first Python start downloads Pyodide

# Firefox under load can take seconds for a step the first browser does at once.
playwright.expect.set_options(timeout=SLOW)

pytestmark = pytest.mark.skipif(
    not (SITE / "wheels" / "manifest.json").exists(), reason="run build.py first: site/wheels/ is missing"
)


@pytest.fixture(scope="module")
def server(tmp_path_factory):
    survey = tmp_path_factory.mktemp("golden") / "survey.csv"
    cases.survey_csv(survey, cases.GOLDEN_WORDS)
    server = cases.serve(SITE, {"survey.csv": survey, "pack.wordpack": PACK})
    yield server
    server.shutdown()


@pytest.fixture(scope="module")
def site_url(server):
    return f"http://127.0.0.1:{server.server_port}/index.html"


@pytest.fixture(scope="module")
def data_file(tmp_path_factory):
    rng = np.random.default_rng(3)
    path = tmp_path_factory.mktemp("data") / "survey.csv"
    with open(path, "w", newline="", encoding="utf-8") as f:
        w = csv.writer(f)
        w.writerow(["response", "y", "y2", "group", "age", "note"])
        for i in range(240):
            words = list(rng.choice(WORDS, size=rng.integers(4, 10)))
            dogs = sum(word.startswith("dog") for word in words)
            y = dogs + rng.normal(0, 0.5)
            w.writerow([
                "" if i % 60 == 7 else " ".join(words),
                f"{y:.3f}",
                f"{y + rng.normal(0, 1):.3f}",
                ["north", "south", "east"][i % 3],
                str(20 + i % 40),
                " ".join(rng.choice(WORDS, size=rng.integers(2, 4))),
            ])
    return path


def _route_host(context):
    """Serves the fixture pack; the first download gets one wrong byte, so the size and SHA-256 check must retry.
    Returns the list of pack requests."""
    body = PACK.read_bytes()
    pack_requests = []
    index = {
        "index_version": 1,
        "packs": {"en-glove2024-dolma": {"language": "en", "description": "fixture", "license": "PDDL-1.0", "versions": {
            "1": {"file": "en-glove2024-dolma-1.wordpack", "size": len(body),
                  "sha256": hashlib.sha256(body).hexdigest(), "format_version": 1},
        }}},
    }
    headers = {"access-control-allow-origin": "*"}

    def handle(route):
        if route.request.url.endswith("/index.json"):
            route.fulfill(body=json.dumps(index), content_type="application/json", headers=headers)
        elif route.request.url.endswith("/en-glove2024-dolma-1.wordpack"):
            pack_requests.append(route.request.url)
            # Same size, last byte flipped: only the SHA-256 can tell.
            served = body if len(pack_requests) > 1 else body[:-1] + bytes([body[-1] ^ 1])
            route.fulfill(body=served, content_type="application/octet-stream", headers=headers)
        else:
            route.fulfill(status=404, headers=headers)

    context.route(f"{HOST}/**", handle)
    return pack_requests


def _group(page, n):
    return page.locator("#tab-strip .tab-group").nth(n)


def _outcome(dialog):
    """The outcome dropdown (PLS, Regression, Groups); the Text dropdown is the other select."""
    return dialog.locator("select.an-select:not(.an-text)").first


def _start_run(page, kind, setup):
    """Open the analysis dialog, pick the type, let `setup` fill it, and press Run."""
    page.get_by_role("button", name="Run analysis ▸").click()
    dialog = page.locator("dialog.dlg[open]")
    dialog.locator(f".an-type[data-key='{kind}']").click()
    setup(dialog)
    run = dialog.get_by_role("button", name="Run", exact=True)
    playwright.expect(run).to_be_enabled()
    run.click()
    playwright.expect(dialog).to_have_count(0)


def _run(page, kind, setup, title):
    """Run in the first data tab; its result tab opens at once. Returns the report's HTML and goes back to the data."""
    _start_run(page, kind, setup)
    playwright.expect(_group(page, 0).locator(".tab.result.on .tab-name")).to_have_text(title, timeout=SLOW)
    frame = page.locator("#sheet .pane:not(.off) iframe")
    playwright.expect(frame).to_be_visible()
    html = frame.get_attribute("srcdoc")
    _group(page, 0).locator(".tab.data .tab-main").click()
    return html


@pytest.mark.parametrize("browser_name", ["chromium", "firefox"])
def test_app(browser_name, site_url, data_file, tmp_path):
    with playwright.sync_playwright() as p:
        browser = getattr(p, browser_name).launch()
        context = browser.new_context()
        pack_requests = _route_host(context)
        page = context.new_page()
        errors = []
        page.on("pageerror", lambda e: errors.append(str(e)))
        workers = []
        page.on("worker", lambda w: workers.append(w))
        page.goto(site_url)

        page.locator("#main-toolbar input[type=file]").set_input_files(str(data_file))
        playwright.expect(page.locator("#status")).to_contain_text("240 rows", timeout=SLOW)
        playwright.expect(page.locator("#status")).to_contain_text("4 empty texts")

        language = page.locator("#tab-toolbar select:has(option[value='en'])")
        playwright.expect(language).to_be_enabled(timeout=SLOW)
        language.select_option("en")
        page.get_by_role("button", name="Keep in browser data").click()

        page.get_by_role("button", name="Tokenize response").click()
        playwright.expect(page.locator("#status")).to_contain_text("median", timeout=SLOW)
        # The corrupted first download was rejected and fetched again.
        assert len(pack_requests) == 2

        # Full text, PLS
        page.locator("#tab-toolbar").get_by_role("radio", name="Full text").click()
        html = _run(page, "pls", lambda d: _outcome(d).select_option("y"), "PLS #1")
        assert '"kind": "pls"' in html

        # The toolbar's Export menu saves what the report writes; the report hides its own button.
        _group(page, 0).locator(".tab.result .tab-main").click()
        report = page.frame_locator("#sheet .pane:not(.off) iframe")
        playwright.expect(report.locator("h1")).to_be_visible()
        playwright.expect(report.get_by_role("button", name="Export report")).to_have_count(0)
        page.get_by_role("button", name="Export report ▾").click()
        with page.expect_download() as download:
            page.get_by_role("menuitem", name=".html").click()
        assert download.value.suggested_filename == "ssd_report.html"
        saved = Path(download.value.path()).read_text(encoding="utf-8")
        assert '"kind": "pls"' in saved
        assert "data-embedded" not in saved.split("<head>", 1)[0]
        page.get_by_role("button", name="Export report ▾").click()
        with page.expect_download() as download:
            page.get_by_role("menuitem", name=".docx").click()
        assert download.value.suggested_filename == "ssd_report.docx"
        docx_path = tmp_path / "ssd_report.docx"
        download.value.save_as(docx_path)
        with zipfile.ZipFile(docx_path) as z:
            document = z.read("word/document.xml").decode("utf-8")
        assert report.locator("h1").inner_text() in document and "<w:tbl>" in document
        _group(page, 0).locator(".tab.data .tab-main").click()

        # Lexicon mode from here on
        page.locator("#tab-toolbar").get_by_role("radio", name="Lexicon").click()
        page.get_by_role("button", name="Lexicon…").click()
        lexicon = page.locator("dialog.dlg[open]")
        for word in ("dog", "cat"):
            lexicon.get_by_role("textbox").first.fill(word)
            lexicon.get_by_role("textbox").first.press("Enter")
        playwright.expect(lexicon).to_contain_text("texts", timeout=SLOW)
        lexicon.get_by_role("button", name="Done").click()

        def regression(d):
            _outcome(d).select_option("y")
            d.locator("input.an-formula-text").fill("age")

        html = _run(page, "regression", regression, "Regression #2")
        assert '"kind": "pca_ols"' in html

        html = _run(page, "groups", lambda d: _outcome(d).select_option("group"), "Groups #3")
        assert '"kind": "groups"' in html

        def multipls(d):
            d.get_by_role("checkbox", name="y", exact=True).check()
            d.get_by_role("checkbox", name="y2", exact=True).check()

        html = _run(page, "multipls", multipls, "Many-outcome PLS #4")
        assert '"kind": "multipls"' in html
        status = page.locator("#status")
        playwright.expect(status).to_contain_text("lexicon: 2 words")

        # A second text column, in full text, and a regression on both texts with an interaction.
        page.get_by_role("button", name="Add text column ▾").click()
        page.get_by_role("menuitem", name="note").click()
        page.get_by_role("button", name="Tokenize note").click()
        playwright.expect(status).to_contain_text("note: 0 empty texts · 0 rows with no tokens", timeout=SLOW)
        page.locator("#tab-toolbar").get_by_role("radio", name="Full text").click()

        def two_texts(d):
            _outcome(d).select_option("y")
            d.locator("input.an-formula-text").fill("group*ssd(response) + ssd(note)")
            playwright.expect(d.locator(".an-concepts .an-inline")).to_have_count(2)

        html = _run(page, "regression", two_texts, "Regression #5")
        assert '"key": "groupnorth:ssd(response)"' in html
        assert '"key": "ssd(note)"' in html

        # A contrast of two gradients of that run opens in a tab of its own.
        _group(page, 0).locator(".tab.result .tab-name:text-is('Regression #5')").click()
        page.get_by_role("button", name="Contrast with…").click()
        contrast = page.locator("dialog.dlg[open]")
        contrast.locator("select").nth(1).select_option(label="Regression #5 · ssd(note)")
        contrast.get_by_role("button", name="Run", exact=True).click()
        playwright.expect(contrast).to_have_count(0, timeout=SLOW)
        playwright.expect(_group(page, 0).locator(".tab.result.on .tab-name")).to_have_text("Contrast #6")
        frame = page.locator("#sheet .pane:not(.off) iframe")
        assert '"kind": "contrast"' in frame.get_attribute("srcdoc")
        _group(page, 0).locator(".tab.data .tab-main").click()
        page.locator("#tab-toolbar .text-chip-name", has_text="response").click()
        playwright.expect(status).to_contain_text("lexicon: 2 words")

        # A second data tab: the same file again, in its own worker, with the language picked in the first.
        page.locator("#main-toolbar input[type=file]").set_input_files(str(data_file))
        second = _group(page, 1).locator(".tab.data")
        playwright.expect(second.locator(".tab-name")).to_have_text("survey.csv (2)")
        playwright.expect(status).to_contain_text("240 rows", timeout=SLOW)
        assert len(workers) == 2
        playwright.expect(language).to_have_value("en")
        page.get_by_role("button", name="Tokenize response").click()
        playwright.expect(status).to_contain_text("median", timeout=SLOW)

        # A run in the second tab; meanwhile the first tab is usable and as it was left.
        page.locator("#tab-toolbar").get_by_role("radio", name="Full text").click()

        def long_pls(d):
            _outcome(d).select_option("y")
            d.get_by_role("button", name="More settings").click()
            d.locator(".an-set-lab:text-is('Random splits for the test') + .an-set-ctl input").fill("2000")

        _start_run(page, "pls", long_pls)
        playwright.expect(second.locator(".tab-spin")).to_be_visible()
        _group(page, 0).locator(".tab.data .tab-main").click()
        playwright.expect(status).to_contain_text("lexicon: 2 words")
        assert not page.locator("#tab-toolbar").evaluate("el => el.inert")
        header = page.locator("#sheet .pane:not(.off) .tabulator-col[tabulator-field='c1']")
        header.click()
        playwright.expect(header).to_have_attribute("aria-sort", "ascending")

        # The run ends while the user is elsewhere: its result tab waits in the second group with a dot.
        result = _group(page, 1).locator(".tab.result")
        playwright.expect(result.locator(".tab-name")).to_have_text("PLS #1", timeout=SLOW)
        playwright.expect(result.locator(".tab-dot")).to_be_visible()
        playwright.expect(second.locator(".tab-spin")).to_have_count(0)

        # Closing the first data tab closes its results and ends its worker.
        questions = []

        def answer(dialog):
            questions.append(dialog.message)
            dialog.accept()

        page.on("dialog", answer)
        with workers[0].expect_event("close"):
            _group(page, 0).locator(".tab.data .tab-x").click()
        assert questions == ["Close survey.csv and its 6 results?"]
        playwright.expect(page.locator("#tab-strip .tab-group")).to_have_count(1)
        playwright.expect(page.locator("#tab-strip .tab-name")).to_have_text(["survey.csv (2)", "PLS #1"])

        assert errors == []
        browser.close()

    # Last, so a missing python-docx skips only this check.
    docx = pytest.importorskip("docx")
    docx.Document(docx_path)


def test_browser_matches_the_goldens(server):
    (case,) = [c for c in cases.GOLDEN if c["name"] == "pls"]
    expected = json.loads((GOLDENS / "pls.json").read_text(encoding="utf-8"))
    with playwright.sync_playwright() as p:
        browser = p.chromium.launch()
        got = cases.play(cases.browser(browser.new_page(), server, ["survey.csv", "pack.wordpack"]), [case])["pls"]
        browser.close()
    assert cases.compare(expected, got) == []
