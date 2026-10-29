"""Fill site/wheels/ with the three wheels the app installs in Pyodide.

    python build.py

- ssdiff: the wheel of the version parity/parity.toml pins, from PyPI (pure Python).
- plskit, glmm: the Pyodide wheels from their GitHub releases, of the versions the pinned
  ssdiff resolved natively when the goldens were made (tests/goldens/versions.json).

Writes site/wheels/manifest.json, which worker.js reads to find the files.
"""

from __future__ import annotations

import argparse
import json
import shutil
import subprocess
import sys
import tomllib
import urllib.request
from pathlib import Path

HERE = Path(__file__).resolve().parent
WHEELS = HERE / "site" / "wheels"

SSDIFF_VERSION = tomllib.loads((HERE / "parity" / "parity.toml").read_text())["ssdiff"]
_VERSIONS = json.loads((HERE / "tests" / "goldens" / "versions.json").read_text())
PLSKIT_VERSION = _VERSIONS["plskit"]
PLSKIT_WHEEL = f"plskit-{PLSKIT_VERSION}-cp311-abi3-pyemscripten_2026_0_wasm32.whl"
PLSKIT_URL = f"https://github.com/pawlenartowicz/plskit/releases/download/v{PLSKIT_VERSION}-py/{PLSKIT_WHEEL}"
GLMM_VERSION = _VERSIONS["glmm"]
GLMM_WHEEL = f"glmm-{GLMM_VERSION}-cp310-abi3-pyemscripten_2026_0_wasm32.whl"
GLMM_URL = f"https://github.com/pawlenartowicz/glmm/releases/download/v{GLMM_VERSION}/{GLMM_WHEEL}"


def main() -> None:
    argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter).parse_args()

    if WHEELS.exists():
        shutil.rmtree(WHEELS)
    WHEELS.mkdir(parents=True)

    subprocess.run(
        [sys.executable, "-m", "pip", "download", "--no-deps", "--only-binary=:all:", "-q",
         "-d", str(WHEELS), f"ssdiff=={SSDIFF_VERSION}"],
        check=True,
    )
    ssdiff = next(WHEELS.glob("ssdiff-*.whl")).name

    for url, wheel in [(PLSKIT_URL, PLSKIT_WHEEL), (GLMM_URL, GLMM_WHEEL)]:
        print(f"downloading {url}")
        with urllib.request.urlopen(url, timeout=60) as response, open(WHEELS / wheel, "wb") as f:
            shutil.copyfileobj(response, f)

    manifest = {"ssdiff": ssdiff, "plskit": PLSKIT_WHEEL, "glmm": GLMM_WHEEL}
    (WHEELS / "manifest.json").write_text(json.dumps(manifest, indent=2) + "\n")
    for name in manifest.values():
        print(f"site/wheels/{name}  {(WHEELS / name).stat().st_size / 1e6:.1f} MB")


if __name__ == "__main__":
    main()
