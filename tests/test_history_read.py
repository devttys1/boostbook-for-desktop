"""reading the head unit's own service history (experimental, not yet tested on a car).

`31 01 F0 20 00` makes an NBT Evo export its history to a file and answer with the file's name; the file is then read
with ISO 14229-1 ReadFile (38 04, 36 blocks, 37). A fake head unit stands in for the car. Every record here is made
up: no real car, VIN or dealer number."""

import datetime as dt
import json
from pathlib import Path

import pytest

from bmw_service_manager import simulator
from bmw_service_manager.headunit import (
    HeadUnit,
    file_read_request,
    history_export_request,
    parse_export_answer,
    parse_file_read_answer,
    parse_history_file,
    read_request_allowed,
    routine_results_request,
    transfer_data_request,
    transfer_exit_request,
)
from bmw_service_manager.hsfz import HsfzError, NegativeResponse
from bmw_service_manager.records import ServiceItem, ServiceRecord
from bmw_service_manager.web import create_app

OWN = "http://127.0.0.1:8800"
NAME = b"/tmp/servicehistory.dat"


def made_up_records() -> list[ServiceRecord]:
    return [
        ServiceRecord(dt.date(2024, 3, 5), 20000, True, "TEST001", 1, [ServiceItem(1), ServiceItem(4)]),
        ServiceRecord(dt.date(2025, 6, 7), 41000, False, "", 2, [ServiceItem(3, 2, 1500, 2)]),
    ]


def made_up_file() -> bytes:
    return b"".join(r.encode() for r in made_up_records())


class FakeHeadUnit:
    """Answers as the HSFZ client does: the positive answer, or NegativeResponse. Records every request."""

    def __init__(self, export=b"\x00" + NAME, file=None, block=16, give_size=True, export_nrc=None, file_nrc=None,
                 fail_at_block=None, results=None, export_times_out=False, extended_nrc=0x22, extended_times_out=False,
                 extended_export=None, extended_results=None, default_times_out=False):
        self.export, self.file, self.block, self.give_size = export, file, block, give_size
        self.export_nrc, self.file_nrc, self.fail_at_block = export_nrc, file_nrc, fail_at_block
        # the bytes after 71 03 F0 20 for a RequestRoutineResults answer (None = the unit refuses 31 03);
        # export_times_out: the export times out at the gateway (engine off).
        self.results, self.export_times_out = results, export_times_out
        # the extended session. 10 03 refused with extended_nrc (None: accepted); in it the
        # export answers extended_export (None: as export) and 31 03 extended_results (None: refused, NRC 0x31).
        self.extended_nrc, self.extended_times_out = extended_nrc, extended_times_out
        self.extended_export, self.extended_results = extended_export, extended_results
        self.default_times_out = default_times_out
        self.session = 0x01
        self.sent: list[bytes] = []
        self.offset = 0

    def request(self, target, uds):
        assert target == 0x63
        self.sent.append(bytes(uds))
        if uds == bytes.fromhex("1003"):
            if self.extended_times_out:
                raise HsfzError("timed out waiting for the gateway")
            if self.extended_nrc:
                raise NegativeResponse(0x10, self.extended_nrc)
            self.session = 0x03
            return bytes.fromhex("500300 3201f4")
        if uds == bytes.fromhex("1001"):
            if self.default_times_out:
                raise HsfzError("timed out waiting for the gateway")
            self.session = 0x01
            return bytes.fromhex("500100 3201f4")
        if uds == bytes.fromhex("3e80"):
            raise HsfzError("timed out waiting for the gateway")  # no answer, as asked
        if uds == bytes.fromhex("3101f02000"):
            if self.export_times_out:
                raise HsfzError("timed out waiting for the gateway")
            if self.export_nrc:
                raise NegativeResponse(0x31, self.export_nrc)
            extended = self.extended_export if self.session == 0x03 and self.extended_export is not None else self.export
            return bytes.fromhex("7101f020") + extended
        if uds == bytes.fromhex("3103f020"):   # RequestRoutineResults
            results = self.extended_results if self.session == 0x03 else self.results
            if results is None:
                raise NegativeResponse(0x31, 0x31)
            return bytes.fromhex("7103f020") + results
        if uds[:2] == bytes.fromhex("3804"):
            if self.file_nrc or self.file is None:
                raise NegativeResponse(0x38, self.file_nrc or 0x31)
            size = len(self.file).to_bytes(4, "big")
            # Whole-byte lengthFormatIdentifier this time (2), sizes as 4 bytes; or no sizes at all.
            tail = b"\x00\x00\x04" + size + size if self.give_size else b"\x00"
            return bytes([0x78, 0x04, 0x02]) + (self.block + 2).to_bytes(2, "big") + tail
        if uds[0] == 0x36:
            if self.fail_at_block == uds[1]:
                raise HsfzError("timed out waiting for the gateway")
            chunk = self.file[self.offset : self.offset + self.block]
            if not chunk:
                raise NegativeResponse(0x36, 0x24)
            self.offset += len(chunk)
            return bytes([0x76, uds[1]]) + chunk
        if uds == b"\x37":
            return b"\x77"
        raise NegativeResponse(uds[0], 0x11)


