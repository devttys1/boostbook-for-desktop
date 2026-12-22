"""A fake ENET gateway + head unit for development without a car.

It implements only what this tool sends: erase/add routines, ECU reset,
session changes, CBS reads and the DME and cluster CBS resets, and negative responses for everything else. It does NOT model how a real head unit
answers read requests, because that is unknown: the history export (F020) is refused unless a test gives the head
unit an answer and a file to serve.
"""

from __future__ import annotations

import socket
import socketserver
import struct
import threading

from .hsfz import CTRL_ACK, CTRL_DIAG, HEADER
from .records import RecordError, ServiceRecord

HEAD_UNIT = 0x63
KOMBI = 0x60
DME = 0x12
DSC = 0x29

# CBS slots as read from a real F-series cluster (oil overdue by 3000 km), plus
# made-up wear-sensor brake-pad slots (0x4102, 0x4106) in the documented layout.
CBS_SAMPLE = {
    0x4101: "0001 0006 000f 000c fed4 0019 000c 0b03 00000000",
    0x4102: "0002 fd05 001e 0000 7d00 0000 0000 0903 00000000",
    0x4106: "0006 fd03 001e 0000 7d00 0000 0000 0903 00000000",
    0x4103: "0003 0003 0000 0018 0000 0019 000b 0a03 00000000",
    0x4120: "0020 0088 0000 0000 0000 001a 0001 0a03 00000000",
    0x4164: "0064 1e02 003c 0030 0a8c 001b 000c 0b03 00000000",
    0x4104: "ffff ffff ffff ffff ffff ffff ffff ffff ffffffff",
}


# Which simulated unit keeps (and answers 22 10 01 for) which CBS item, as cbs.RESET_ECU says.
KOMBI_ITEMS = (0x03, 0x20, 0x64)
DSC_ITEMS = (0x02, 0x06)


def block_record(slot: bytes) -> bytes:
    """A cluster slot (0x41xx layout) as one 12-byte item of a unit's 22 10 01 answer (the read layout
    in cbs.py). Made up for the simulator: only the DME's answer has been seen on a car."""
    code, avail, count, dist_iv, _months, dist, year, month = struct.unpack_from(">HBBHHhHH", slot)
    return bytes([code, (dist >> 8) & 0xFF, dist & 0xFF, 0x01, count & 0x7F, min(avail, 100), dist_iv & 0xFF,
                  month & 0x0F, year & 0x3F, 0x0C, 0x00, 0x00])


class SimulatedKombi:
    """CBS slots from CBS_SAMPLE; a CBS reset write updates availability and the reset count."""

    def __init__(self) -> None:
        self.cbs = {did: bytes.fromhex(data.replace(" ", "")) for did, data in CBS_SAMPLE.items()}
        self.writes: list[bytes] = []

    def block(self, codes) -> bytes:
        return b"".join(block_record(self.cbs[0x4100 + c]) for c in codes if 0x4100 + c in self.cbs)

    def handle(self, uds: bytes) -> bytes:
        if uds == bytes.fromhex("221001"):
            return bytes.fromhex("621001") + self.block(KOMBI_ITEMS)
        if uds[0] == 0x22 and len(uds) == 3:
            did = int.from_bytes(uds[1:3], "big")
            if did in self.cbs:
                return bytes([0x62]) + uds[1:3] + self.cbs[did]
        if uds[:3] == bytes.fromhex("2E1001") and len(uds) == 15:
            self.writes.append(uds[3:])
            self.mirror(uds)
            return bytes.fromhex("6E1001")
        return bytes([0x7F, uds[0], 0x31])

    def mirror(self, uds: bytes) -> None:
        """Apply a CBS reset write (`2E 10 01 …`) to the item's slot."""
        slot = 0x4100 + uds[4]
        if slot in self.cbs:
            record = bytearray(self.cbs[slot])
            if uds[5] <= 150:
                record[2] = uds[5]
            if uds[6] == 31:
                record[3] = (record[3] & 0x80) | ((record[3] & 0x7F) + 1)
            self.cbs[slot] = bytes(record)


