"""the downloads and the public copy are built from committed files, with pinned hashes."""

import re
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]
BUILD = (ROOT / "packaging" / "build.sh").read_text()


def test_every_runtime_has_a_pinned_sha256():
    runtimes = set(re.findall(r"^\s+([a-z0-9_-]+)\) echo [a-z0-9_]+-[a-z0-9_-]+ ;;$", BUILD, re.M))
    pinned = dict(re.findall(r"^\s+([a-z0-9_-]+)\) echo ([0-9a-f]{64}) ;;$", BUILD, re.M))
    assert runtimes and runtimes == set(pinned)
    used = set(re.findall(r"\b(?:macos|windows|linux)-(?:arm64|x86_64|aarch64)\b", BUILD))
    assert used <= set(pinned)
    assert 'if [ "$got" != "$want" ]' in BUILD


def test_requirements_are_installed_by_hash():
    assert "--require-hashes" in BUILD
    reqs = (ROOT / "packaging" / "requirements.txt").read_text()
    pins = re.findall(r"^([A-Za-z0-9_.-]+)==\S+ \\$", reqs, re.M)
    assert len(pins) == 9
    for block in re.split(r"\n(?=[A-Za-z])", reqs.split("\n", 4)[-1]):
        if block.strip() and not block.startswith("#"):
            assert re.search(r"--hash=sha256:[0-9a-f]{64}", block), block[:40]


def test_build_uses_head_not_the_working_tree():
    assert "git archive --format=tar HEAD" in BUILD
    assert "git status --porcelain --untracked-files=all" in BUILD
    assert not re.search(r'cp -R bmw_service_manager|cp packaging/', BUILD)


@pytest.mark.skipif(not (ROOT / "tools" / "publish-web.sh").exists(), reason="not in the public copy")
def test_publish_uses_head_not_the_working_tree():
    script = (ROOT / "tools" / "publish-web.sh").read_text()
    assert "git archive --format=tar HEAD" in script and "':(exclude)tests/fixtures'" in script
    assert "git status --porcelain --untracked-files=all" in script
    # Only the export is copied into the public working copy.
    for line in script.splitlines():
        if line.lstrip().startswith(("rsync", "cp ")):
            assert "$EXPORT" in line, line
