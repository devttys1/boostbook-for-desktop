"""A pretend head unit for the SSH tests: the commands Boostbook sends run in a real /bin/sh on a temporary folder,
with only the programs a real head unit's /bin is known to have (and sync) on the PATH, so a write that used any other
would fail here. The link can be cut at any command, before it, after it or part way through."""

import functools
import shutil
import subprocess
from pathlib import Path

from bmw_service_manager import ssh_history

HOST = "169.254.199.99"
CUT = subprocess.CompletedProcess([], 255, b"", b"client_loop: send disconnect: Broken pipe\n")


class FakeHeadUnit:
    def __init__(self, folder: Path, content: bytes | None, commands=ssh_history.NEEDED_COMMANDS):
        self.sys, self.bin = folder / "opt sys", folder / "bin"
        self.sys.mkdir(parents=True)
        self.bin.mkdir()
        for c in commands:
            (self.bin / c).symlink_to(shutil.which(c))
        self.live = self.sys / "servicehistory.bin"
        if content is not None:
            self.live.write_bytes(content)
            self.live.chmod(0o640)
        self.calls: list[str] = []
        self.cut_at: int | None = None
        self.cut_how = "before"
        self.stays_down = True
        self.before_call = None  # a hook: (number of the call) -> None

    def attach(self, monkeypatch) -> "FakeHeadUnit":
        monkeypatch.setattr(ssh_history, "HISTORY_PATH", str(self.live))
        monkeypatch.setattr(ssh_history, "_exec", functools.partial(ssh_history._exec, run=self.run, ssh="ssh"))
        return self

    @property
    def temp(self) -> Path:
        return Path(str(self.live) + ssh_history.TEMP_SUFFIX)

    def sh(self, remote: str, stdin: bytes) -> subprocess.CompletedProcess:
        return subprocess.run(["/bin/sh", "-c", remote], input=stdin, capture_output=True, env={"PATH": str(self.bin)},
                              check=False)

    def run(self, argv, input=b"", **kw):
        n, remote = len(self.calls), argv[-1]
        self.calls.append(remote)
        if self.before_call:
            self.before_call(n)
        if self.cut_at is None or n < self.cut_at or (n > self.cut_at and not self.stays_down):
            return self.sh(remote, input)
        if n > self.cut_at or self.cut_how == "before":
            return CUT
        if self.cut_how == "half":  # half of what was sent arrives, then the end of the stream
            self.sh(remote, input[: len(input) // 2])
        elif self.cut_how.startswith("part"):  # the head unit ran only the first commands of the line
            parts = remote.split(" && ")
            keep = parts[: int(self.cut_how[4:])]
            self.sh(" && ".join(keep) + ("'" if len(keep) < len(parts) else ""), input)
        else:
            self.sh(remote, input)
        return CUT
