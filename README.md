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

## Cloudflare releases

Production at https://ssdiff.com is deployed by `.github/workflows/deploy.yml`
when a tag matching `v*` is pushed. The workflow builds and runs the Chromium
and Python tests before uploading the tagged commit to the existing
`ssdiff-web` Cloudflare Pages project.

```bash
git switch main
git pull --ff-only
git tag v1.0.0  # choose a new version for each release
git push origin v1.0.0
```

Cloudflare's automatic production deployments from `main` must be disabled;
branch previews can remain enabled. The deploy command explicitly uses
`--branch=main` to publish a tag to the production environment.

The repository's GitHub Actions secrets must contain `CLOUDFLARE_API_TOKEN`
(with Cloudflare Pages Edit access) and `CLOUDFLARE_ACCOUNT_ID`. Rotate the
token before it expires. Never commit these credentials.

For an end-to-end deployment check without releasing, run the **deploy**
workflow manually from GitHub Actions. Manual runs always deploy to the
`release-check` preview, even when a tag is selected.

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
