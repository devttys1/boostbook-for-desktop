"""Read and write an NBT Evo head unit's service history over SSH.

On an NBT Evo the service history is a plain file, ``/fs/sda1/opt/sys/servicehistory.bin``: the records one after
another in exactly the layout ``records.py`` encodes (a 19-byte header + 8 bytes an item). This module copies that
file off the head unit (read) and puts a new one in its place (write). Nothing else on the head unit is touched.

**Boostbook never opens the head unit's developer shell.** That shell is off until you enable it, and enabling it is
the head unit's own authentication. Use a tool made for that first (the *Bavarian SSH Client*), with the engine
running so the gateway stays awake. Boostbook only connects to an SSH server that is already listening.

You supply your own car's SSH address and password: nothing is built in. The NBT Evo's QNX sshd offers only old
algorithms, so each is *added* to the client's defaults (never replacing them).

**How a write stays safe.** The live file is never opened for writing. The new history goes to a temporary file beside
it (a copy made with ``cp -p``, so it has the original's owner and mode, then filled), is read back and compared, and
only then renamed over the live one, in one command. Until that rename the old file is untouched; after it the new one
is whole. A link that drops at any point leaves one or the other. Only commands the head unit's software has are used:
``cat cp dd ls mv rm`` are in its ``/bin``; ``sync`` is a QNX command that isn't there in every version, so all of
them are looked for first and nothing is written if one is missing.
"""

from __future__ import annotations

import base64
import binascii
import hashlib
import ipaddress
import os
import re
import shlex
import shutil
import stat
import subprocess
import sys
import tempfile
from collections.abc import Callable
from dataclasses import dataclass
from pathlib import Path

from .headunit import HistoryRead, StepResult, parse_history_file
from .records import ServiceRecord

HISTORY_PATH = "/fs/sda1/opt/sys/servicehistory.bin"
TEMP_SUFFIX = ".boostbook-new"
DEFAULT_USER = "root"
DEFAULT_PORT = 22
# The file is ~160 bytes for a handful of records; anything far bigger is not this file (and caps a bad write).
MAX_FILE_BYTES = 64 * 1024
TIMEOUT = 20.0
# Every program a write runs on the head unit (the rest is the shell's own: [ ] echo exit command).
NEEDED_COMMANDS = ("cat", "cp", "dd", "ls", "mv", "rm", "sync")
# The NBT Evo's QNX sshd offers only these older algorithms; each is added to the client's defaults.
LEGACY_ALGORITHMS = {
    "KexAlgorithms": "+diffie-hellman-group14-sha1,diffie-hellman-group1-sha1",
    "HostKeyAlgorithms": "+ssh-rsa",
    "Ciphers": "+aes128-cbc,aes256-cbc,3des-cbc",
    "MACs": "+hmac-sha1,hmac-sha1-96",
}
# Windows' own ssh before this asks for the password on a console only, never through a helper program.
WINDOWS_SSH_MIN = (8, 4)


class SshError(Exception):
    pass


class HostKeyChanged(SshError):
    """Another head unit than the one(s) known answers at this address. ``fingerprint``: its key's, "" if unknown."""

    def __init__(self, host: str, fingerprint: str) -> None:
        self.host, self.fingerprint = host, fingerprint
        super().__init__(
            f"A different head unit answers at {host} than the one Boostbook has seen there before. That is normal "
            "with another car, or after the head unit was replaced or reprogrammed: many cars use the same address. "
            "If you didn't expect it, check what you are connected to. The password wasn't sent and nothing was changed.")


def check_host(host: str) -> str:
    """A literal IPv4 address, as text, or SshError. Never a host name or anything ssh could read as an option:
    the address goes on ssh's command line, so it must be a plain address and nothing else."""
    try:
        return str(ipaddress.IPv4Address((host or "").strip()))
    except ValueError:
        raise SshError(f"not an IPv4 address: {host!r}. Type the head unit's address (e.g. 169.254.199.99).") from None


def encode_history(records: list[ServiceRecord]) -> bytes:
    """The file as the head unit keeps it: each record's bytes, one after another, newest first."""
    data = b"".join(r.encode() for r in records)
    if len(data) > MAX_FILE_BYTES:
        raise SshError(f"{len(data)} bytes to write is more than {MAX_FILE_BYTES}: that isn't a service history file")
    return data