# ---- the request bytes -------------------------------------------------------------------------------------


def test_request_bytes():
    assert history_export_request() == bytes.fromhex("3101f02000")
    assert routine_results_request() == bytes.fromhex("3103f020")
    assert file_read_request(b"/a") == bytes.fromhex("38 04 00 02 2f 61 00")
    assert transfer_data_request(1) == bytes.fromhex("3601")
    assert transfer_data_request(0x100) == bytes.fromhex("3600")
    assert transfer_exit_request() == bytes.fromhex("37")


def test_only_read_requests_are_allowed():
    allowed = [history_export_request(), routine_results_request(), file_read_request(NAME),
               transfer_data_request(7), transfer_exit_request(),
               bytes.fromhex("1003"), bytes.fromhex("1001"), bytes.fromhex("3e80")]  # the extended session
    assert all(read_request_allowed(r) for r in allowed)
    refused = [
        bytes.fromhex("2701"), bytes.fromhex("2702") + b"\x00" * 4,  # SecurityAccess
        bytes.fromhex("3101a080"), bytes.fromhex("3101a081") + made_up_file()[:27],  # erase, add
        bytes.fromhex("3101f02001"), bytes.fromhex("3102f020"), bytes.fromhex("3103f02000"),  # another F020 use (31 03 F0 20 itself is allowed)
        bytes.fromhex("1002"), bytes.fromhex("1041"), bytes.fromhex("1042"), bytes.fromhex("100300"),  # other sessions
        bytes.fromhex("3e00"), bytes.fromhex("3e8000"), bytes.fromhex("1101"), bytes.fromhex("1103"),  # 3E with an answer, reset
        bytes.fromhex("2ef190") + b"X" * 17, bytes.fromhex("3d"), bytes.fromhex("34"),
        bytes([0x38, 0x01, 0x00, 0x02]) + b"/a" + b"\x00\x01\x10\x10", bytes([0x38, 0x02, 0x00, 0x02]) + b"/a",  # add, delete
        bytes([0x38, 0x03, 0x00, 0x02]) + b"/a\x00\x01\x10\x10", bytes([0x38, 0x05, 0x00, 0x02]) + b"/a",  # replace, dir
        bytes([0x38, 0x04, 0x00, 0x05]) + b"/a\x00",  # a length that lies
        bytes.fromhex("360102"),  # TransferData carrying data is a download (a write)
    ]
    assert not [r.hex(" ") for r in refused if read_request_allowed(r)]


