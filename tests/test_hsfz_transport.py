"""the HSFZ client against a misbehaving peer: time-out, close mid-frame, endless "pending",
a stale answer, an oversized frame, and identification replies from the wrong sender or with a bad VIN."""

import socket
import struct
import threading
import time

import pytest

from bmw_service_manager import hsfz
from bmw_service_manager.hsfz import HEADER, HsfzClient, HsfzError, echoes, parse_ident_reply, valid_vin


def diag(src: int, dst: int, uds: bytes) -> bytes:
    payload = bytes([src, dst]) + uds
    return HEADER.pack(len(payload), hsfz.CTRL_DIAG) + payload


class Peer:
    """A one-connection TCP peer that answers the first request with the frames `script` returns."""

    def __init__(self, script):
        self.srv = socket.socket()
        self.srv.bind(("127.0.0.1", 0))
        self.srv.listen(1)
        self.port = self.srv.getsockname()[1]
        self.script = script
        self.stop = threading.Event()
        threading.Thread(target=self.run, daemon=True).start()

    def run(self):
        conn, _ = self.srv.accept()
        with conn:
            conn.recv(4096)
            try:
                self.script(conn, self.stop)
            except OSError:
                pass
            self.stop.wait(5)

    def close(self):
        self.stop.set()
        self.srv.close()


@pytest.fixture
def peer():
    peers = []

    def make(script):
        p = Peer(script)
        peers.append(p)
        return p

    yield make
    for p in peers:
        p.close()


def test_silence_times_out(peer):
    p = peer(lambda conn, stop: None)
    with HsfzClient("127.0.0.1", p.port, timeout=0.3) as c, pytest.raises(HsfzError, match="timed out"):
        c.request(0x63, bytes.fromhex("22F190"))


def test_close_mid_frame(peer):
    p = peer(lambda conn, stop: (conn.sendall(HEADER.pack(10, hsfz.CTRL_DIAG) + b"\x63\xf4\x62"), conn.close()))
    with HsfzClient("127.0.0.1", p.port, timeout=1) as c, pytest.raises(HsfzError, match="closed"):
        c.request(0x63, bytes.fromhex("22F190"))


def test_endless_pending_hits_the_overall_deadline(peer):
    def pending_forever(conn, stop):
        while not stop.is_set():
            conn.sendall(diag(0x63, 0xF4, bytes.fromhex("7F2278")))
            time.sleep(0.05)

    p = peer(pending_forever)
    start = time.monotonic()
    with HsfzClient("127.0.0.1", p.port, timeout=0.5, pending_timeout=0.5, deadline=1.0) as c:
        c_max = hsfz.MAX_PENDING
        hsfz.MAX_PENDING = 10_000  # so the deadline, not the count, ends it
        try:
            with pytest.raises(HsfzError, match="within 1 s"):
                c.request(0x63, bytes.fromhex("22F190"))
        finally:
            hsfz.MAX_PENDING = c_max
    assert time.monotonic() - start < 3


def test_endless_pending_hits_the_count(peer):
    def pending_forever(conn, stop):
        for _ in range(hsfz.MAX_PENDING + 5):
            conn.sendall(diag(0x63, 0xF4, bytes.fromhex("7F2278")))

    p = peer(pending_forever)
    with HsfzClient("127.0.0.1", p.port, timeout=1) as c, pytest.raises(HsfzError, match="pending"):
        c.request(0x63, bytes.fromhex("22F190"))


def test_acks_and_other_units_do_not_extend_the_deadline(peer):
    def chatter(conn, stop):
        while not stop.is_set():
            conn.sendall(HEADER.pack(0, hsfz.CTRL_ACK) + diag(0x40, 0xF4, bytes.fromhex("62F190")))
            time.sleep(0.05)

    p = peer(chatter)
    with HsfzClient("127.0.0.1", p.port, timeout=0.5, deadline=1.0) as c, pytest.raises(HsfzError, match="within"):
        c.request(0x63, bytes.fromhex("22F190"))


def test_stale_answer_is_skipped(peer):
    # An answer to an earlier 22 AAAA (and a refusal of an earlier 2E) arrives first; only 62 1001 is ours.
    p = peer(lambda conn, stop: conn.sendall(
        diag(0x63, 0xF4, bytes.fromhex("62AAAA01")) + diag(0x63, 0xF4, bytes.fromhex("7F2E31"))
        + diag(0x63, 0xF4, bytes.fromhex("62100142"))))
    with HsfzClient("127.0.0.1", p.port, timeout=1) as c:
        assert c.request(0x63, bytes.fromhex("221001")) == bytes.fromhex("62100142")


def test_oversized_frame_is_refused(peer):
    p = peer(lambda conn, stop: conn.sendall(struct.pack(">IH", 3 * 1024**3, hsfz.CTRL_DIAG)))
    with HsfzClient("127.0.0.1", p.port, timeout=1) as c:
        with pytest.raises(HsfzError, match="too large"):
            c.request(0x63, bytes.fromhex("22F190"))
        with pytest.raises(HsfzError, match="not connected"):
            c.request(0x63, bytes.fromhex("22F190"))


def test_echo_rules():
    assert echoes(bytes.fromhex("221001"), bytes.fromhex("62100100"))
    assert not echoes(bytes.fromhex("221001"), bytes.fromhex("62AAAA00"))
    assert echoes(bytes.fromhex("2E1001FF"), bytes.fromhex("6E1001"))
    assert not echoes(bytes.fromhex("2E1001FF"), bytes.fromhex("6E1002"))
    assert echoes(bytes.fromhex("3101A081"), bytes.fromhex("7101A08101"))
    assert not echoes(bytes.fromhex("3101A081"), bytes.fromhex("7101A08001"))
    assert echoes(bytes.fromhex("1003"), bytes.fromhex("5003"))
    assert not echoes(bytes.fromhex("1003"), bytes.fromhex("5001"))
    assert echoes(bytes.fromhex("1101"), bytes.fromhex("5101"))
    assert echoes(bytes.fromhex("3E80"), bytes.fromhex("7E00"))


def ident(vin: str) -> bytes:
    body = f"DIAGADR10BMWMAC001A37000000BMWVIN{vin}".encode()
    return HEADER.pack(len(body), hsfz.CTRL_VEHICLE_IDENT) + body


def test_vin_is_validated():
    good = "WBA00000SAMPLE001"
    assert valid_vin(good)
    for bad in ("WBA00000SAMPLE00", "WBAO0000SAMPLE001", "wba00000sample001", "WBA00000SAMPLE00\x00"):
        assert not valid_vin(bad)
    assert parse_ident_reply("192.0.2.1", ident(good)).vin == good
    assert parse_ident_reply("192.0.2.1", ident("<script>alert(1)")).vin == ""


def test_identify_ignores_other_senders(monkeypatch):
    # A gateway at 127.0.0.1:<port> stands in for 6811; a second socket answers from another port first.
    gw = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    gw.bind(("127.0.0.1", 0))
    other = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    other.bind(("127.0.0.1", 0))
    monkeypatch.setattr(hsfz, "DISCOVERY_PORT", gw.getsockname()[1])

    def answer():
        _, addr = gw.recvfrom(64)
        other.sendto(ident("WBA00000SAMPLE006"), addr)
        time.sleep(0.05)
        gw.sendto(ident("WBA00000SAMPLE001"), addr)

    threading.Thread(target=answer, daemon=True).start()
    try:
        v = hsfz.identify("127.0.0.1", timeout=1.0)
        assert v is not None and v.vin == "WBA00000SAMPLE001"
    finally:
        gw.close()
        other.close()
