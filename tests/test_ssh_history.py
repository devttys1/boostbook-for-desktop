"""Read and write the head unit's service history over SSH.

No real car, VIN or dealer number is used: every record here is made up. The write runs against a pretend head unit
(ssh_head_unit.py) whose link is cut at every step, and against a real local sshd where there is one.
"""

import datetime as dt
import functools
import getpass
import json
import os
import re
import shutil
import socket
import subprocess
import sys
import threading
import time
from pathlib import Path

import pytest

from bmw_service_manager import ssh_history, web
from bmw_service_manager.headunit import parse_history_file
from bmw_service_manager.records import ServiceItem, ServiceRecord
from bmw_service_manager.web import create_app

sys.path.insert(0, str(Path(__file__).parent))
from ssh_head_unit import HOST, FakeHeadUnit  # noqa: E402

OWN = "http://127.0.0.1:8800"


def made_up_records() -> list[ServiceRecord]:
    return [
        ServiceRecord(dt.date(2025, 6, 7), 41000, True, "TEST001", 1, [ServiceItem(1), ServiceItem(100, 1, 30000, 24)]),
        ServiceRecord(dt.date(2024, 3, 5), 20000, False, "TEST002", 2, [ServiceItem(3, 2, 1500, 2)], correction=3),
    ]


OLD = b"".join(r.encode() for r in made_up_records())
NEW_RECORDS = [ServiceRecord(dt.date(2026, 1, 2), 55000, True, "TEST003", 1, [ServiceItem(6)]), *made_up_records()]
NEW = b"".join(r.encode() for r in NEW_RECORDS)
UNKNOWN = b"SQLite format 3\0" + bytes(range(200))


@pytest.fixture(autouse=True)
def own_folders(monkeypatch, tmp_path):
    monkeypatch.setenv("BOOSTBOOK_READS_DIR", str(tmp_path / "reads"))
    monkeypatch.setattr(web, "data_dir", lambda: tmp_path / "Application Support" / "app")


@pytest.fixture
def client():
    return create_app().test_client()


def post(client, path, records=None, **extra):
    body = {"ssh_host": HOST, "ssh_password": "pw", **extra}
    if records is not None:
        body["records"] = [r.to_dict() for r in records]
    r = client.post(path, json=body, base_url=OWN)
    return r.status_code, r.get_json()


def write(client, records, **extra):
    """As the page does it: the check for the erase panel, then the write with what it showed."""
    status, body = post(client, "/api/ssh/write/check", records)
    if status != 200:
        return status, body
    plan = body["plan"]
    return post(client, "/api/ssh/write", records, seen=plan["seen"], replacement=plan["replacement"], **extra)


# ---- layout, address, command line -------------------------------------------------------------------------


def test_encode_is_the_write_bytes_and_round_trips():
    assert ssh_history.encode_history(made_up_records()) == OLD
    records, problem = parse_history_file(OLD)
    assert problem is None and [r for r, _ in records] == made_up_records()


def test_encode_refuses_an_oversized_file():
    big = [ServiceRecord(dt.date(2024, 1, 1), 1, True, "T", 1, [ServiceItem(1)])] * 20000
    with pytest.raises(ssh_history.SshError):
        ssh_history.encode_history(big)


@pytest.mark.parametrize("bad", ["", "head-unit.local", "169.254.199.99 -oProxyCommand=x", "-oProxyCommand=x", "::1"])
def test_check_host_rejects_anything_but_an_ipv4_literal(bad):
    with pytest.raises(ssh_history.SshError):
        ssh_history.check_host(bad)
    with pytest.raises(ssh_history.SshError):
        ssh_history.ssh_argv(bad, "dd", "root", 22, None, "ssh")


def test_password_only_through_the_helper(tmp_path):
    seen = {}
    password = "a&b %PATH% \"q\" 'x' $HOME ü^!"

    def run(argv, **kw):
        seen.update(argv=argv, env=kw["env"], cwd=kw["cwd"])
        seen["helper"] = Path(kw["env"]["SSH_ASKPASS"]).read_text()
        seen["out"] = subprocess.run([kw["env"]["SSH_ASKPASS"], "root's password: "], env=kw["env"], capture_output=True).stdout
        return subprocess.CompletedProcess(argv, 0, b"", b"")

    known = tmp_path / "Application Support" / "known"
    ssh_history._exec(HOST, "true", password, known_hosts=known, run=run, ssh="ssh")
    assert seen["out"].decode() == password + "\n"
    assert password not in seen["helper"] and not any(password in a for a in seen["argv"])
    assert "UserKnownHostsFile=known" in seen["argv"] and seen["cwd"] == str(known.parent)
    assert not Path(seen["env"]["SSH_ASKPASS"]).exists()