# ---- OpenSSH (the system's ssh, with a throwaway password helper) ------------------------------------------

Runner = Callable[..., subprocess.CompletedProcess]


def _askpass_program(folder: str, windows: bool) -> str:
    """A throwaway SSH_ASKPASS program that prints the password from its environment (never from its own text, and
    never on a command line). On Windows, which has no /bin/sh, a .cmd that has this app's own Python print it: a
    batch file's echo would trip over characters like & and %."""
    if windows:
        path = os.path.join(folder, "askpass.cmd")
        text = ('@"%BOOSTBOOK_PYTHON%" -I -c "import os,sys;'
                "sys.stdout.buffer.write(os.environ['BOOSTBOOK_SSH_PASSWORD'].encode()+bytes([10]))\"\r\n")
    else:
        path = os.path.join(folder, "askpass.sh")
        text = '#!/bin/sh\nprintf \'%s\\n\' "$BOOSTBOOK_SSH_PASSWORD"\n'
    with open(path, "w", encoding="ascii", newline="") as f:
        f.write(text)
    os.chmod(path, stat.S_IRWXU)
    return path


def ssh_argv(host: str, command: str, user: str, port: int, known_hosts: Path | None, ssh: str,
             strict: str = "accept-new") -> list[str]:
    """OpenSSH's command line: password only (no keys, no agent, no ssh_config), legacy algorithms added, no pty.
    The host is validated here too: it goes on the command line, so it must be a plain IPv4 address.

    The known hosts file goes in by its bare name, and ssh runs in its folder: ssh splits this option at spaces (as
    in "Application Support") and expands % and ~ in it, differently from version to version."""
    host = check_host(host)
    argv = [ssh, "-F", "none", "-T", "-p", str(int(port)),
            "-o", "BatchMode=no", "-o", "PubkeyAuthentication=no", "-o", "IdentitiesOnly=yes",
            "-o", "IdentityAgent=none", "-o", "PreferredAuthentications=password,keyboard-interactive",
            "-o", "NumberOfPasswordPrompts=1", "-o", f"StrictHostKeyChecking={strict}", "-o", "UpdateHostKeys=no",
            "-o", f"ConnectTimeout={int(TIMEOUT)}", "-o", "ServerAliveInterval=5", "-o", "ServerAliveCountMax=3",
            "-o", "LogLevel=ERROR", "-o", "ForwardAgent=no", "-o", "ForwardX11=no", "-o", "ClearAllForwardings=yes"]
    if known_hosts is not None:
        name = Path(known_hosts).name
        if not re.fullmatch(r"[A-Za-z0-9._-]+", name):
            raise SshError(f"the known hosts file's name must be plain letters, digits, dots and dashes: {name!r}")
        argv += ["-o", f"UserKnownHostsFile={name}"]
    for name, value in LEGACY_ALGORITHMS.items():
        argv += ["-o", f"{name}={value}"]
    return argv + [f"{user}@{host}", command]


def _spawn_options() -> dict:
    """No terminal for ssh, so the password always comes from the helper, never a prompt nobody sees."""
    if os.name == "nt":
        return {"creationflags": getattr(subprocess, "CREATE_NO_WINDOW", 0)}
    return {"start_new_session": True}


def run_ssh(argv: list[str], input: bytes = b"", env: dict | None = None, cwd: str | None = None,
            timeout: float = TIMEOUT * 2) -> subprocess.CompletedProcess:
    """ssh with files for all three streams: Windows' own ssh never ends when one of them is a pipe or NUL."""
    with tempfile.TemporaryDirectory(prefix="boostbook-ssh-") as folder:
        paths = [os.path.join(folder, name) for name in ("in", "out", "err")]
        Path(paths[0]).write_bytes(input)
        with open(paths[0], "rb") as i, open(paths[1], "wb") as o, open(paths[2], "wb") as e:
            done = subprocess.run(argv, stdin=i, stdout=o, stderr=e, env=env, cwd=cwd, timeout=timeout, check=False,
                                  **_spawn_options())
        return subprocess.CompletedProcess(argv, done.returncode, Path(paths[1]).read_bytes(), Path(paths[2]).read_bytes())