def extended_scenarios() -> list[FakeHeadUnit]:
    """the extended session: the name in its export; in its results; neither (31 03 refused
    in it); 10 03 times out; the name, then 38 04 refused; 10 01 times out."""
    return [
        FakeHeadUnit(export=b"", file=made_up_file(), extended_nrc=None, extended_export=NAME),
        FakeHeadUnit(export=b"", file=made_up_file(), extended_nrc=None, extended_results=NAME),
        FakeHeadUnit(export=b"", extended_nrc=None),
        FakeHeadUnit(export=b"", extended_times_out=True),
        FakeHeadUnit(export=b"", extended_nrc=None, extended_export=NAME, file_nrc=0x33),
        FakeHeadUnit(export=b"", extended_nrc=None, default_times_out=True),
    ]


def every_scenario_requests() -> list[bytes]:
    sent = []
    for fake in (
        FakeHeadUnit(file=made_up_file()),
        FakeHeadUnit(file=made_up_file(), give_size=False),
        FakeHeadUnit(export_nrc=0x31),
        FakeHeadUnit(file_nrc=0x33),
        FakeHeadUnit(file=made_up_file(), fail_at_block=2),
        FakeHeadUnit(file=b"\x01\x02\x03"),
        FakeHeadUnit(export=b"\x01"),
        FakeHeadUnit(export=b"", results=NAME, file=made_up_file()),  # the name comes from 31 03 F0 20
        FakeHeadUnit(export=b""),  # an F48's NBT Evo — no name on the export or its results
        *extended_scenarios(),
    ):
        HeadUnit(fake).read_history()
        sent += fake.sent
    return sent


def test_the_read_sends_only_allowed_requests():
    sent = every_scenario_requests()
    assert sent and all(read_request_allowed(r) for r in sent)
    sids = {r[0] for r in sent}
    assert sids <= {0x10, 0x31, 0x36, 0x37, 0x38, 0x3E}
    assert not [r for r in sent if r[0] == 0x10 and r not in (bytes.fromhex("1003"), bytes.fromhex("1001"))]
    assert not [r for r in sent if r[0] == 0x3E and r != bytes.fromhex("3e80")]
    # 31 is only the F020 export or its RequestRoutineResults.
    assert not [r for r in sent if r[0] == 0x31 and r not in (history_export_request(), routine_results_request())]
    assert not [r for r in sent if r[0] == 0x38 and r[1] != 0x04]


# ---- the answers ------------------------------------------------------------------------------------------


@pytest.mark.parametrize("after, name, how", [
    (NAME, NAME, "the name alone"),
    (NAME + b"\x00\x00", NAME, "the name alone"),
    (bytes([len(NAME)]) + NAME, NAME, "length byte, then the name"),
    (len(NAME).to_bytes(2, "big") + NAME, NAME, "two bytes (a 16-bit length, or status 0x00 and a length byte), then the name"),
    (b"\x01\x00" + b"x" * 256, b"x" * 256, "16-bit length, then the name"),
    (b"\x00" + NAME, NAME, "status byte, then the name"),
    (b"\x01" + NAME + b"\x00", NAME, "status byte, then the name"),
    (b"\x01" + bytes([len(NAME)]) + NAME, NAME, "status byte, length byte, then the name"),
    (b"", None, "no bytes after the routine ID"),
    (b"\x00", None, "no bytes after the routine ID"),
    (b"\x01", None, "no ASCII file name in the answer"),
    (b"\x01\x02\x03", None, "no ASCII file name in the answer"),
])
def test_file_name_in_the_export_answer(after, name, how):
    got = parse_export_answer(bytes.fromhex("7101f020") + after)
    assert (got.name, got.how) == (name, how)


def test_file_read_answer_both_length_formats():
    nibble = parse_file_read_answer(bytes.fromhex("78 04 20 00 82 00 00 02 01 2c 01 2c"))
    assert (nibble.max_block, nibble.data_format, nibble.size, nibble.compressed_size) == (0x82, 0, 300, 300)
    whole = parse_file_read_answer(bytes.fromhex("78 04 02 04 02 00 00 04 00 00 00 30 00 00 00 30"))
    assert (whole.max_block, whole.size) == (0x402, 0x30)
    bare = parse_file_read_answer(bytes.fromhex("78 04 01 40"))
    assert (bare.max_block, bare.size) == (0x40, None)
    assert parse_file_read_answer(bytes.fromhex("78 04")).max_block is None