def test_windows_helper_has_no_shell_script(tmp_path):
    helper = Path(ssh_history._askpass_program(str(tmp_path), windows=True))
    text = helper.read_text()
    assert helper.suffix == ".cmd" and "/bin/sh" not in text and "%BOOSTBOOK_PYTHON%" in text
    # Its Python part prints the password as it is.
    code = re.search(r'-c "(.*)"', text)[1]
    out = subprocess.run([sys.executable, "-I", "-c", code], capture_output=True,
                         env={**os.environ, "BOOSTBOOK_SSH_PASSWORD": "a&b%c"}).stdout
    assert out == b"a&b%c\n"


@pytest.mark.parametrize("said, ok", [
    ("OpenSSH_for_Windows_8.6p1, LibreSSL 3.4.3", True), ("OpenSSH_for_Windows_9.5p1, LibreSSL 3.8.2", True),
    ("OpenSSH_10.2p1", True), ("OpenSSH_for_Windows_8.1p1, LibreSSL 3.0.2", False),
    ("OpenSSH_for_Windows_7.7p1, LibreSSL 2.6.5", False), ("", False),
])
def test_an_old_windows_ssh_is_refused_before_connecting(said, ok):
    if ok:
        ssh_history.windows_ssh_check(said)
    else:
        with pytest.raises(ssh_history.SshError, match="Nothing was sent") as e:
            ssh_history.windows_ssh_check(said)
        assert "password was not accepted" not in str(e.value)


def test_ssh_gets_files_never_pipes():
    """Windows' own ssh (8.6) never ends with a pipe or NUL as one of its streams, though the login works."""
    code = "import os,stat,sys; print([stat.S_ISREG(os.fstat(n).st_mode) for n in (0,1,2)], len(sys.stdin.read()))"
    done = ssh_history.run_ssh([sys.executable, "-c", code], input=b"x" * 5000)
    assert done.returncode == 0 and done.stdout.split() == b"[True, True, True] 5000".split()


# ---- a write, and everything that stops one ----------------------------------------------------------------


def test_write_replaces_the_history_and_saves_the_old_one(client, monkeypatch, tmp_path):
    hu = FakeHeadUnit(tmp_path / "hu", OLD).attach(monkeypatch)
    status, body = post(client, "/api/ssh/write/check", NEW_RECORDS)
    plan = body["plan"]
    assert status == 200 and (plan["on_car"], plan["to_write"], plan["not_in_list"], plan["empty"]) == (2, 3, 0, False)
    assert hu.live.read_bytes() == OLD and os.listdir(hu.sys) == [hu.live.name], "the check changes nothing"

    status, body = write(client, NEW_RECORDS)
    assert status == 200 and body["ok"] and body["written"] == 3, body
    assert hu.live.read_bytes() == NEW
    assert hu.live.stat().st_mode & 0o777 == 0o640, "the original's mode"
    assert os.listdir(hu.sys) == [hu.live.name], "no temporary file is left"
    assert Path(body["backup"]["file"]).read_bytes() == OLD
    saved = json.loads(Path(body["backup"]["json"]).read_text())
    assert saved["format"] == "stampbook-history"
    assert [ServiceRecord.from_dict(r) for r in saved["records"]] == made_up_records()

    # The backup goes back as any imported file does, byte for byte.
    status, body = write(client, [ServiceRecord.from_dict(r) for r in saved["records"]])
    assert status == 200 and hu.live.read_bytes() == OLD


def test_fewer_records_are_counted(client, monkeypatch, tmp_path):
    FakeHeadUnit(tmp_path / "hu", NEW).attach(monkeypatch)
    one = [ServiceRecord(dt.date(2026, 2, 2), 60000, True, "TEST009", 1, [ServiceItem(1)])]
    plan = post(client, "/api/ssh/write/check", one)[1]["plan"]
    assert (plan["on_car"], plan["to_write"], plan["not_in_list"]) == (3, 1, 3)