class SimulatedDme:
    """Answers 22 10 01 with an engine-oil block in the read layout (oil overdue, 6 services, as the cluster
    sample shows) and applies a reset write to it: 100 %, one more service."""

    def __init__(self) -> None:
        self.cbs = bytes.fromhex("01 fe d4 01 06 00 0f 0c 19 0c 00 00")
        self.writes: list[bytes] = []

    def handle(self, uds: bytes) -> bytes:
        if uds == bytes.fromhex("221001"):
            return bytes.fromhex("621001") + self.cbs
        if uds[:3] == bytes.fromhex("2E1001") and len(uds) > 3:
            self.writes.append(uds[3:])
            block = bytearray(self.cbs)
            if len(uds) == 15 and uds[4] == block[0]:
                if uds[5] <= 150:
                    block[5] = uds[5]
                if uds[6] == 31:
                    block[4] += 1
            self.cbs = bytes(block)
            return bytes.fromhex("6E1001")
        return bytes([0x7F, uds[0], 0x31])


class SimulatedDsc:
    """Lists the brake pads it owns in 22 10 01 (made up, from the cluster sample) and accepts their reset."""

    def __init__(self, kombi: SimulatedKombi | None = None) -> None:
        self.kombi = kombi
        self.writes: list[bytes] = []

    def handle(self, uds: bytes) -> bytes:
        if uds == bytes.fromhex("221001") and self.kombi:
            return bytes.fromhex("621001") + self.kombi.block(DSC_ITEMS)
        if uds[:3] == bytes.fromhex("2E1001") and len(uds) == 15:
            self.writes.append(uds[3:])
            return bytes.fromhex("6E1001")
        return bytes([0x7F, uds[0], 0x31])


class SimulatedHeadUnit:
    def __init__(self) -> None:
        self.records: list[ServiceRecord] = []
        # Tests: refuse adds once this many records are stored (a write that stops after the erase).
        self.refuse_adds_after: int | None = None
        self.resets = 0
        self.session = 0x01
        self.sessions: list[int] = []
        self.lock = threading.Lock()
        # Tests only: what follows 71 01 F0 20 in the export's answer, the file a 38 04 then serves (in blocks
        # of `block_size`), and the NRC each step answers instead. None: refused, as an unknown request is.
        self.export_answer: bytes | None = None
        self.export_refusal: int | None = None
        self.history_file: bytes | None = None
        self.file_refusal: int | None = None
        self.block_size = 64
        self._offset = 0
        self.file_names: list[bytes] = []

    def _read(self, uds: bytes) -> bytes | None:
        """The history export and the file read, when a test set them up; None for anything else."""
        if uds == bytes.fromhex("3101F02000") and (self.export_answer is not None or self.export_refusal):
            if self.export_refusal:
                return bytes([0x7F, 0x31, self.export_refusal])
            return bytes.fromhex("7101F020") + self.export_answer
        if uds[:2] == bytes.fromhex("3804") and self.history_file is not None:
            if self.file_refusal:
                return bytes([0x7F, 0x38, self.file_refusal])
            n = int.from_bytes(uds[2:4], "big")
            self.file_names.append(uds[4 : 4 + n])
            self._offset = 0
            size = len(self.history_file).to_bytes(2, "big")
            # lengthFormatIdentifier 0x20: a 2-byte maxNumberOfBlockLength (SID + counter + data); format 00; sizes u16.
            return bytes([0x78, 0x04, 0x20]) + (self.block_size + 2).to_bytes(2, "big") + b"\x00\x00\x02" + size + size
        if uds[:1] == b"\x36" and len(uds) == 2 and self.history_file is not None:
            chunk = self.history_file[self._offset : self._offset + self.block_size]
            if not chunk:
                return bytes([0x7F, 0x36, 0x24])
            self._offset += len(chunk)
            return bytes([0x76, uds[1]]) + chunk
        if uds == b"\x37" and self.history_file is not None:
            return b"\x77"
        return None

    def handle(self, uds: bytes) -> bytes | None:
        with self.lock:
            read = self._read(uds)
            if read is not None:
                return read
            if uds[:4] == bytes.fromhex("3101A080"):
                self.records.clear()
                return bytes.fromhex("7101A08001")
            if uds[:4] == bytes.fromhex("3101A081"):
                if self.refuse_adds_after is not None and len(self.records) >= self.refuse_adds_after:
                    return bytes.fromhex("7101A08102")  # Out of memory
                try:
                    self.records.append(ServiceRecord.decode(uds[4:]))
                except (RecordError, ValueError):
                    return bytes.fromhex("7101A08103")
                return bytes.fromhex("7101A08101")
            if uds[0] == 0x10 and len(uds) == 2 and uds[1] in (0x01, 0x03, 0x42):
                if uds[1] == 0x42 and self.session != 0x03:
                    return bytes.fromhex("7F1022")
                self.session = uds[1]
                self.sessions.append(uds[1])
                return bytes([0x50, uds[1]]) + bytes.fromhex("012B01F4")
            if uds == bytes.fromhex("3E00"):
                return bytes.fromhex("7E00")
            if uds == bytes.fromhex("3E80"):
                return None  # TesterPresent with its suppress bit: no answer
            if uds == bytes.fromhex("1101"):
                self.resets += 1
                return bytes.fromhex("5101")
            return bytes([0x7F, uds[0], 0x11 if uds[0] not in (0x22, 0x31) else 0x31])


