"""a non-editable install carries every page's files, and the package has one version number."""

import fnmatch
import subprocess
from pathlib import Path

import pytest

import bmw_service_manager

# tomllib is Python 3.11+; on 3.10 (requires-python's minimum, a CI job) these checks run on the newer Python only.
tomllib = pytest.importorskip("tomllib")

ROOT = Path(__file__).resolve().parents[1]


def pyproject():
    return tomllib.loads((ROOT / "pyproject.toml").read_text())


def test_package_data_covers_every_tracked_static_file():
    globs = pyproject()["tool"]["setuptools"]["package-data"]["bmw_service_manager"]
    tracked = subprocess.run(["git", "ls-files", "-z", "bmw_service_manager/static"], cwd=ROOT, capture_output=True,
                             text=True)
    if tracked.returncode == 0 and tracked.stdout:
        files = [f for f in tracked.stdout.split("\0") if f]
    else:  # not a git checkout (the public copy's release gate, an unpacked download): every file there
        files = [p.relative_to(ROOT).as_posix() for p in (ROOT / "bmw_service_manager/static").rglob("*")
                 if p.is_file() and "__pycache__" not in p.parts and p.name != ".DS_Store"]
    assert files
    missing = [f for f in files if not any(fnmatch.fnmatch(f.removeprefix("bmw_service_manager/"), g) and
                                           f.count("/") - 1 == g.count("/") for g in globs)]
    assert missing == [], "add their folders to package-data in pyproject.toml"


def test_one_version_number():
    project = pyproject()["project"]
    assert "version" not in project and "version" in project["dynamic"]
    assert pyproject()["tool"]["setuptools"]["dynamic"]["version"] == {"attr": "bmw_service_manager.__version__"}
    assert bmw_service_manager.__version__.count(".") == 2