def test_write_needs_the_check_and_an_unchanged_head_unit(client, monkeypatch, tmp_path):
    hu = FakeHeadUnit(tmp_path / "hu", OLD).attach(monkeypatch)
    status, body = post(client, "/api/ssh/write", NEW_RECORDS)
    assert status == 409 and "check what would be erased" in body["error"] and not hu.calls
    plan = post(client, "/api/ssh/write/check", NEW_RECORDS)[1]["plan"]
    both = {"seen": plan["seen"], "replacement": plan["replacement"]}
    assert post(client, "/api/ssh/write", NEW_RECORDS[:1], **both)[0] == 409, "another list than the panel showed"
    hu.live.write_bytes(NEW)
    status, body = post(client, "/api/ssh/write", NEW_RECORDS, **both)
    assert status == 409 and "has changed" in body["error"]
    assert hu.live.read_bytes() == NEW


@pytest.mark.parametrize("content, says", [
    (UNKNOWN, "layout"), (OLD[:-3], "layout"), (OLD + b"\0", "layout"), (None, "no service history file"),
])
def test_unknown_or_missing_file_is_never_replaced(client, monkeypatch, tmp_path, content, says):
    hu = FakeHeadUnit(tmp_path / "hu", content).attach(monkeypatch)
    digests = {"seen": ssh_history.digest(content or b""), "replacement": ssh_history.digest(NEW)}
    for path, extra in (("/api/ssh/write/check", {}), ("/api/ssh/write", {**digests, "allow_empty": True})):
        status, body = post(client, path, NEW_RECORDS, **extra)
        assert status == 400 and "Nothing was written" in body["error"] and says in body["error"]
    assert (hu.live.read_bytes() if hu.live.exists() else None) == content
    assert not any("cat >" in c or "mv -f" in c for c in hu.calls)


def test_a_linked_file_is_refused(client, monkeypatch, tmp_path):
    hu = FakeHeadUnit(tmp_path / "hu", OLD).attach(monkeypatch)
    real = hu.sys / "elsewhere.bin"
    hu.live.rename(real)
    hu.live.symlink_to(real)
    status, body = write(client, NEW_RECORDS)
    assert status == 400 and "link" in body["error"] and real.read_bytes() == OLD and hu.live.is_symlink()


def test_an_empty_file_needs_the_users_agreement(client, monkeypatch, tmp_path):
    hu = FakeHeadUnit(tmp_path / "hu", b"").attach(monkeypatch)
    assert post(client, "/api/ssh/write/check", NEW_RECORDS)[1]["plan"]["empty"] is True
    for extra in ({}, {"allow_empty": "yes"}, {"allow_empty": False}):
        status, body = write(client, NEW_RECORDS, **extra)
        assert status == 409 and "empty" in body["error"] and hu.live.read_bytes() == b""
    status, body = write(client, NEW_RECORDS, allow_empty=True)
    assert status == 200 and hu.live.read_bytes() == NEW


def test_a_read_that_only_came_back_empty_isnt_an_empty_file(monkeypatch, tmp_path):
    FakeHeadUnit(tmp_path / "hu", OLD).attach(monkeypatch)
    monkeypatch.setattr(ssh_history, "read_bytes", lambda *a, **k: b"")
    with pytest.raises(ssh_history.SshError, match="Nothing was written"):
        ssh_history.before_write(HOST, "pw")


@pytest.mark.parametrize("missing", ssh_history.NEEDED_COMMANDS)
def test_a_missing_command_stops_the_write(client, monkeypatch, tmp_path, missing):
    have = [c for c in ssh_history.NEEDED_COMMANDS if c != missing]
    hu = FakeHeadUnit(tmp_path / "hu", OLD, have).attach(monkeypatch)
    status, body = write(client, NEW_RECORDS)
    assert status == 400 and f"({missing})" in body["error"] and "Nothing was written" in body["error"]
    assert hu.live.read_bytes() == OLD and os.listdir(hu.sys) == [hu.live.name] and len(hu.calls) == 1


def test_a_history_the_backup_cant_hold_exactly_isnt_replaced(client, monkeypatch, tmp_path):
    odd = bytearray(OLD)
    odd[9] = 7  # a dealer flag the .json can't carry
    hu = FakeHeadUnit(tmp_path / "hu", bytes(odd)).attach(monkeypatch)
    status, body = write(client, NEW_RECORDS)
    assert status == 400 and "backup couldn't put back" in body["error"] and hu.live.read_bytes() == bytes(odd)