def find_ssh() -> str:
    """The system's ssh, or SshError before anything is sent when it can't take the password from this app."""
    ssh = shutil.which("ssh")
    if not ssh:
        raise SshError("There is no ssh program on this computer, so nothing was sent."
                       + (" Add it in Windows Settings > Optional features > OpenSSH Client." if os.name == "nt" else ""))
    if os.name == "nt":
        try:
            done = run_ssh([ssh, "-V"], timeout=TIMEOUT)
            said = (done.stderr + done.stdout).decode("utf-8", "replace").strip()
        except (OSError, subprocess.TimeoutExpired) as e:
            said = str(e)
        windows_ssh_check(said)
    return ssh


def windows_ssh_check(version_text: str) -> None:
    m = re.search(r"OpenSSH\D*(\d+)\.(\d+)", version_text)
    if not m or (int(m[1]), int(m[2])) < WINDOWS_SSH_MIN:
        raise SshError(f"The ssh program on this computer ({version_text or 'unknown version'}) can't take the password "
                       "from Boostbook: it needs OpenSSH 8.4 or newer. Nothing was sent to the head unit. Update "
                       "Windows, or install Microsoft's current OpenSSH, or use a Mac or Linux computer.")


def _host_token(host: str, port: int) -> str:
    return host if int(port) == 22 else f"[{host}]:{int(port)}"


def _known_lines(known_hosts: Path | None, host: str, port: int) -> list[str]:
    try:
        lines = Path(known_hosts).read_text(encoding="utf-8", errors="replace").splitlines() if known_hosts else []
    except OSError:
        return []
    token = _host_token(host, port)
    return [ln for ln in lines if ln.split(" ", 1)[0] == token]


def _fingerprint(line: str) -> str:
    """ssh's own form (SHA256:...) for a known hosts line."""
    try:
        blob = base64.b64decode(line.split()[2], validate=True)
    except (IndexError, binascii.Error):
        return ""
    return "SHA256:" + base64.b64encode(hashlib.sha256(blob).digest()).decode().rstrip("=")


def offered_host_key(host: str, port: int = DEFAULT_PORT, user: str = DEFAULT_USER, run: Runner = run_ssh,
                     ssh: str | None = None) -> tuple[str, str]:
    """(known hosts line, fingerprint) of the key the head unit there offers now. No password is sent: the connection
    asks for no login and ends after the key exchange."""
    host = check_host(host)
    ssh = ssh or find_ssh()
    with tempfile.TemporaryDirectory(prefix="boostbook-ssh-") as folder:
        file = Path(folder) / "offered"
        argv = ssh_argv(host, "exit", user, port, file, ssh)
        # The first value of an option counts, so these go ahead of ssh_argv's.
        argv[1:1] = ["-o", "BatchMode=yes", "-o", "PreferredAuthentications=none"]
        try:
            run(argv, cwd=folder)
        except (OSError, subprocess.TimeoutExpired):
            return "", ""
        lines = _known_lines(file, host, port)
    return (lines[0], _fingerprint(lines[0])) if lines else ("", "")


def trust_head_unit(host: str, fingerprint: str, known_hosts: Path, port: int = DEFAULT_PORT,
                    user: str = DEFAULT_USER, run: Runner = run_ssh, ssh: str | None = None) -> None:
    """Accept the head unit with this fingerprint at this address, beside any accepted before (two cars can share an
    address). Refused if yet another one answers now."""
    line, offered = offered_host_key(host, port, user, run, ssh)
    if not line:
        raise SshError(f"The head unit at {host} didn't answer, so it wasn't accepted. Try again.")
    if not fingerprint or offered != fingerprint:
        raise HostKeyChanged(host, offered)
    known_hosts = Path(known_hosts)
    known_hosts.parent.mkdir(parents=True, exist_ok=True)
    if line not in _known_lines(known_hosts, check_host(host), port):
        old = known_hosts.read_text(encoding="utf-8") if known_hosts.exists() else ""
        if old and not old.endswith("\n"):
            old += "\n"
        known_hosts.write_text(old + line + "\n", encoding="utf-8", newline="\n")


