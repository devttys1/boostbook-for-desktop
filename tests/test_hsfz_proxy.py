"""the bench proxy listens on loopback by default, lets in only allowed clients, survives a car that
doesn't answer, caps frames, closes its sockets and keeps its VIN-bearing logs out of published folders."""

import importlib.util
import socket
import struct
import threading
import time
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]
PROXY = ROOT / "tools" / "hsfz_proxy.py"
if not PROXY.exists():  # a developer tool: not in the public copy, whose tests folder this file is in
    pytest.skip("tools/hsfz_proxy.py is not in this copy", allow_module_level=True)
spec = importlib.util.spec_from_file_location("hsfz_proxy", PROXY)
proxy_mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(proxy_mod)
HEADER = struct.Struct(">IH")


def test_defaults_and_refusals(tmp_path):
    log = str(tmp_path / "s.jsonl")
    args = proxy_mod.parse_args(["192.0.2.9", log])
    assert args.bind == "127.0.0.1" and args.allow == []
    with pytest.raises(SystemExit):
        proxy_mod.parse_args(["192.0.2.9", log, "--bind", "0.0.0.0"])  # a network bind needs --allow
    assert proxy_mod.parse_args(["192.0.2.9", log, "--bind", "0.0.0.0", "--allow", "198.51.100.23"]).allow
    with pytest.raises(SystemExit):
        proxy_mod.parse_args(["192.0.2.9", log, "--allow", "not-an-address"])
    for folder in proxy_mod.PUBLISHED:
        with pytest.raises(SystemExit):
            proxy_mod.parse_args(["192.0.2.9", str(ROOT / folder / "s.jsonl")])


def test_allowed(tmp_path):
    p = proxy_mod.Proxy("192.0.2.9", str(tmp_path / "s.jsonl"), allow=["198.51.100.0/30"])
    assert p.allowed("127.0.0.1") and p.allowed("198.51.100.2")
    assert not p.allowed("198.51.100.9") and not p.allowed("203.0.113.1") and not p.allowed("junk")


def free_port():
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def test_unreachable_car_does_not_stop_the_listener(tmp_path):
    p = proxy_mod.Proxy("127.0.0.1", str(tmp_path / "s.jsonl"), diag_port=0, car_port=free_port())
    srv = p.listener()
    threading.Thread(target=p.tcp_proxy, args=(srv,), daemon=True).start()
    port = srv.getsockname()[1]
    for _ in range(2):  # the second client is still accepted (and closed) after the first failed
        with socket.create_connection(("127.0.0.1", port), timeout=5) as c:
            c.settimeout(5)
            assert c.recv(10) == b""
    srv.close()


def test_oversized_frame_closes_both_sides(tmp_path):
    p = proxy_mod.Proxy("127.0.0.1", str(tmp_path / "s.jsonl"))
    app_a, app_b = socket.socketpair()
    car_a, car_b = socket.socketpair()
    t = threading.Thread(target=p.pump, args=(app_b, car_a, "app->car", "test"))
    t.start()
    app_a.sendall(HEADER.pack(3 * 1024**3, 1))
    t.join(5)
    assert not t.is_alive()
    assert app_b.fileno() == -1 and car_a.fileno() == -1  # closed, not just shut down
    car_b.settimeout(2)
    assert car_b.recv(10) == b""  # nothing forwarded
    for s in (app_a, car_b):
        s.close()


def test_frames_are_forwarded_and_logged(tmp_path):
    log = tmp_path / "s.jsonl"
    p = proxy_mod.Proxy("127.0.0.1", str(log))
    app_a, app_b = socket.socketpair()
    car_a, car_b = socket.socketpair()
    threading.Thread(target=p.pump, args=(app_b, car_a, "app->car", "test"), daemon=True).start()
    frame = HEADER.pack(5, 1) + bytes.fromhex("f4632210 01".replace(" ", ""))
    app_a.sendall(frame)
    car_b.settimeout(2)
    assert car_b.recv(64) == frame
    app_a.close()
    deadline = time.monotonic() + 2
    while "2210" not in log.read_text() and time.monotonic() < deadline:
        time.sleep(0.02)
    assert '"dir": "app->car"' in log.read_text()
    car_b.close()
