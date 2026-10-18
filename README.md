# ssdiff-web

[Supervised Semantic Differential](https://github.com/hplisiecki/Supervised-Semantic-Differential)
in the browser. Load a data file, pick a text column and an outcome, run SSD,
and get the results page. Nothing is installed and the data never leaves the
computer: the `ssdiff` Python package runs in the page under
[Pyodide](https://pyodide.org) (WebAssembly).

The site is static files only (`site/`). It downloads Pyodide from jsDelivr
and word packs from the wordpack host; everything else comes from the site
itself.

## Build

`site/wheels/` holds the three wheels the app installs in Pyodide. Fill it
with:

```bash
python build.py --glmm <path to glmm-*-pyemscripten_2026_0_wasm32.whl>
```

- `ssdiff` is the newest wheel on PyPI that matches `SSDIFF_VERSION` in
  `build.py` (`3.3.*`).
- `plskit` is downloaded from its GitHub release (`PLSKIT_VERSION` in
  `build.py`).
- `glmm` has no published Pyodide wheel. Build it once with
  `pyodide-build` (Python 3.14.2, Rust 1.93.0 with the
  `wasm32-unknown-emscripten` target):

  ```bash
  python3.14 -m venv pyodide-venv
  pyodide-venv/bin/pip install pyodide-build==0.39.1
  pyodide-venv/bin/pyodide xbuildenv install 314.0.7
  pyodide-venv/bin/pyodide xbuildenv install-emscripten   # prints the emsdk_env.sh path
  source <that emsdk_env.sh>
  export RUSTUP_TOOLCHAIN=1.93.0
  cd <glmm repository>/python && <path>/pyodide-venv/bin/pyodide build -o <out dir>
  ```

The wheels are tied to Pyodide's platform tag (`pyemscripten_2026_0`).
Moving to a Pyodide release with another tag means rebuilding `plskit` and
`glmm` and changing the version in `site/worker.js`.

## Run locally

```bash
python -m http.server -d site 8000
```

and open <http://localhost:8000>.

## Deploy

Any static host works; no special headers are needed. On Cloudflare Pages,
the build output folder is `site/` (run `build.py` before uploading, since
`site/wheels/` is not committed).

## Tests

```bash
python -m venv venv && venv/bin/pip install "ssdiff==3.3.*" -r requirements-dev.txt
venv/bin/python -m pytest tests -v
```

- `tests/test_runner.py` runs `site/runner.py` in native Python with a
  small fixture word pack (`tests/fixtures/fixture.wordpack`, 48 words).
- `tests/test_e2e.py` runs the whole app in headless Chromium and Firefox
  (Playwright), with the word pack host replaced by the fixture pack. It
  needs `site/wheels/` and network access to jsDelivr.

## License

GPL-3.0-or-later, as `ssdiff`.