def test_history_file_layout():
    records, problem = parse_history_file(made_up_file())
    assert problem is None
    assert [r for r, _ in records] == made_up_records()
    assert [flag for _, flag in records] == [1, 0]
    # A flag of 2 (the car test's record D) is kept as it came, not folded into "independent".
    odd = bytearray(made_up_records()[0].encode())
    odd[9] = 2
    records, problem = parse_history_file(bytes(odd))
    assert problem is None and records[0][1] == 2 and records[0][0].dealer_number == "TEST001"
    for bad in (made_up_file()[:-3], made_up_file() + b"\x00", b"", b"\x00" * 19):
        assert parse_history_file(bad)[1]


# ---- the read against a fake head unit ---------------------------------------------------------------------


def test_positive_answer_file_name_and_file_read():
    fake = FakeHeadUnit(file=made_up_file(), block=16)
    read = HeadUnit(fake).read_history()
    assert read.stage == "read", read.text
    assert read.filename == NAME.decode()
    assert fake.sent[1] == file_read_request(NAME)
    assert read.data == made_up_file() and read.file_size == len(made_up_file())
    assert [r for r, _ in read.records] == made_up_records()
    blocks = [r for r in fake.sent if r[0] == 0x36]
    assert [b[1] for b in blocks] == list(range(1, len(blocks) + 1))
    assert fake.sent[-1] == b"\x37"
    d = read.to_dict()
    assert d["bytes"] == len(made_up_file()) and d["records"][1]["dealer_flag"] == 0 and d["hex_dump"] == ""
    # Every request and answer is in the steps, in hex.
    assert [s.request for s in read.steps] == [r.hex(" ") for r in fake.sent]
    assert read.steps[0].response.startswith("71 01 f0 20")


def test_file_without_a_size_ends_at_the_refusal():
    fake = FakeHeadUnit(file=made_up_file(), give_size=False)
    read = HeadUnit(fake).read_history()
    assert read.stage == "read" and read.file_size is None
    assert [r for r, _ in read.records] == made_up_records()
    assert "end of the file" in read.steps[-2].detail


def test_nrc_on_the_export_stops_there():
    fake = FakeHeadUnit(export_nrc=0x31)
    read = HeadUnit(fake).read_history()
    assert read.stage == "export_refused"
    assert "7F 31 31 requestOutOfRange" in read.text
    assert fake.sent == [history_export_request()]
    assert read.steps[0].response == "7f 31 31" and not read.steps[0].ok


def test_nrc_on_the_file_read_keeps_the_export_answer():
    fake = FakeHeadUnit(file_nrc=0x33)
    read = HeadUnit(fake).read_history()
    assert read.stage == "file_refused"
    assert "7F 38 33 securityAccessDenied" in read.text and "can't fetch it yet" in read.text
    assert read.filename == NAME.decode() and read.export_answer == bytes.fromhex("7101f020") + b"\x00" + NAME
    assert fake.sent == [history_export_request(), file_read_request(NAME)]  # no 36, no 37, nothing else


def test_transfer_that_breaks_off_keeps_what_came_and_ends_the_transfer():
    fake = FakeHeadUnit(file=made_up_file(), block=16, fail_at_block=2)
    read = HeadUnit(fake).read_history()
    assert read.stage == "file_failed" and read.data == made_up_file()[:16]
    assert fake.sent[-1] == b"\x37"


def test_bytes_not_in_the_record_layout_give_a_hex_dump():
    read = HeadUnit(FakeHeadUnit(file=b"\x01\x02\x03")).read_history()
    assert read.stage == "not_records" and read.records is None and read.data == b"\x01\x02\x03"
    assert read.to_dict()["hex_dump"].startswith("000000  01 02 03")


def test_export_answer_with_no_file_name():
    read = HeadUnit(FakeHeadUnit(export=b"\x01")).read_history()
    assert read.stage == "no_file_name" and read.data is None