def _exec(host: str, command: str, password: str, stdin: bytes | None = None, user: str = DEFAULT_USER,
          port: int = DEFAULT_PORT, known_hosts: Path | None = None, run: Runner = run_ssh,
          ssh: str | None = None) -> bytes:
    """One command on the head unit, in its /bin/sh whatever root's login shell is. Its stdout, or SshError."""
    host = check_host(host)
    ssh = ssh or find_ssh()
    # Once a head unit is known at this address, any other key is refused, even one of another type.
    strict = "yes" if _known_lines(known_hosts, host, port) else "accept-new"
    argv = ssh_argv(host, f"/bin/sh -c {shlex.quote(command)}", user, port, known_hosts, ssh, strict)
    with tempfile.TemporaryDirectory(prefix="boostbook-ssh-") as folder:
        cwd = folder
        if known_hosts is not None:
            cwd = str(Path(known_hosts).parent)
            os.makedirs(cwd, exist_ok=True)
        env = {**os.environ, "SSH_ASKPASS": _askpass_program(folder, os.name == "nt"), "SSH_ASKPASS_REQUIRE": "force",
               "DISPLAY": os.environ.get("DISPLAY") or ":0", "BOOSTBOOK_SSH_PASSWORD": password,
               "BOOSTBOOK_PYTHON": sys.executable}
        try:
            done = run(argv, input=stdin or b"", env=env, cwd=cwd)
        except subprocess.TimeoutExpired:
            raise SshError(f"no answer from {host} over SSH within {int(TIMEOUT * 2)} s") from None
        except OSError as e:
            raise SshError(f"the ssh program couldn't be started: {e}") from None
    if done.returncode != 0:
        why = (done.stderr or b"").decode("utf-8", "replace").strip().splitlines()
        if done.returncode == 255 and "host key verification failed" in " ".join(why).lower():
            raise HostKeyChanged(host, offered_host_key(host, port, user, run, ssh)[1])
        what = f"ssh to {host} failed" if done.returncode == 255 else f"a command on the head unit at {host} failed"
        raise SshError(f"{what} (exit {done.returncode}): {why[-1].rstrip('.') if why else 'no message'}" + _hint(why))
    return bytes(done.stdout or b"")


def _hint(lines: list[str]) -> str:
    text = " ".join(lines).lower()
    if "connection refused" in text or "timed out" in text or "no route" in text:
        return (". The head unit's SSH isn't listening: enable its developer shell with the Bavarian SSH Client "
                "first (engine running, so the gateway stays awake), then try again.")
    if "askpass" in text:
        return ". This computer's ssh couldn't get the password from Boostbook, so no password was tried."
    if "permission denied" in text or "authentication" in text:
        return ". The password was not accepted: check the head unit's SSH password."
    return ""


# ---- What runs on the head unit --------------------------------------------------------------------------


def temp_path() -> str:
    return HISTORY_PATH + TEMP_SUFFIX


@dataclass
class FileCheck:
    """The head unit, looked at before anything else: read-only."""

    exists: bool
    link: bool
    empty: bool
    missing: list[str]
    leftover: bool
    owner_mode: str


def _owner_mode(ls_line: str) -> str:
    """Mode, owner and group from an ``ls -ld`` line."""
    f = ls_line.split()
    return " ".join((f[0], f[2], f[3])) if len(f) >= 4 and len(f[0]) >= 10 else ""


def check_command() -> str:
    live, temp = shlex.quote(HISTORY_PATH), shlex.quote(temp_path())
    return (f'for c in {" ".join(NEEDED_COMMANDS)}; do command -v $c >/dev/null 2>&1 || echo "bb missing $c"; done; '
            f"if [ -h {live} ]; then echo 'bb link'; fi; "
            f"if [ -f {live} ]; then echo 'bb file'; if [ ! -s {live} ]; then echo 'bb empty'; fi; ls -ld {live}; fi; "
            f"if [ -f {temp} ]; then echo 'bb leftover'; fi; echo 'bb done'")


def check_file(host: str, password: str, **kw) -> FileCheck:
    """Whether the history file is there and every command a write needs is. Changes nothing."""
    lines = _exec(host, check_command(), password, **kw).decode("utf-8", "replace").splitlines()
    if "bb done" not in lines:
        raise SshError("the head unit's shell didn't answer as expected, so its history can't be handled safely")
    return FileCheck(exists="bb file" in lines, link="bb link" in lines, empty="bb empty" in lines,
                     missing=[ln[len("bb missing "):] for ln in lines if ln.startswith("bb missing ")],
                     leftover="bb leftover" in lines,
                     owner_mode=next((m for m in map(_owner_mode, (ln for ln in lines if not ln.startswith("bb "))) if m), ""))