class _Handler(socketserver.BaseRequestHandler):
    def handle(self) -> None:
        sock = self.request
        # The acknowledgement and the answer are two small writes: with Nagle's algorithm the answer
        # waited for the client's delayed ACK of the first, 40 ms a request on Linux, so the 127 reads
        # of Read CBS took over 5 s in CI. The client (hsfz.py) sets the same.
        sock.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
        hu: SimulatedHeadUnit = self.server.head_unit
        while True:
            header = _recv_exact(sock, HEADER.size)
            if not header:
                return
            length, control = HEADER.unpack(header)
            payload = _recv_exact(sock, length)
            if payload is None or control != CTRL_DIAG or len(payload) < 3:
                continue
            tester, target, uds = payload[0], payload[1], payload[2:]
            sock.sendall(HEADER.pack(len(payload), CTRL_ACK) + payload)
            ecu = {HEAD_UNIT: hu, KOMBI: self.server.kombi, DME: self.server.dme, DSC: self.server.dsc}.get(target)
            if ecu is None:
                continue
            reply = ecu.handle(uds)
            if reply is None:
                continue  # asked for no answer (3E 80)
            if target in (DME, DSC) and reply[:1] == b"\x6e":
                self.server.kombi.mirror(uds)  # the cluster displays items other ECUs own
            response = bytes([target, tester]) + reply
            sock.sendall(HEADER.pack(len(response), CTRL_DIAG) + response)


def _recv_exact(sock, n: int) -> bytes | None:
    buf = b""
    while len(buf) < n:
        chunk = sock.recv(n - len(buf))
        if not chunk:
            return None
        buf += chunk
    return buf


class _Server(socketserver.ThreadingTCPServer):
    allow_reuse_address = True
    daemon_threads = True


def start(host: str = "127.0.0.1", port: int = 0) -> tuple[_Server, SimulatedHeadUnit]:
    """Start the simulator in a background thread; returns (server, head_unit)."""
    server = _Server((host, port), _Handler)
    server.head_unit = SimulatedHeadUnit()
    server.kombi = SimulatedKombi()
    server.dme = SimulatedDme()
    server.dsc = SimulatedDsc(server.kombi)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    return server, server.head_unit