def test_name_from_routine_results_then_the_file():
    # the export answer carries no name, but RequestRoutineResults (31 03 F0 20) does; then the file reads.
    fake = FakeHeadUnit(export=b"", results=NAME, file=made_up_file())
    read = HeadUnit(fake).read_history()
    assert read.stage == "read" and read.filename == NAME.decode()
    assert read.filename_how.startswith("31 03 F0 20:")
    assert read.results_answer == bytes.fromhex("7103f020") + NAME
    assert [r for r, _ in read.records] == made_up_records()
    assert fake.sent[:3] == [history_export_request(), routine_results_request(), file_read_request(NAME)]


def test_no_name_on_the_export_or_its_results_shows_the_plain_message():
    # an F48's NBT Evo on 7 Dec — bare 71 01 F0 20, and 31 03 F0 20 refused too.
    fake = FakeHeadUnit(export=b"")
    read = HeadUnit(fake).read_history()
    assert read.stage == "no_file_name" and read.data is None and read.records is None
    assert "only to iDrive itself" in read.text and "can't fetch the history yet" in read.text
    assert fake.sent == [history_export_request(), routine_results_request(), bytes.fromhex("1003"), bytes.fromhex("1001")]
    # it says what the head unit did, and keeps the refusal so it isn't asked again.
    assert read.results_refused == "7F 31 31 requestOutOfRange" and read.results_skipped is None
    assert "turned down the request for the export's results (31 03 F0 20: 7F 31 31 requestOutOfRange)" in read.text
    assert "won't be asked for them again" in read.text
    # the extended session was tried, refused: said, kept, and 10 01 sent anyway.
    assert read.extended_refused == "10 03: 7F 10 22 conditionsNotCorrect" and read.extended_failed is None
    assert "extended diagnostic session didn't help either (10 03: 7F 10 22 conditionsNotCorrect)" in read.text
    assert "won't be tried again for this car" in read.text and "didn't confirm" not in read.text
    assert read.session_end.startswith("50 01")


def test_results_refused_before_are_not_asked_again():
    # the X1's NBT Evo refused 31 03 F0 20 on 8 Dec (7F 31 31), and here the extended session before too: the
    # next read sends the export alone.
    fake = FakeHeadUnit(export=b"")
    read = HeadUnit(fake).read_history(results_refused="7F 31 31 requestOutOfRange",
                                       extended_refused="10 03: 7F 10 22 conditionsNotCorrect")
    assert fake.sent == [history_export_request()]
    assert read.extended_skipped == "10 03: 7F 10 22 conditionsNotCorrect" and read.session_end == ""
    assert "turned down the extended diagnostic session before (10 03: 7F 10 22 conditionsNotCorrect), so that wasn't tried again" in read.text
    assert read.stage == "no_file_name" and read.results_refused is None
    assert read.results_skipped == "7F 31 31 requestOutOfRange" and read.to_dict()["results_skipped"] == read.results_skipped
    assert "turned down the export's results before (31 03 F0 20: 7F 31 31 requestOutOfRange)" in read.text
    assert "weren't asked for again" in read.text and "only to iDrive itself" in read.text


def test_results_refused_before_the_extended_session_is_tried():
    # the X1's next read: 31 03 refused before, the extended session not yet: it's tried.
    fake = FakeHeadUnit(export=b"", file=made_up_file(), extended_nrc=None, extended_results=NAME)
    read = HeadUnit(fake).read_history(results_refused="7F 31 31 requestOutOfRange")
    x, q = history_export_request(), routine_results_request()
    assert fake.sent[:5] == [x, bytes.fromhex("1003"), x, bytes.fromhex("3e80"), q]
    assert fake.sent[-1] == bytes.fromhex("1001") and read.stage == "read"
    assert [r for r, _ in read.records] == made_up_records()


