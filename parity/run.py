"""The local parity run: the browser against the pinned native Python, on the real pack.

    python parity/run.py

Run it with a Python that has requirements-dev.txt and Playwright's Chromium (the browser step).

1. Installs ssdiff==<parity.toml's ssdiff> into ~/.cache/ssdiff-parity/web-ssdiff-<version>/.
2. There, runs generate.py: tests/goldens/ (test pack) and parity/out/ (real pack).
3. Checks the committed tests/fixtures/test.wordpack against the published test pack.
4. Runs build.py, then parity/test_parity.py: the same requests in the browser on the real pack.

A changed file under tests/goldens/ in `git status` afterwards means Python's results moved.
"""

from __future__ import annotations

import os
import subprocess
import sys
import tomllib
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
TEST_PACK = ROOT / "tests" / "fixtures" / "test.wordpack"


def main() -> None:
    pins = tomllib.loads((ROOT / "parity" / "parity.toml").read_text())
    venv = Path.home() / ".cache" / "ssdiff-parity" / f"web-ssdiff-{pins['ssdiff']}"
    # Every venv Python that imports ssdiff runs with -I: no PYTHONPATH can bring in a checkout.
    python = venv / "bin" / "python"
    if not python.exists():
        subprocess.run([sys.executable, "-m", "venv", str(venv)], check=True)
    subprocess.run([str(python), "-m", "pip", "install", "-q", f"ssdiff=={pins['ssdiff']}"], check=True)

    def resolve(full: str) -> Path | None:
        """The cached pack's path; None when it cannot be fetched (ssdiff's error goes to the terminal)."""
        script = "import sys; from ssdiff.wordpack import fetch; print(fetch.resolve(sys.argv[1]))"
        found = subprocess.run([str(python), "-I", "-c", script, full], stdout=subprocess.PIPE, text=True)
        return Path(found.stdout.strip()) if found.returncode == 0 else None

    subprocess.run([str(python), "-I", str(ROOT / "parity" / "generate.py")], check=True, cwd=ROOT)

    testpack = resolve(pins["testpack"])
    same = testpack is not None and testpack.read_bytes() == TEST_PACK.read_bytes()
    if testpack is None:
        print(f"Cannot fetch the test pack {pins['testpack']}.")
    elif not same:
        print(f"{TEST_PACK.relative_to(ROOT)} differs from {pins['testpack']}; to take the published one:\n"
              f"  cp {testpack} {TEST_PACK}")

    subprocess.run([sys.executable, str(ROOT / "build.py")], check=True, cwd=ROOT)
    browser = subprocess.run(
        [sys.executable, "-m", "pytest", str(ROOT / "parity" / "test_parity.py"), "-v"],
        cwd=ROOT, env=os.environ | {"PARITY_PACK": str(resolve(pins["pack"]))},
    )

    print(f"\nssdiff {pins['ssdiff']}, pack {pins['pack']}, testpack {pins['testpack']}")
    found = "NOT FETCHED, so not compared with" if testpack is None else "same as" if same else "DIFFERS from"
    print(f"test pack: {found} the published one")
    print(f"browser vs native: {'pass' if browser.returncode == 0 else 'FAIL'}")
    sys.exit(0 if same and browser.returncode == 0 else 1)


if __name__ == "__main__":
    main()
