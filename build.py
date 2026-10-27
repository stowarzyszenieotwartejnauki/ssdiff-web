"""Fill site/wheels/ with the three wheels the app installs in Pyodide.

    python build.py --glmm <path to the glmm Pyodide wheel>

- ssdiff: the newest SSDIFF_VERSION wheel from PyPI (pure Python).
- plskit: the Pyodide wheel from plskit's GitHub release.
- glmm (0.6.2 or later): has no published Pyodide wheel yet; build it with
  `pyodide build` (see README.md) and pass its path.

Writes site/wheels/manifest.json, which worker.js reads to find the files.
"""

from __future__ import annotations

import argparse
import json
import shutil
import subprocess
import sys
import urllib.request
from pathlib import Path

SSDIFF_VERSION = "4.*"
PLSKIT_VERSION = "0.7.1"
PLSKIT_WHEEL = f"plskit-{PLSKIT_VERSION}-cp311-abi3-pyemscripten_2026_0_wasm32.whl"
PLSKIT_URL = f"https://github.com/pawlenartowicz/plskit/releases/download/v{PLSKIT_VERSION}-py/{PLSKIT_WHEEL}"

HERE = Path(__file__).resolve().parent
WHEELS = HERE / "site" / "wheels"


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--glmm", type=Path, required=True, help="glmm Pyodide wheel (*pyemscripten*.whl)")
    args = parser.parse_args()

    if "pyemscripten" not in args.glmm.name:
        sys.exit(f"{args.glmm.name} is not a Pyodide wheel (no 'pyemscripten' in its name)")

    # Read before the folder goes: the glmm wheel may be the one in site/wheels/.
    glmm = args.glmm.read_bytes()
    if WHEELS.exists():
        shutil.rmtree(WHEELS)
    WHEELS.mkdir(parents=True)

    subprocess.run(
        [sys.executable, "-m", "pip", "download", "--no-deps", "--only-binary=:all:", "-q",
         "-d", str(WHEELS), f"ssdiff=={SSDIFF_VERSION}"],
        check=True,
    )
    ssdiff = next(WHEELS.glob("ssdiff-*.whl")).name

    print(f"downloading {PLSKIT_URL}")
    with urllib.request.urlopen(PLSKIT_URL, timeout=60) as response, open(WHEELS / PLSKIT_WHEEL, "wb") as f:
        shutil.copyfileobj(response, f)

    (WHEELS / args.glmm.name).write_bytes(glmm)

    manifest = {"ssdiff": ssdiff, "plskit": PLSKIT_WHEEL, "glmm": args.glmm.name}
    (WHEELS / "manifest.json").write_text(json.dumps(manifest, indent=2) + "\n")
    for name in manifest.values():
        print(f"site/wheels/{name}  {(WHEELS / name).stat().st_size / 1e6:.1f} MB")


if __name__ == "__main__":
    main()