def test_the_extended_session():
    x, q = history_export_request(), routine_results_request()
    fakes = extended_scenarios()
    reads = [HeadUnit(f).read_history() for f in fakes]
    # Once 10 03 is sent, 10 01 always ends the read.
    assert all(f.sent.count(bytes.fromhex("1003")) == 1 and f.sent[-1] == bytes.fromhex("1001") for f in fakes)
    # The name in its export: 3E 80, then the file as before.
    assert reads[0].stage == "read" and reads[0].filename_how.startswith("extended session:")
    assert fakes[0].sent[:6] == [x, q, bytes.fromhex("1003"), x, bytes.fromhex("3e80"), file_read_request(NAME)]
    assert any("3E 80" in s.label and s.ok and s.detail == "no answer, as asked" for s in reads[0].steps)
    # The name in its results.
    assert reads[1].stage == "read" and reads[1].filename_how.startswith("31 03 F0 20 in the extended session:")
    assert fakes[1].sent[:6] == [x, q, bytes.fromhex("1003"), x, bytes.fromhex("3e80"), q]
    assert reads[1].extended_results_answer == bytes.fromhex("7103f020") + NAME
    # Neither: its results refused, kept.
    assert reads[2].stage == "no_file_name"
    assert fakes[2].sent == [x, q, bytes.fromhex("1003"), x, bytes.fromhex("3e80"), q, bytes.fromhex("1001")]
    assert reads[2].extended_refused == "31 03 F0 20 in it: 7F 31 31 requestOutOfRange"
    assert "didn't help either (31 03 F0 20 in it: 7F 31 31 requestOutOfRange)" in reads[2].text
    assert reads[2].extended_line().startswith("50 03 00 32 01 f4; export 71 01 f0 20; 31 03 F0 20 in it")
    # 10 03 times out: not kept, tried again next time, and 10 01 still sent.
    assert fakes[3].sent == [x, q, bytes.fromhex("1003"), bytes.fromhex("1001")]
    assert reads[3].extended_refused is None and reads[3].extended_failed.startswith("10 03: ")
    assert "got no answer" in reads[3].text and "tried again next time" in reads[3].text
    # 38 04 refused in it: 10 01 still sent.
    assert reads[4].stage == "file_refused" and fakes[4].sent[-2] == file_read_request(NAME)
    # 10 01 unanswered: said.
    assert "didn't confirm going back to its default session (10 01: " in reads[5].text
    assert "timed out" in reads[5].session_end
    assert reads[2].to_dict()["extended_refused"] == reads[2].extended_refused


def test_the_extended_session_ends_after_an_unexpected_error():
    # 10 01 even when something the read doesn't expect goes wrong mid-way.
    class Broken(FakeHeadUnit):
        def request(self, target, uds):
            if uds == routine_results_request() and self.session == 0x03:
                self.sent.append(bytes(uds))
                raise RuntimeError("unexpected")
            return super().request(target, uds)
    fake = Broken(export=b"", extended_nrc=None)
    with pytest.raises(RuntimeError):
        HeadUnit(fake).read_history()
    assert fake.sent[-1] == bytes.fromhex("1001") and fake.session == 0x01


def test_results_that_time_out_are_asked_again():
    # no answer to 31 03 F0 20 is not a refusal: nothing is kept.
    class Silent(FakeHeadUnit):
        def request(self, target, uds):
            if uds == routine_results_request():
                self.sent.append(bytes(uds))
                raise HsfzError("timed out waiting for the gateway")
            return super().request(target, uds)
    read = HeadUnit(Silent(export=b"")).read_history()
    assert read.results_refused is None and read.results_skipped is None
    assert "nor in the export's results (31 03 F0 20)" in read.text


def test_engine_off_export_timeout_says_switch_the_ignition_on():
    # engine off, the export times out at the gateway: tell the owner to switch the ignition on.
    fake = FakeHeadUnit(export_times_out=True)
    read = HeadUnit(fake).read_history()
    assert read.stage == "export_refused"
    assert "timed out waiting for the gateway" in read.text and "Switch the ignition on" in read.text
    assert fake.sent == [history_export_request()]


# ---- the desktop endpoint ----------------------------------------------------------------------------------


@pytest.fixture
def car():
    server, hu = simulator.start()
    yield server.server_address, hu
    server.shutdown()
    server.server_close()