def test_the_head_unit_adding_a_record_meanwhile_stops_the_write(client, monkeypatch, tmp_path):
    hu = FakeHeadUnit(tmp_path / "hu", OLD).attach(monkeypatch)

    def grow(n):
        if "cat >" in hu.calls[n]:
            hu.live.write_bytes(NEW)

    hu.before_call = grow
    status, body = write(client, NEW_RECORDS[:1])
    assert status == 502 and "in the meantime" in body["error"] and "was not changed" in body["error"]
    assert hu.live.read_bytes() == NEW and not hu.temp.exists()


# The write's own commands: how many a clean one takes, after the page's check.
def calls_of_a_write(monkeypatch, tmp_path, client):
    with monkeypatch.context() as m:
        hu = FakeHeadUnit(tmp_path / "count", OLD).attach(m)
        assert write(client, NEW_RECORDS)[0] == 200
    return hu.calls


@pytest.mark.parametrize("stays_down", [True, False], ids=["link stays down", "link comes back"])
@pytest.mark.parametrize("how", ["before", "after", "half", "part1", "part2", "part3", "part4"])
def test_a_link_cut_at_any_step_leaves_a_whole_history(client, monkeypatch, tmp_path, how, stays_down):
    steps = calls_of_a_write(monkeypatch, tmp_path, client)
    assert sum("mv -f" in c for c in steps) == 1 and len(steps) >= 9
    outcomes = set()
    for n in range(len(steps)):
        with monkeypatch.context() as m:
            hu = FakeHeadUnit(tmp_path / f"cut{n}", OLD).attach(m)
            hu.cut_at, hu.cut_how, hu.stays_down = n, how, stays_down
            status, body = write(client, NEW_RECORDS)
            live = hu.live.read_bytes()
            assert live in (OLD, NEW), f"step {n}: {len(live)} bytes"
            assert hu.live.stat().st_mode & 0o777 == 0o640
            if status == 200:
                assert live == NEW
            elif live == NEW:
                assert "either the old history or the new one" in body["error"] or "was put in place" in body["error"]
            elif body.get("backup"):
                assert "was not changed" in body["error"] or "either the old history or the new one" in body["error"]
            if status == 502:  # after the backup was made: every error says where it is
                assert body["backup"]["json"] in body["error"] and body["backup"]["file"] in body["error"]
                assert Path(body["backup"]["file"]).read_bytes() == OLD
            elif status != 200:
                assert "Nothing was written" in body["error"] and live == OLD
            outcomes.add((status, live == NEW))
            # With the link back, the next write works and clears what the broken one left.
            hu.cut_at = None
            assert write(client, NEW_RECORDS)[0] == 200
            assert hu.live.read_bytes() == NEW and os.listdir(hu.sys) == [hu.live.name]
    assert (502, False) in outcomes


def test_a_full_disk_or_unwritable_folder_changes_nothing(client, monkeypatch, tmp_path):
    if os.name != "nt" and os.geteuid() == 0:
        pytest.skip("root writes anywhere")
    hu = FakeHeadUnit(tmp_path / "hu", OLD).attach(monkeypatch)
    hu.sys.chmod(0o555)
    try:
        status, body = write(client, NEW_RECORDS)
    finally:
        hu.sys.chmod(0o755)
    assert status == 502 and "was not changed" in body["error"] and body["backup"]["json"] in body["error"]
    assert hu.live.read_bytes() == OLD


# ---- a real sshd on this computer --------------------------------------------------------------------------


def free_port() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