def _dump(path: str, host: str, password: str, **kw) -> bytes:
    data = _exec(host, f"dd if={shlex.quote(path)}", password, **kw)
    if len(data) > MAX_FILE_BYTES:
        raise SshError(f"more than {MAX_FILE_BYTES} bytes came back: that isn't the service history file")
    return data


def read_bytes(host: str, password: str, **kw) -> bytes:
    """The history file's raw bytes. ``dd`` copies it as it is (binary-safe, no pty, no line-ending changes)."""
    return _dump(HISTORY_PATH, host, password, **kw)


def stage_command() -> str:
    """The new history (stdin) into the temporary file. ``cp -p`` gives it the live file's owner and mode, and ``cat``
    fills it without changing them (the head unit's /bin has no chown). Any temporary file from an earlier broken
    write goes first."""
    live, temp = shlex.quote(HISTORY_PATH), shlex.quote(temp_path())
    return (f"rm -f {temp} && cp -p {live} {temp} && cat > {temp} && sync && ls -ld {live} {temp}")


def commit_command() -> str:
    """The one step that changes the live file: a rename in the same folder."""
    return f"mv -f {shlex.quote(temp_path())} {shlex.quote(HISTORY_PATH)} && sync"


NOTHING_CHANGED = "The head unit's history was not changed."


def write_bytes(host: str, password: str, data: bytes, before: bytes, **kw) -> None:
    """Replace the history file, which holds ``before``, with ``data``: temporary file, read back, rename, sync, read
    the live file again. Any SshError says what the head unit holds."""
    if not data or len(data) > MAX_FILE_BYTES:
        raise SshError(f"{len(data)} bytes isn't a service history file: refusing to write. {NOTHING_CHANGED}")
    try:
        check = check_file(host, password, **kw)
        problem = write_problem(check)
        if problem:
            raise SshError(problem)
        listing = _exec(host, stage_command(), password, stdin=data, **kw).decode("utf-8", "replace").splitlines()
        attributes = [m for m in map(_owner_mode, listing) if m]
        if len(attributes) != 2 or attributes[0] != attributes[1]:
            raise SshError("the new file didn't get the old one's owner and permissions")
        back = _dump(temp_path(), host, password, **kw)
        if back != data:
            raise SshError(f"{len(data)} bytes were sent but the new file reads back differently ({len(back)} bytes)")
        if read_bytes(host, password, **kw) != before:
            raise SshError("the head unit changed its history in the meantime")
    except SshError as e:
        _stop_before_rename(e, host, password, **kw)
    try:
        _exec(host, commit_command(), password, **kw)
    except SshError as e:
        _after_failed_rename(e, data, before, host, password, **kw)
        return
    try:
        live = read_bytes(host, password, **kw)
    except SshError as e:
        raise SshError(f"The new history was put in place, but it couldn't be read again to confirm it ({e}). "
                       "Read the history to check it.") from None
    if live != data:
        raise SshError(f"The new history was put in place, but the file reads back differently ({len(live)} bytes, not "
                       f"{len(data)}). Read the history to check it.")


def _stop_before_rename(e: SshError, host: str, password: str, **kw) -> None:
    left = ""
    if not isinstance(e, HostKeyChanged):
        try:
            _exec(host, f"rm -f {shlex.quote(temp_path())}", password, **kw)
        except SshError:
            left = " A temporary file may be left beside it; the next write removes it."
    raise SshError(f"{e}. {NOTHING_CHANGED}{left}".replace("..", ".")) from None


def _after_failed_rename(e: SshError, data: bytes, before: bytes, host: str, password: str, **kw) -> None:
    """The rename's answer didn't come, or it failed: look at which file is there. Returns when it's the new one."""
    try:
        live = read_bytes(host, password, **kw)
        if live == data:
            _exec(host, "sync", password, **kw)
            return
    except SshError:
        raise SshError(f"The connection broke at the last step ({e}). The head unit holds either the old history or the "
                       "new one, whole: read the history to see which.") from None
    if live == before:
        _stop_before_rename(e, host, password, **kw)
    raise SshError(f"The last step failed ({e}), and the file isn't the old history or the new one. Read the history "
                   "to check it.")