@pytest.fixture
def client(car):
    (host, port), _ = car
    return create_app(default_host=host, default_port=port).test_client()


def test_web_read_over_hsfz_saves_the_log_and_the_bytes(client, car):
    _, hu = car
    hu.export_answer = NAME + b"\x00"
    hu.history_file = made_up_file()
    hu.block_size = 20
    res = client.post("/api/read", base_url=OWN, json={"vin": "WBA00000SAMPLE002"}, headers={"Origin": OWN})
    assert res.status_code == 200
    body = res.get_json()
    read = body["read"]
    assert read["stage"] == "read" and read["filename"] == NAME.decode() and read["bytes"] == len(made_up_file())
    assert [ServiceRecord.from_dict(r) for r in read["records"]] == made_up_records()
    assert hu.file_names == [NAME] and hu.records == []  # nothing written
    assert Path(body["saved"]["file"]).read_bytes() == made_up_file()
    log = Path(body["saved"]["log"]).read_text()
    assert "31 01 f0 20 00" in log and NAME.decode() in log and f"Bytes received: {len(made_up_file())}" in log
    assert "WBA00000SAMPLE002" in Path(body["saved"]["log"]).name
    assert any(d == "tx" and h.endswith("31 01 f0 20 00") for d, h in body["frames"])


def test_web_read_nrc_on_the_export(client, car):
    _, hu = car  # the simulator refuses F020 unless a test sets it up: as an unknown head unit would
    res = client.post("/api/read", base_url=OWN, json={}, headers={"Origin": OWN})
    read = res.get_json()["read"]
    assert read["stage"] == "export_refused" and "7F 31 31" in read["text"]
    assert "file" not in res.get_json()["saved"]


def test_web_read_nrc_on_the_file(client, car):
    _, hu = car
    hu.export_answer = NAME
    hu.history_file = made_up_file()
    hu.file_refusal = 0x22
    read = client.post("/api/read", base_url=OWN, json={}, headers={"Origin": OWN}).get_json()["read"]
    assert read["stage"] == "file_refused" and "7F 38 22 conditionsNotCorrect" in read["text"]
    assert read["export_answer"].startswith("71 01 f0 20")


def test_web_read_keeps_the_results_refusal_per_car(client, car):
    # the head unit refuses 31 03 F0 20 (the simulator's answer to anything unset): asked once per car, then not.
    _, hu = car
    hu.export_answer = b""
    vin = {"vin": "WBA00000SAMPLE003"}
    first = client.post("/api/read", base_url=OWN, json=vin, headers={"Origin": OWN}).get_json()
    assert any(h.endswith("31 03 f0 20") for d, h in first["frames"] if d == "tx")
    assert first["read"]["results_refused"].startswith("7F 31")
    second = client.post("/api/read", base_url=OWN, json=vin, headers={"Origin": OWN}).get_json()
    assert not any(h.endswith("31 03 f0 20") for d, h in second["frames"] if d == "tx")
    assert second["read"]["results_skipped"] == first["read"]["results_refused"]
    assert "weren't asked for again" in second["read"]["text"]
    assert "not asked: refused before" in Path(second["saved"]["log"]).read_text()
    # the first read tried the extended session (the simulator takes 10 03 and answers 3E 80
    # with nothing) and its results were refused there too: kept, so the second read doesn't try it again.
    first_tx = [h for d, h in first["frames"] if d == "tx"]
    assert any(h.endswith("10 03") for h in first_tx) and first_tx[-1].endswith("10 01")
    assert any(h.endswith("3e 80") for h in first_tx)
    assert first["read"]["extended_refused"].startswith("31 03 F0 20 in it: 7F 31")
    assert first["read"]["session_end"].startswith("50 01") and hu.session == 0x01
    assert "Extended session (10 03): 50 03" in Path(first["saved"]["log"]).read_text()
    assert not any(h.endswith("10 03") for d, h in second["frames"] if d == "tx")
    assert second["read"]["extended_skipped"] == first["read"]["extended_refused"]
    other = client.post("/api/read", base_url=OWN, json={"vin": "WBA00000SAMPLE004"}, headers={"Origin": OWN}).get_json()
    assert any(h.endswith("31 03 f0 20") for d, h in other["frames"] if d == "tx"), "another car is asked"