class Sshd:
    """A real sshd with only the algorithms the head unit offers. It can't check a password without root, so a key
    logs in instead; everything else (command line, host key file, streams, exit codes) is the real thing."""

    def __init__(self, folder: Path):
        folder.mkdir(parents=True)
        self.folder, self.port, self.proc = folder, free_port(), None
        subprocess.run(["ssh-keygen", "-q", "-t", "ed25519", "-N", "", "-f", str(folder / "login")], check=True)
        shutil.copy(folder / "login.pub", folder / "authorized")
        self.new_key()

    def new_key(self):
        self.stop()
        for f in self.folder.glob("host*"):
            f.unlink()
        subprocess.run(["ssh-keygen", "-q", "-t", "rsa", "-b", "2048", "-N", "", "-f", str(self.folder / "host")], check=True)
        config = self.folder / "config"
        config.write_text("\n".join([
            f"Port {self.port}", "ListenAddress 127.0.0.1", f"HostKey {self.folder}/host", "PidFile none", "UsePAM no",
            f"AuthorizedKeysFile {self.folder}/authorized", "StrictModes no", "PasswordAuthentication no",
            "KexAlgorithms diffie-hellman-group14-sha1", "HostKeyAlgorithms ssh-rsa", "Ciphers aes128-cbc",
            "MACs hmac-sha1", ""]))
        sshd = shutil.which("sshd") or "/usr/sbin/sshd"
        # A newer sshd shuts out an address whose connections keep breaking; an older one doesn't know the option.
        patient = config.read_text() + "PerSourcePenalties no\n"
        if subprocess.run([sshd, "-t", "-f", "/dev/stdin"], input=patient, text=True, capture_output=True).returncode == 0:
            config.write_text(patient)
        self.proc = subprocess.Popen([sshd, "-D", "-e", "-f", str(config)],
                                     stderr=(self.folder / "log").open("ab"))
        for _ in range(100):
            with socket.socket() as s:
                if s.connect_ex(("127.0.0.1", self.port)) == 0:
                    return
            if self.proc.poll() is not None:
                break
            time.sleep(0.05)
        pytest.skip("sshd doesn't run here: " + (self.folder / "log").read_text()[-200:])

    def stop(self):
        if self.proc:
            self.proc.terminate()
            self.proc.wait()

    def run(self, argv, **kw):
        if "PreferredAuthentications=none" not in argv:
            argv = [argv[0], "-i", str(self.folder / "login"), "-o", "PubkeyAuthentication=yes", "-o",
                    "PreferredAuthentications=publickey", *argv[1:]]
        return ssh_history.run_ssh([a.replace("root@", f"{getpass.getuser()}@") for a in argv], **kw)


@pytest.fixture
def sshd(tmp_path):
    if os.name == "nt" or not shutil.which("ssh") or not (shutil.which("sshd") or Path("/usr/sbin/sshd").exists()):
        pytest.skip("no sshd on this computer")
    server = Sshd(tmp_path / "sshd")
    yield server
    server.stop()


@pytest.fixture
def over_sshd(monkeypatch, tmp_path, sshd):
    folder = tmp_path / "head unit"
    folder.mkdir()
    live = folder / "servicehistory.bin"
    live.write_bytes(OLD)
    monkeypatch.setattr(ssh_history, "HISTORY_PATH", str(live))
    use_port(monkeypatch, sshd, sshd.port)
    return live


REAL_EXEC, REAL_TRUST = ssh_history._exec, ssh_history.trust_head_unit


def use_port(monkeypatch, sshd, port):
    monkeypatch.setattr(ssh_history, "_exec", functools.partial(REAL_EXEC, run=sshd.run, port=port))
    monkeypatch.setattr(ssh_history, "trust_head_unit", functools.partial(REAL_TRUST, run=sshd.run, port=port))


def test_write_over_a_real_sshd(client, monkeypatch, tmp_path, over_sshd):
    monkeypatch.setitem(globals(), "HOST", "127.0.0.1")
    status, body = write(client, NEW_RECORDS)
    assert status == 200, body
    assert over_sshd.read_bytes() == NEW and os.listdir(over_sshd.parent) == [over_sshd.name]


def test_the_host_key_goes_to_the_apps_own_file(client, monkeypatch, tmp_path, sshd, over_sshd):
    """The app's folder has a space in its name on a Mac, and could have one in a user name anywhere."""
    monkeypatch.setitem(globals(), "HOST", "127.0.0.1")
    home = Path.home() / ".ssh" / "known_hosts"
    mine = home.read_bytes() if home.exists() else None
    known = web.ssh_known_hosts()
    assert " " in str(known)
    assert post(client, "/api/ssh/read")[1]["read"]["stage"] == "read"
    assert len(known.read_text().splitlines()) == 1
    assert not (tmp_path / "Application").exists(), "no stray file from a path split at its space"
    assert sorted(p.name for p in known.parent.iterdir()) == [known.name]

    # Another head unit at the same address: refused with its key named, until the user accepts it.
    sshd.new_key()
    for path, extra in (("/api/ssh/read", {}), ("/api/ssh/write/check", {"records": NEW_RECORDS})):
        status, body = post(client, path, **extra)
        assert status == 409 and "different head unit" in body["error"]
        offered = body["new_head_unit"]["fingerprint"]
        shown = subprocess.run(["ssh-keygen", "-lf", str(sshd.folder / "host.pub")], capture_output=True, text=True).stdout
        assert offered.startswith("SHA256:") and offered in shown
    status, body = post(client, "/api/ssh/trust", fingerprint="SHA256:somethingelse")
    assert status == 409 and len(known.read_text().splitlines()) == 1
    assert post(client, "/api/ssh/trust", fingerprint=offered)[0] == 200
    assert post(client, "/api/ssh/read")[1]["read"]["stage"] == "read"
    assert len(known.read_text().splitlines()) == 2, "the first car's head unit stays known"
    assert (home.read_bytes() if home.exists() else None) == mine, "the user's own known_hosts is untouched"