def write_problem(check: FileCheck) -> str:
    """Why this head unit can't be written to safely, or ""."""
    if not check.exists:
        return f"there is no service history file on this head unit ({HISTORY_PATH})"
    if check.link:
        return f"{HISTORY_PATH} is a link to another file on this head unit, which this write can't replace safely"
    if check.missing:
        return (f"this head unit lacks a command a safe write needs ({', '.join(check.missing)})")
    if not check.owner_mode:
        return "the history file's owner and permissions couldn't be read"
    return ""


# ---- Read and write --------------------------------------------------------------------------------------


def _read_result(host: str, data: bytes | None, steps: list[StepResult], failure: str = "") -> HistoryRead:
    read = HistoryRead(steps, "read", "", filename=HISTORY_PATH, filename_how=f"over SSH from {host}" if host else "")
    if failure:
        read.stage = "ssh_failed"
        read.text = failure
        return read
    read.data = data
    if not data:
        read.stage = "empty"
        read.text = f"The head unit's {HISTORY_PATH} is empty: it holds no records."
        return read
    records, problem = parse_history_file(data)
    if problem:
        read.stage = "not_records"
        read.layout_problem = problem
        read.text = (f"Read {len(data)} bytes from {HISTORY_PATH}, but they aren't in the record layout "
                     f"({problem}). The raw bytes are saved; a hex dump follows.")
        return read
    read.records = records
    read.text = (f"Read {len(records)} record{'s' if len(records) != 1 else ''} ({len(data)} bytes) from the head "
                 f"unit's {HISTORY_PATH} over SSH.")
    return read


def read_history(host: str, password: str, known_hosts: Path | None = None,
                 reader: Callable[..., bytes] | None = None) -> HistoryRead:
    """Read and parse the head unit's history over SSH. Read-only; the developer shell must already be enabled.
    Raises only HostKeyChanged, which the user has to answer."""
    reader = reader or read_bytes
    try:
        host = check_host(host)
    except SshError as e:
        return _read_result("", None, [], str(e))
    label = f"Read {HISTORY_PATH} over SSH ({host})"
    try:
        data = reader(host, password, known_hosts=known_hosts)
    except HostKeyChanged:
        raise
    except SshError as e:
        return _read_result(host, None, [StepResult(label, "dd if=…", False, detail=str(e))], str(e))
    return _read_result(host, data, [StepResult(label, "dd if=…", True, f"{len(data)} bytes", "over SSH")])


def digest(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def before_write(host: str, password: str, known_hosts: Path | None = None) -> HistoryRead:
    """The head unit's history as it is, when it may be replaced: the file is there, every command is there, and the
    file reads as a history or is truly empty. SshError otherwise. Changes nothing."""
    host = check_host(host)
    try:
        check = check_file(host, password, known_hosts=known_hosts)
    except HostKeyChanged:
        raise
    except SshError as e:
        raise SshError(f"Nothing was written: {e}") from None
    problem = write_problem(check)
    if problem:
        raise SshError(f"Nothing was written: {problem}.")
    read = read_history(host, password, known_hosts=known_hosts)
    if read.stage == "read" or (read.stage == "empty" and check.empty):
        return read
    if read.stage == "not_records":
        raise SshError(f"Nothing was written: the file on the head unit isn't in a layout Boostbook knows "
                       f"({read.layout_problem}), so it won't be replaced.")
    raise SshError(f"Nothing was written: the head unit's history couldn't be read first ({read.text})")


def write_history(host: str, password: str, records: list[ServiceRecord], before: bytes,
                  known_hosts: Path | None = None) -> tuple[bytes, list[StepResult]]:
    """Replace the head unit's history, which holds ``before``, with ``records``. Returns the bytes written and the
    steps. Raises SshError if anything failed; the developer shell must already be enabled."""
    host = check_host(host)
    data = encode_history(records)
    write_bytes(host, password, data, before, known_hosts=known_hosts)
    plural = "s" if len(records) != 1 else ""
    return data, [StepResult(f"Write {HISTORY_PATH} over SSH ({host})", "cp, cat, mv, sync", True, f"{len(data)} bytes",
                             f"wrote {len(records)} record{plural} and read them back")]
