# ssdiff-web

[Supervised Semantic Differential](https://github.com/hplisiecki/Supervised-Semantic-Differential)
in the browser. The `ssdiff` package runs in the page under
[Pyodide](https://pyodide.org), so the data never leaves the computer.

`site/` is static files only. Pyodide and Tabulator come from jsDelivr, word
packs from the hosts in `ssdiff.wordpack.fetch.HOSTS`.

## Build

```bash
python build.py
```

This fills `site/wheels/` (not committed) with `ssdiff` from PyPI and the
`plskit` and `glmm` Pyodide wheels from their GitHub releases. The ssdiff
version is the one `parity/parity.toml` pins; plskit and glmm are the versions
that ssdiff resolved natively when the goldens were made
(`tests/goldens/versions.json`).

The wheels are tied to Pyodide's platform tag (`pyemscripten_2026_0`). A
Pyodide release with another tag needs new `plskit` and `glmm` wheels and a
new version in `site/worker.js`.

## Run

```bash
python -m http.server -d site 8000
```

To deploy, upload `site/` to any static host after running `build.py`.

## Tests

```bash
python -m venv venv && venv/bin/pip install "ssdiff==<parity.toml's ssdiff>" -r requirements-dev.txt
venv/bin/playwright install chromium firefox
venv/bin/python -m pytest tests -v
```

`tests/test_e2e.py` needs `site/wheels/` and network access to jsDelivr. It
also runs one golden case in the browser and compares it with `tests/goldens/`.

## Parity

```bash
venv/bin/python parity/run.py
```

Installs the pinned ssdiff into `~/.cache/ssdiff-parity/web-ssdiff-<version>/`,
writes with it the goldens (test pack) and `parity/out/` (real pack, not
committed), checks `tests/fixtures/test.wordpack` against the published test
pack, runs `build.py`, and runs the same requests in the browser on the real
pack. A changed file under `tests/goldens/` afterwards means Python's results
moved.

## License

GPL-3.0-or-later.

---
**Paweł Lenartowicz** — [Freestyler Scientist](https://freestylerscientist.pl) · [GitHub](https://github.com/pawlenartowicz/) · [ORCID](https://orcid.org/0000-0002-6906-7217)