@pytest.mark.parametrize("origin", ["https://evil.example", "http://127.0.0.1:9999", "null"])
def test_web_read_refuses_other_sites(client, car, origin):
    _, hu = car
    hu.export_answer = NAME
    hu.history_file = made_up_file()
    res = client.post("/api/read", base_url=OWN, json={}, headers={"Origin": origin})
    assert res.status_code == 403
    res = client.post("/api/read", base_url=OWN, data=json.dumps({}), headers={"Content-Type": "text/plain"})
    assert res.status_code == 415
    res = client.post("/api/read", base_url=OWN, json={}, headers={"Origin": OWN, "Sec-Fetch-Site": "cross-site"})
    assert res.status_code == 403
    assert hu.file_names == []


def test_web_read_waits_for_the_car(client):
    guard = client.application.config["CAR_GUARD"]
    guard.take("a DID scan")
    try:
        res = client.post("/api/read", base_url=OWN, json={}, headers={"Origin": OWN})
    finally:
        guard.give()
    assert res.status_code == 409 and res.get_json()["busy"]


def test_web_read_keeps_no_refusal_without_a_vin(client, car, tmp_path, monkeypatch):
    # without a VIN every car would share one entry: nothing is kept, and each read asks again.
    _, hu = car
    monkeypatch.setenv("BOOSTBOOK_READS_DIR", str(tmp_path))
    hu.export_answer = b""
    for _ in range(2):
        res = client.post("/api/read", base_url=OWN, json={}, headers={"Origin": OWN}).get_json()
        assert any(h.endswith("31 03 f0 20") for d, h in res["frames"] if d == "tx")
        assert any(h.endswith("10 03") for d, h in res["frames"] if d == "tx")
    assert not (tmp_path / "head-unit-refusals.json").exists()


def test_head_unit_refusals_lapse(tmp_path, monkeypatch):
    # a refusal is remembered for REFUSAL_DAYS (a head-unit update can change its answer), then asked again.
    from bmw_service_manager import web

    monkeypatch.setenv("BOOSTBOOK_READS_DIR", str(tmp_path))
    now = dt.datetime(2026, 12, 15, 12, tzinfo=dt.timezone.utc)
    web.remember_head_unit_refusal("WBA00000SAMPLE005", "7F 31 31", now=now)
    web.remember_head_unit_refusal("WBA00000SAMPLE005 extended", "10 03: 7F 10 22", now=now)
    web.remember_head_unit_refusal("", "7F 31 31", now=now)  # no VIN: not kept
    web.remember_head_unit_refusal("-", "7F 31 31", now=now)
    kept = {"WBA00000SAMPLE005": "7F 31 31", "WBA00000SAMPLE005 extended": "10 03: 7F 10 22"}
    assert web.head_unit_refusals(now=now) == kept
    assert web.head_unit_refusals(now=now + dt.timedelta(days=web.REFUSAL_DAYS - 1)) == kept
    assert web.head_unit_refusals(now=now + dt.timedelta(days=web.REFUSAL_DAYS)) == {}
    assert web.head_unit_refusals(now=now - dt.timedelta(days=1)) == {}, "a clock set back doesn't keep it for ever"
    # The old file (before): plain strings, no time, and the shared no-VIN key "-": all lapsed, and dropped
    # at the next save.
    path = tmp_path / "head-unit-refusals.json"
    path.write_text(json.dumps({"-": "7F 31 31", "- extended": "x", "WBA00000SAMPLE007": "7F 31 31"}))
    assert web.head_unit_refusals(now=now) == {}
    web.remember_head_unit_refusal("WBA00000SAMPLE008", "7F 31 31", now=now)
    assert set(json.loads(path.read_text())) == {"WBA00000SAMPLE008"}