class Cable(threading.Thread):
    """Sits between ssh and sshd, and pulls the plug on one connection once so many bytes went to the head unit."""

    def __init__(self, port: int, connection: int, after: int):
        super().__init__(daemon=True)
        self.listener = socket.create_server(("127.0.0.1", 0))
        self.port, self.to, self.connection, self.after = self.listener.getsockname()[1], port, connection, after
        self.count = 0

    def run(self):
        while True:
            try:
                a, _ = self.listener.accept()
            except OSError:
                return
            b = socket.create_connection(("127.0.0.1", self.to))
            left = [self.after] if self.count == self.connection else None
            self.count += 1
            threading.Thread(target=self.pump, args=(a, b, left), daemon=True).start()
            threading.Thread(target=self.pump, args=(b, a, None), daemon=True).start()

    @staticmethod
    def pump(src, dst, left):
        try:
            while data := src.recv(65536):
                if left is not None:
                    data = data[: left[0]]
                    left[0] -= len(data)
                dst.sendall(data)
                if left is not None and left[0] <= 0:
                    break
        except OSError:
            pass
        for s in (src, dst):
            try:
                s.shutdown(socket.SHUT_RDWR)
            except OSError:
                pass


def test_a_cable_pulled_from_a_real_ssh_leaves_a_whole_history(client, monkeypatch, sshd, over_sshd):
    monkeypatch.setitem(globals(), "HOST", "127.0.0.1")
    many = NEW_RECORDS + [ServiceRecord(dt.date(2020, 1, 1), n, True, "TEST", 1, [ServiceItem(1)]) for n in range(1500)]
    new = b"".join(r.encode() for r in many)
    cut = 0
    for connection in range(4, 10):  # the write's own connections: check, stage, two reads, rename, last read
        for after in (0, 2500, 20000):
            over_sshd.write_bytes(OLD)
            cable = Cable(sshd.port, connection, after)
            cable.start()
            use_port(monkeypatch, sshd, cable.port)
            shutil.rmtree(web.ssh_known_hosts().parent, ignore_errors=True)  # a new port each time
            status, body = write(client, many)
            assert over_sshd.read_bytes() in (OLD, new), (connection, after, body)
            if status != 200:
                cut += 1
                assert status == 502 and body["backup"]["json"] in body["error"], body
            cable.listener.close()
    assert cut >= 6
    use_port(monkeypatch, sshd, sshd.port)
    assert write(client, many)[0] == 200
    assert over_sshd.read_bytes() == new and os.listdir(over_sshd.parent) == [over_sshd.name]


# ---- the other routes --------------------------------------------------------------------------------------


def test_meta_offers_the_ssh_part(client):
    assert "/static/ssh-history.js" in client.get("/api/meta").get_json()["page_scripts"]


def test_route_read(client, monkeypatch, tmp_path):
    FakeHeadUnit(tmp_path / "hu", OLD).attach(monkeypatch)
    status, body = post(client, "/api/ssh/read")
    assert status == 200 and body["read"]["stage"] == "read" and len(body["read"]["records"]) == 2 and body["saved"]


def test_read_reports_an_ssh_failure(monkeypatch, tmp_path):
    hu = FakeHeadUnit(tmp_path / "hu", OLD).attach(monkeypatch)
    hu.cut_at = 0
    read = ssh_history.read_history(HOST, "pw")
    assert read.stage == "ssh_failed" and "Broken pipe" in read.text
