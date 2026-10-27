# ssdiff-web

[Supervised Semantic Differential](https://github.com/hplisiecki/Supervised-Semantic-Differential)
in the browser. The `ssdiff` package runs in the page under
[Pyodide](https://pyodide.org), so the data never leaves the computer.

`site/` is static files only. Pyodide and Tabulator come from jsDelivr, word
packs from the hosts in `ssdiff.wordpack.fetch.HOSTS`.

## Build

```bash
python build.py --glmm <glmm-*-pyemscripten_2026_0_wasm32.whl>
```

This fills `site/wheels/` (not committed) with `ssdiff` from PyPI, `plskit`
from its GitHub release, and the given `glmm` wheel (0.6.2 or later). `glmm`
has no published Pyodide wheel; build it with `pyodide-build` 0.39.1 (Python 3.14.2, Rust
1.93.0 with the `wasm32-unknown-emscripten` target):

```bash
python3.14 -m venv pyodide-venv
pyodide-venv/bin/pip install pyodide-build==0.39.1
pyodide-venv/bin/pyodide xbuildenv install 314.0.7
pyodide-venv/bin/pyodide xbuildenv install-emscripten   # prints the emsdk_env.sh path
source <that emsdk_env.sh>
export RUSTUP_TOOLCHAIN=1.93.0
cd <glmm repository>/python && <path>/pyodide-venv/bin/pyodide build -o <out dir>
```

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
python -m venv venv && venv/bin/pip install "ssdiff==4.*" -r requirements-dev.txt
venv/bin/playwright install chromium firefox
venv/bin/python -m pytest tests -v
```

`tests/test_e2e.py` needs `site/wheels/` and network access to jsDelivr.

## License

GPL-3.0-or-later.

---
**Paweł Lenartowicz** — [Freestyler Scientist](https://freestylerscientist.pl) · [GitHub](https://github.com/pawlenartowicz/) · [ORCID](https://orcid.org/0000-0002-6906-7217)
