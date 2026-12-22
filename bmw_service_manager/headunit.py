"""Head-unit service history operations over HSFZ.

Write path (observed in SHM.exe): erase ``31 01 A0 80``, one ``31 01 A0 81 <record>``
per record, then ECU reset ``11 01``. All requests go to diagnostic address 0x63.

Read path over diagnostics (experimental; tried on an NBT Evo on 8 Dec 2026 and it doesn't work there):
``31 01 F0 20 00`` makes an NBT Evo export its history to a file and answer with the file's name (found in the
NBT Evo HMI code, docs/research/nbtevo-service-history.md); the file is then asked for with an ISO 14229-1 file
read (``38`` mode 0x04, ``36`` blocks, ``37``). See ``HeadUnit.read_history``. On the car, F020 gives an external
tester no file name, ``31 03 F0 20`` is refused and ``38`` isn't supported, so this read finds nothing there.

The history the head unit keeps is exactly the write layout (``records.py``), one record after another, the
newest first as written; ``parse_history_file`` reads it.

``probe_*`` methods are older read-only experiments.
"""

from __future__ import annotations

import time
from collections.abc import Callable, Iterable
from dataclasses import dataclass

from .hsfz import NRC_NAMES, HsfzClient, HsfzError, NegativeResponse
from .records import HEADER, ITEM, MAX_ITEMS, RECORD_STATUSES, RecordError, ServiceRecord, find_records

HEAD_UNIT = 0x63
# DiagnosticSessionControl steps to reach each session. BimmerLink enters the
# BMW-specific session 0x42 on the head unit by way of extended (0x03).
SESSION_PATHS = {0x01: (0x01,), 0x03: (0x03,), 0x42: (0x03, 0x42)}
ROUTINE_ERASE = 0xA080
ROUTINE_ADD = 0xA081
# The NBT Evo HMI's own read: export the history to a file, answer with its name (docs/research/nbtevo-service-history.md).
ROUTINE_HISTORY_EXPORT = 0xF020
FILE_READ = 0x04  # RequestFileTransfer modeOfOperation ReadFile (ISO 14229-1)
# A head unit's history is a few hundred bytes; a file read stops well past that rather than loop on a unit that
# keeps sending blocks.
MAX_READ_BYTES = 1024 * 1024
MAX_READ_BLOCKS = 4096

# The head unit's job file (variant) by its 22 F150 answer (SGBD index), from the gauge table's variants.
VARIANT_DID = 0xF150
VARIANTS = {
    0x0F12D0: "CIC", 0x0F1580: "CHAMP2", 0x0F15B0: "CICM", 0x0F1770: "RAD12", 0x0F1820: "ENTRY", 0x0F1A30: "NBT",
    0x0F1BE0: "ENTRYNAV", 0x0F1CD0: "RAD_UKL", 0x0F2230: "NBTEVO", 0x0F2330: "ENAVEVO", 0x0F25B0: "HU_MGU",
    0x0F2700: "BIS01", 0x0F2E50: "MGU_02_L", 0x0F2E60: "MGU_02_A", 0x0F3230: "IDCEVO25",
}
# status 0x00 to the history routines has been seen meaning "accepted" on these variants only.
STATUS_ZERO_OK = {"NBTEVO"}

RESULT_TEXTS = {
    # Not in the PRG result table, but what an NBT Evo returns for an accepted
    # record (observed live; BimmerManager 1.0.5 fixed NBT uploads "incorrectly
    # showing as failed", which matches). Counted as OK on STATUS_ZERO_OK only.
    0x00: "OK (NBT Evo)",
    0x01: "Everything OK",
    0x02: "Out of memory",
    0x03: "Data inconsistency",
    0x04: "No writing permission",
    0x05: "Unknown error",
}


def routine_start(routine: int, data: bytes = b"") -> bytes:
    return bytes([0x31, 0x01]) + routine.to_bytes(2, "big") + data


def erase_request() -> bytes:
    return routine_start(ROUTINE_ERASE)


def add_request(record: ServiceRecord) -> bytes:
    return routine_start(ROUTINE_ADD, record.encode())


def reset_request() -> bytes:
    return bytes([0x11, 0x01])


def write_plan(records: Iterable[ServiceRecord], erase: bool, reset: bool) -> list[tuple[str, bytes]]:
    """The UDS requests a write would send, in order, without touching the car."""
    plan = [("Erase service history", erase_request())] if erase else []
    plan += [(f"Add record {r.date.isoformat()} / {r.mileage_km} km", add_request(r)) for r in records]
    if reset:
        plan.append(("Restart head unit", reset_request()))
    return plan


# ---- The read (experimental) ------------------------------------------------------------------------------


def history_export_request() -> bytes:
    """``31 01 F0 20 00``: the head unit writes its history to a file and answers with the file's name."""
    return routine_start(ROUTINE_HISTORY_EXPORT, b"\x00")


def routine_results_request() -> bytes:
    """``31 03 F0 20``: RequestRoutineResults for the export routine. Read-only. The start-routine answer the car
    gives an external tester carries no file name (the name goes only to iDrive's own client over the internal
    ``0x63 -> 0xF6`` channel); this asks the routine for its results in case a head unit returns the name there."""
    return bytes([0x31, 0x03]) + ROUTINE_HISTORY_EXPORT.to_bytes(2, "big")


def file_read_request(name: bytes) -> bytes:
    """``38 04 <len u16> <name> 00``: RequestFileTransfer, ReadFile, dataFormatIdentifier 0x00 (no compression or
    encryption). ReadFile carries no file size (ISO 14229-1)."""
    if not 0 < len(name) <= 0xFFFF:
        raise ValueError("a file name is 1 to 65535 bytes")
    return bytes([0x38, FILE_READ]) + len(name).to_bytes(2, "big") + name + b"\x00"


def transfer_data_request(counter: int) -> bytes:
    return bytes([0x36, counter & 0xFF])


def transfer_exit_request() -> bytes:
    return bytes([0x37])


# the extended diagnostic session, tried when the export gives no name and its results are
# refused; 10 01 back to the default session always ends it; 3E 80 (TesterPresent, no answer asked for) keeps it open
# between the read's steps. Never 10 02 (programming), 10 41 / 10 42, 11 or 2E.
EXTENDED_SESSION_REQUEST = bytes([0x10, 0x03])
DEFAULT_SESSION_REQUEST = bytes([0x10, 0x01])
KEEP_ALIVE_REQUEST = bytes([0x3E, 0x80])
# How long 3E 80 is waited for (it asks for no answer; a refusal would come within this).
KEEP_ALIVE_WAIT = 0.3


def read_request_allowed(request: bytes) -> bool:
    """The only requests the read may send: the F020 export and its results, a ReadFile (mode 0x04 only),
    TransferData asks with a counter and nothing else, and RequestTransferExit; and the extended session, back
    to the default one, and TesterPresent with no answer. No SecurityAccess, no other 38 mode, no A080/A081, no other
    session, no reset, no write."""
    if request == history_export_request() or request == routine_results_request() or request == transfer_exit_request():
        return True
    if request in (EXTENDED_SESSION_REQUEST, DEFAULT_SESSION_REQUEST, KEEP_ALIVE_REQUEST):
        return True
    if len(request) == 2 and request[0] == 0x36:
        return True
    if len(request) >= 6 and request[:2] == bytes([0x38, FILE_READ]):
        n = int.from_bytes(request[2:4], "big")
        return n > 0 and len(request) == 4 + n + 1 and request[-1] == 0x00
    return False


def _printable(b: bytes) -> bool:
    return bool(b) and all(0x20 <= c < 0x7F for c in b)


@dataclass
class ExportAnswer:
    """What the head unit said to F020: the file's name, if one is there, and how it was found in the answer."""

    raw: bytes
    name: bytes | None
    how: str
    status: int | None = None

    @property
    def filename(self) -> str | None:
        return self.name.decode("ascii") if self.name else None


def parse_export_answer(response: bytes) -> ExportAnswer:
    """The file name in a positive F020 answer (``71 01 F0 20 …``). The layout isn't known: the bytes after the
    routine ID are the name as ASCII, maybe after a length byte (or two), a status byte, or both, and maybe ended by
    NULs. Each is tried; whatever is left is reported, never guessed into a name."""
    rest = bytes(response[4:])
    nul = rest.find(b"\x00", 1) if rest[:1] != b"\x00" else -1
    # A NUL after the name ends it (a C string); a NUL first is a status byte, handled below.
    body = rest[:nul] if nul > 0 and _printable(rest[:nul][-1:]) else rest.rstrip(b"\x00")
    if not body:
        return ExportAnswer(response, None, "no bytes after the routine ID")
    # Length forms first: a length byte (or u16) that matches what follows, then status + length.
    if len(body) >= 2 and body[0] == len(body) - 1 and _printable(body[1:]):
        return ExportAnswer(response, body[1:], "length byte, then the name")
    if len(body) >= 3 and int.from_bytes(body[:2], "big") == len(body) - 2 and _printable(body[2:]):
        how = "16-bit length, then the name" if body[0] else "two bytes (a 16-bit length, or status 0x00 and a length byte), then the name"
        return ExportAnswer(response, body[2:], how)
    if _printable(body):
        return ExportAnswer(response, body, "the name alone")
    if len(body) >= 3 and body[1] == len(body) - 2 and _printable(body[2:]):
        return ExportAnswer(response, body[2:], "status byte, length byte, then the name", body[0])
    if len(body) >= 2 and _printable(body[1:]):
        return ExportAnswer(response, body[1:], "status byte, then the name", body[0])
    return ExportAnswer(response, None, "no ASCII file name in the answer")


@dataclass
class FileReadAnswer:
    """The positive answer to ``38 04`` (``78 04 …``, ISO 14229-1): the longest block the unit sends and the file's
    size, as far as the answer carries them."""

    max_block: int | None
    data_format: int | None
    size: int | None
    compressed_size: int | None


def parse_file_read_answer(response: bytes) -> FileReadAnswer:
    """``78 <mode> <lengthFormatIdentifier> <maxNumberOfBlockLength> <dataFormatIdentifier>
    <fileSizeOrDirInfoParameterLength u16> <fileSizeUncompressed> <fileSizeCompressed>``. The length format is the
    byte count of the block length, in the high nibble (as 34 has it) or as the whole byte; both are read."""
    r = bytes(response)
    if len(r) < 3:
        return FileReadAnswer(None, None, None, None)
    lfi = r[2]
    n = lfi >> 4 if lfi & 0x0F == 0 and 1 <= lfi >> 4 <= 8 else lfi if 1 <= lfi <= 8 else 0
    if not n or len(r) < 3 + n:
        return FileReadAnswer(None, None, None, None)
    max_block = int.from_bytes(r[3 : 3 + n], "big")
    i = 3 + n
    fmt = r[i] if len(r) > i else None
    i += 1
    if len(r) < i + 2:
        return FileReadAnswer(max_block, fmt, None, None)
    m = int.from_bytes(r[i : i + 2], "big")
    i += 2
    size = int.from_bytes(r[i : i + m], "big") if m and len(r) >= i + m else None
    compressed = int.from_bytes(r[i + m : i + 2 * m], "big") if m and len(r) >= i + 2 * m else None
    return FileReadAnswer(max_block, fmt, size, compressed)


def parse_history_file(data: bytes) -> tuple[list[tuple[ServiceRecord, int]], str | None]:
    """The exported file as records, one after another in the write layout (19-byte header, 8 bytes an item) until
    the end, as the NBT Evo HMI reads it. Each record with its raw dealer flag (byte 9). (records, None) when every
    byte is a record; ([], why) when the layout doesn't match."""
    out: list[tuple[ServiceRecord, int]] = []
    i = 0
    while i < len(data):
        if len(data) - i < HEADER.size:
            return [], f"{len(data) - i} bytes left at offset {i}, fewer than a record header ({HEADER.size})"
        count = data[i + HEADER.size - 1]
        status = data[i + HEADER.size - 2]
        end = i + HEADER.size + count * ITEM.size
        if not 1 <= count <= MAX_ITEMS:
            return [], f"the record at offset {i} says it has {count} items (1 to {MAX_ITEMS})"
        if status not in RECORD_STATUSES:
            return [], f"the record at offset {i} has status {status}, not one of {sorted(RECORD_STATUSES)}"
        if end > len(data):
            return [], f"the record at offset {i} needs {end - i} bytes; {len(data) - i} are left"
        try:
            record = ServiceRecord.decode(data[i:end])
        except (RecordError, ValueError) as e:
            return [], f"the record at offset {i} doesn't decode: {e}"
        out.append((record, data[i + 9]))
        i = end
    if not out:
        return [], "the file is empty"
    return out, None


def hex_dump(data: bytes, width: int = 16) -> str:
    """Offset, hex and ASCII, 16 bytes a line."""
    lines = []
    for off in range(0, len(data), width):
        chunk = data[off : off + width]
        text = "".join(chr(c) if 0x20 <= c < 0x7F else "." for c in chunk)
        lines.append(f"{off:06x}  {chunk.hex(' '):<{width * 3 - 1}}  {text}")
    return "\n".join(lines)


def nrc_text(e: NegativeResponse) -> str:
    return f"7F {e.sid:02X} {e.nrc:02X} {NRC_NAMES.get(e.nrc, 'unknown')}"


def no_name_text(refused_now: str | None = None, refused_before: str | None = None, extended: str = "") -> str:
    """what the head unit did when the export came with no file name, plainly. An F48's NBT Evo:
    ``71 01 F0 20`` with nothing after it, and ``31 03 F0 20`` refused with ``7F 31 31 requestOutOfRange``."""
    start = "The head unit accepted the export (71 01 F0 20) but sent no file name with it"
    if refused_now:
        did = f", and turned down the request for the export's results (31 03 F0 20: {refused_now}). It won't be asked for them again."
    elif refused_before:
        did = f". It turned down the export's results before (31 03 F0 20: {refused_before}), so they weren't asked for again."
    else:
        did = ", nor in the export's results (31 03 F0 20)."
    return (f"{start}{did}{' ' + extended if extended else ''} It gives the file's name only to iDrive itself, so the app "
            "can't fetch the history yet. What was asked and what came back are saved.")


def extended_text(refused_now: str | None = None, refused_before: str | None = None, failed: str | None = None,
                  tried: bool = False) -> str:
    """what the extended session (10 03) came to, for ``no_name_text``. Empty: not tried. As the iOS app's."""
    if refused_now:
        return f"The extended diagnostic session didn't help either ({refused_now}); it won't be tried again for this car."
    if refused_before:
        return f"It turned down the extended diagnostic session before ({refused_before}), so that wasn't tried again."
    if failed:
        return f"The extended diagnostic session got no answer ({failed}); it will be tried again next time."
    return "In the extended diagnostic session (10 03) it gave no file name either." if tried else ""


@dataclass
class HistoryRead:
    """What a read got. ``stage``: ``export_refused`` (F020 refused or failed), ``no_file_name`` (it answered
    with no name in it), ``file_refused`` (the head unit made the file and 38 was refused), ``file_failed`` (the
    transfer broke off), ``not_records`` (bytes came, not in the record layout), another reader's own failure, or
    ``read``."""

    steps: list[StepResult]
    stage: str
    text: str
    export_answer: bytes = b""
    # The answer to 31 03 F0 20 (RequestRoutineResults), if it was asked.
    results_answer: bytes = b""
    # the head unit's refusal of 31 03 F0 20 this time ("7F 31 31 requestOutOfRange"), to be
    # kept so it isn't asked again; and the earlier refusal it wasn't asked for, when it wasn't.
    results_refused: str | None = None
    results_skipped: str | None = None
    # the extended session's answer (10 03), and in it the export's and its results'; what
    # it refused this time (kept, so it isn't tried again), what it refused before (not tried), what got no answer
    # (tried again next time); and the answer to 10 01 back to the default session, or why none came ("": not sent).
    extended_answer: bytes = b""
    extended_export_answer: bytes = b""
    extended_results_answer: bytes = b""
    extended_refused: str | None = None
    extended_skipped: str | None = None
    extended_failed: str | None = None
    session_end: str = ""
    filename: str | None = None
    filename_how: str = ""
    file_size: int | None = None
    data: bytes | None = None
    records: list[tuple[ServiceRecord, int]] | None = None
    layout_problem: str | None = None

    def to_dict(self) -> dict:
        return {
            "stage": self.stage,
            "text": self.text,
            "steps": [s.to_dict() for s in self.steps],
            "export_answer": self.export_answer.hex(" "),
            "results_answer": self.results_answer.hex(" "),
            "results_refused": self.results_refused,
            "results_skipped": self.results_skipped,
            "extended_answer": self.extended_answer.hex(" "),
            "extended_export_answer": self.extended_export_answer.hex(" "),
            "extended_results_answer": self.extended_results_answer.hex(" "),
            "extended_refused": self.extended_refused,
            "extended_skipped": self.extended_skipped,
            "extended_failed": self.extended_failed,
            "session_end": self.session_end,
            "filename": self.filename,
            "filename_how": self.filename_how,
            "file_size": self.file_size,
            "bytes": None if self.data is None else len(self.data),
            "records": None if self.records is None else [{**r.to_dict(), "dealer_flag": flag} for r, flag in self.records],
            "layout_problem": self.layout_problem,
            "hex_dump": hex_dump(self.data) if self.data and self.records is None else "",
        }

    def extended_line(self) -> str:
        """the extended session, for the saved log."""
        if self.extended_skipped:
            return f"(not tried: refused before, {self.extended_skipped})"
        if not self.extended_answer:
            return self.extended_refused or self.extended_failed or "(not tried)"
        parts = [self.extended_answer.hex(" ")]
        if self.extended_export_answer:
            parts.append(f"export {self.extended_export_answer.hex(' ')}")
        if self.extended_results_answer:
            parts.append(f"results {self.extended_results_answer.hex(' ')}")
        if self.extended_refused or self.extended_failed:
            parts.append(self.extended_refused or self.extended_failed)
        return "; ".join(parts)


@dataclass
class StepResult:
    label: str
    request: str
    ok: bool
    response: str = ""
    detail: str = ""
    # False when the unit answered positively but whether it did the work isn't known.
    confirmed: bool = True

    def to_dict(self) -> dict:
        return self.__dict__.copy()


UNKNOWN = "answered, result unknown"


def _routine_status(response: bytes, variant: str | None = None) -> tuple[bool, bool, str]:
    """(carry on, confirmed, text) for a positive routine answer. 0x01 is the documented OK; 0x00 is OK
    only on a variant it was seen on; no status byte, or 0x00 elsewhere, is answered but unconfirmed:
    the history can't be read back to check, so the page must not call it a success."""
    if len(response) < 5:
        return True, False, f"{UNKNOWN} (no status byte)"
    code = response[4]
    if code == 0x01:
        return True, True, f"0x01 {RESULT_TEXTS[0x01]}"
    if code == 0x00:
        if variant in STATUS_ZERO_OK:
            return True, True, f"0x00 {RESULT_TEXTS[0x00]}"
        return True, False, f"{UNKNOWN} (0x00, which means OK on an NBT Evo; this head unit is {variant or 'unidentified'})"
    return False, True, f"0x{code:02X} {RESULT_TEXTS.get(code, 'unknown')}"


class HeadUnit:
    def __init__(self, client: HsfzClient, address: int = HEAD_UNIT):
        self.client = client
        self.address = address
        self.variant: str | None = None

    def read_variant(self) -> str | None:
        """The head unit's job-file name from 22 F150 (read-only), or None if it doesn't say."""
        try:
            data = self.client.request(self.address, bytes([0x22]) + VARIANT_DID.to_bytes(2, "big"))[3:6]
        except (HsfzError, OSError):
            return None
        return VARIANTS.get(int.from_bytes(data, "big")) if len(data) == 3 else None

    def _step(self, label: str, request: bytes) -> StepResult:
        try:
            response = self.client.request(self.address, request)
        except (HsfzError, OSError) as e:
            return StepResult(label, request.hex(" "), False, detail=str(e))
        if request[0] == 0x11:
            return StepResult(label, request.hex(" "), True, response.hex(" "), "OK")
        ok, confirmed, detail = _routine_status(response, self.variant)
        return StepResult(label, request.hex(" "), ok, response.hex(" "), detail, confirmed)

    def write_history(
        self,
        records: list[ServiceRecord],
        erase: bool = False,
        reset: bool = True,
        on_step: Callable[[StepResult], None] | None = None,
    ) -> list[StepResult]:
        results = []
        self.variant = self.read_variant()
        for label, request in write_plan(records, erase, reset):
            result = self._step(label, request)
            results.append(result)
            if on_step:
                on_step(result)
            if not result.ok:
                break
            # SHM pauses 200 ms after the erase and 100 ms after each add.
            time.sleep(0.2 if request[:4] == erase_request() else 0.1)
        return results

    def read_history(self, on_step: Callable[[StepResult], None] | None = None,
                     results_refused: str | None = None, extended_refused: str | None = None) -> HistoryRead:
        """Experimental, not yet tested on a car. Asks the head unit to export its history (F020), then reads
        the file it names with ISO 14229-1 ReadFile (38 04, 36 blocks, 37). Sends only what ``read_request_allowed``
        allows: nothing written, no reset, no SecurityAccess. Every request and answer is in the steps (and the
        client's frame log). ``results_refused``: this head unit's earlier refusal of ``31 03 F0 20``, so it
        isn't asked again; ``extended_refused``: what it refused in the extended session before, so that isn't tried
        again.

        when the export gives no name and its results are refused, the read tries the
        extended diagnostic session (10 03): the export again in it, then its results; a name there is read as before.
        3E 80 keeps the session open between steps, and 10 01 back to the default session always ends the read once
        10 03 was sent, after a refusal, an error or a timeout too."""
        steps: list[StepResult] = []
        session = {"extended": False}

        def send(label: str, request: bytes) -> bytes:
            if not read_request_allowed(request):  # a bug here must never reach the car
                raise AssertionError(f"not a read request: {request.hex(' ')}")
            try:
                response = self.client.request(self.address, request)
            except NegativeResponse as e:
                step = StepResult(label, request.hex(" "), False, f"7f {e.sid:02x} {e.nrc:02x}", nrc_text(e))
                steps.append(step)
                if on_step:
                    on_step(step)
                raise
            except (HsfzError, OSError) as e:
                step = StepResult(label, request.hex(" "), False, detail=str(e))
                steps.append(step)
                if on_step:
                    on_step(step)
                raise
            step = StepResult(label, request.hex(" "), True, response.hex(" "))
            steps.append(step)
            if on_step:
                on_step(step)
            return response

        def keep_alive() -> None:
            """3E 80 between the extended session's steps. It asks for no answer; nothing it does stops the read."""
            if not session["extended"] or not read_request_allowed(KEEP_ALIVE_REQUEST):
                return
            step = StepResult("Keep the extended session open (3E 80)", KEEP_ALIVE_REQUEST.hex(" "), True)
            try:
                answer = self._request_no_answer(KEEP_ALIVE_REQUEST, KEEP_ALIVE_WAIT)
                if answer is None:
                    step.detail = "no answer, as asked"
                else:
                    step.response = answer.hex(" ")
            except NegativeResponse as e:
                step.ok, step.response, step.detail = False, f"7f {e.sid:02x} {e.nrc:02x}", nrc_text(e)
            except (HsfzError, OSError) as e:
                step.ok, step.detail = False, str(e)
            steps.append(step)
            if on_step:
                on_step(step)

        read: HistoryRead | None = None
        try:
            read = self._read_history(steps, send, keep_alive, session, results_refused, extended_refused)
        finally:
            if session["extended"]:
                # Always back to the default session, after an error or a timeout too.
                try:
                    end = send("Back to the default session (10 01)", DEFAULT_SESSION_REQUEST).hex(" ")
                    failed = False
                except NegativeResponse as e:
                    end, failed = nrc_text(e), True
                except (HsfzError, OSError) as e:
                    end, failed = str(e), True
                if read is not None:
                    read.session_end = end
                    if failed:
                        read.text += (f" The head unit didn't confirm going back to its default session (10 01: {end}); "
                                      "it goes back by itself within seconds once nothing more is asked.")
        return read

    def _request_no_answer(self, request: bytes, wait: float) -> bytes | None:
        """3E 80 through the client's short wait when it has one; else as any request, its timeout the "no
        answer" asked for."""
        no_answer = getattr(self.client, "request_no_answer", None)
        if no_answer is not None:
            return no_answer(self.address, request, wait)
        try:
            return self.client.request(self.address, request)
        except NegativeResponse:
            raise
        except HsfzError as e:
            if "timed out" in str(e) or "no answer" in str(e):
                return None
            raise

    def _read_history(self, steps: list[StepResult], send: Callable[[str, bytes], bytes], keep_alive: Callable[[], None],
                      session: dict, results_refused: str | None, extended_refused: str | None) -> HistoryRead:
        # 1. The export.
        try:
            answer = send("Export service history (31 01 F0 20 00)", history_export_request())
        except NegativeResponse as e:
            return HistoryRead(steps, "export_refused", f"The head unit refused the history export: {nrc_text(e)}. Nothing else was asked.")
        except (HsfzError, OSError) as e:
            # engine off, the gateway was asleep and the export timed out. Say what to do.
            hint = " Switch the ignition on (engine running is best) and try again." if "gateway" in str(e) else ""
            return HistoryRead(steps, "export_refused", f"The history export got no answer: {e}. Nothing else was asked.{hint}")
        export = parse_export_answer(answer)
        steps[-1].detail = f"file name: {export.filename} ({export.how})" if export.name else export.how
        if export.status is not None:
            steps[-1].detail += f", status 0x{export.status:02X}"
        read = HistoryRead(steps, "no_file_name", "", export_answer=answer, filename=export.filename, filename_how=export.how)
        name = export.name
        if not name:
            inline = find_records(answer[4:])
            if inline:
                read.records = [(r, answer[4 + off + 9]) for off, r in inline]
                read.stage = "read"
                read.text = f"The head unit answered the export with {len(inline)} record(s) in the answer itself, no file name."
                return read
            # The start-routine answer the car gives an external tester carries the name only on the internal
            # 0x63 -> 0xF6 channel; read-only, ask the routine for its results (31 03 F0 20) in case a head unit
            # returns the name there instead.
            # an F48's NBT Evo refuses it (7F 31 31 requestOutOfRange); once refused, not again.
            if results_refused:
                read.results_skipped = results_refused
            else:
                try:
                    results = send("Ask for the export's results (31 03 F0 20)", routine_results_request())
                    read.results_answer = results
                    r = parse_export_answer(results)
                    if r.name:
                        export = r
                        name = r.name
                        read.filename = r.filename
                        read.filename_how = f"31 03 F0 20: {r.how}"
                        steps[-1].detail = f"file name: {r.filename} ({r.how})"
                except NegativeResponse as e:
                    read.results_refused = nrc_text(e)  # the failed step is in the list; kept by the caller
                except (HsfzError, OSError):
                    pass  # no answer is not a refusal: asked again next time
            # no name, and the results refused (now or before): the extended session, once
            # per car until something in it is refused.
            if not name and (read.results_refused or read.results_skipped):
                if extended_refused:
                    read.extended_skipped = extended_refused
                else:
                    session["extended"] = True
                    try:
                        read.extended_answer = send("Extended diagnostic session (10 03)", EXTENDED_SESSION_REQUEST)
                        try:
                            again = send("Export service history in the extended session (31 01 F0 20 00)",
                                         history_export_request())
                            read.extended_export_answer = again
                            ext = parse_export_answer(again)
                            steps[-1].detail = f"file name: {ext.filename} ({ext.how})" if ext.name else ext.how
                            if ext.status is not None:
                                steps[-1].detail += f", status 0x{ext.status:02X}"
                            if ext.name:
                                export, name = ext, ext.name
                                read.filename = ext.filename
                                read.filename_how = f"extended session: {ext.how}"
                            else:
                                inline = find_records(again[4:])
                                if inline:
                                    read.records = [(r, again[4 + off + 9]) for off, r in inline]
                                    read.stage = "read"
                                    read.text = (f"In the extended session the head unit answered the export with "
                                                 f"{len(inline)} record(s) in the answer itself, no file name.")
                                    return read
                                keep_alive()
                                try:
                                    results = send("Ask for the export's results in the extended session (31 03 F0 20)",
                                                   routine_results_request())
                                    read.extended_results_answer = results
                                    r = parse_export_answer(results)
                                    if r.name:
                                        export, name = r, r.name
                                        read.filename = r.filename
                                        read.filename_how = f"31 03 F0 20 in the extended session: {r.how}"
                                        steps[-1].detail = f"file name: {r.filename} ({r.how})"
                                except NegativeResponse as e:
                                    read.extended_refused = f"31 03 F0 20 in it: {nrc_text(e)}"  # kept by the caller
                                except (HsfzError, OSError) as e:
                                    read.extended_failed = f"31 03 F0 20 in it: {e}"
                        except NegativeResponse as e:
                            read.extended_refused = f"31 01 F0 20 00 in it: {nrc_text(e)}"
                        except (HsfzError, OSError) as e:
                            read.extended_failed = f"31 01 F0 20 00 in it: {e}"
                    except NegativeResponse as e:
                        read.extended_refused = f"10 03: {nrc_text(e)}"
                    except (HsfzError, OSError) as e:
                        read.extended_failed = f"10 03: {e}"
            if not name:
                extended = extended_text(read.extended_refused, read.extended_skipped, read.extended_failed,
                                         bool(read.extended_answer))
                read.text = no_name_text(read.results_refused, read.results_skipped, extended)
                return read

        # 2. The file.
        keep_alive()  # only in the extended session
        try:
            opened = send(f"Read file {export.filename} (38 04)", file_read_request(name))
        except NegativeResponse as e:
            read.stage = "file_refused"
            read.text = (f"The head unit made the file {export.filename}, but refused to hand it over ({nrc_text(e)}): "
                         "the app can't fetch it yet. The head unit's answer to the export is saved.")
            return read
        except (HsfzError, OSError) as e:
            read.stage = "file_refused"
            read.text = f"The head unit made the file {export.filename}, but asking for it failed ({e}): the app can't fetch it yet."
            return read
        info = parse_file_read_answer(opened)
        read.file_size = info.size
        steps[-1].detail = (f"file size {info.size if info.size is not None else 'not given'}, "
                            f"blocks up to {info.max_block if info.max_block is not None else '?'} bytes")
        data = b""
        counter = 1
        failure = ""
        for _ in range(MAX_READ_BLOCKS):
            if info.size is not None and len(data) >= info.size:
                break
            try:
                block = send(f"Transfer data, block {counter}", transfer_data_request(counter))
            except NegativeResponse as e:
                # With no size given, a refusal after some data is how the end may be said.
                if info.size is None and data:
                    steps[-1].detail = f"{nrc_text(e)}: taken as the end of the file"
                    break
                failure = nrc_text(e)
                break
            except (HsfzError, OSError) as e:
                failure = str(e)
                break
            if len(block) < 2 or block[1] != counter:
                failure = f"block {counter} came back as {block[:2].hex(' ')}"
                steps[-1].ok = False
                steps[-1].detail = failure
                break
            chunk = block[2:]
            steps[-1].detail = f"{len(chunk)} bytes"
            if not chunk:
                break
            data += chunk
            if len(data) > MAX_READ_BYTES:
                failure = f"more than {MAX_READ_BYTES} bytes: stopped"
                break
            counter = (counter + 1) & 0xFF
        else:
            failure = f"more than {MAX_READ_BLOCKS} blocks: stopped"
        try:
            send("End the transfer (37)", transfer_exit_request())
        except (HsfzError, OSError):
            pass  # what came is kept; the step says what the unit answered
        read.data = data
        if failure:
            read.stage = "file_failed"
            read.text = (f"The file {export.filename} started to come ({len(data)} bytes), then the transfer stopped: "
                         f"{failure}. What came is saved.")
            return read
        if info.size is not None and len(data) != info.size:
            read.layout_problem = f"the head unit said {info.size} bytes and sent {len(data)}"
        records, problem = parse_history_file(data)
        if problem:
            read.stage = "not_records"
            read.layout_problem = problem if not read.layout_problem else f"{read.layout_problem}; {problem}"
            read.text = (f"Read {len(data)} bytes from {export.filename}, but they aren't in the record layout "
                         f"({read.layout_problem}). The raw bytes are saved; a hex dump follows.")
            return read
        read.records = records
        read.stage = "read"
        read.text = f"Read {len(records)} record{'s' if len(records) != 1 else ''} ({len(data)} bytes) from {export.filename}."
        if read.layout_problem:
            read.text += f" Note: {read.layout_problem}."
        return read

    @staticmethod
    def outcome(records: list[ServiceRecord], erase: bool, results: list[StepResult]) -> dict:
        """What a write left on the head unit: erased or not, how many records went in, and the ones
        still to write when it stopped. The head unit can't be read back, so this is all there is to go on."""
        erased = bool(erase and results and results[0].ok)
        adds = results[1:] if erase else results
        written = sum(1 for r in adds[: len(records)] if r.ok)
        stopped = not all(r.ok for r in results)
        remaining = records[written:] if stopped else []
        if not stopped:
            text = f"Written: {written} of {len(records)} records" + (" after erasing the old history." if erased else ".")
        elif written == len(records):
            text = (f"All {written} records were written" + (" after erasing the old history" if erased else "")
                    + ", but the restart failed: switch the ignition off and on to restart the head unit.")
        elif erase and not erased:
            text = "Stopped before anything was erased or written: the head unit's history is as it was."
        elif erased:
            text = (f"The old history was erased and {written} of {len(records)} records were written. "
                    f"The head unit now holds only those {written}: write the other {len(remaining)} to finish.")
        else:
            text = f"{written} of {len(records)} records were added to the history (nothing erased); {len(remaining)} were not."
        return {"erased": erased, "written": written, "total": len(records), "stopped": stopped,
                "remaining": [r.to_dict() for r in remaining], "text": text}

    def enter_session(self, session: int) -> None:
        for step in SESSION_PATHS[session]:
            self.client.request(self.address, bytes([0x10, step]))

    def tester_present(self) -> None:
        try:
            self.client.request(self.address, bytes([0x3E, 0x00]))
        except NegativeResponse:
            pass

    def probe_routine_results(self) -> list[StepResult]:
        """Ask for the results of the service-history routines (UDS 31 03). Read-only."""
        results = []
        for routine in (ROUTINE_ADD, ROUTINE_ERASE):
            request = bytes([0x31, 0x03]) + routine.to_bytes(2, "big")
            try:
                response = self.client.request(self.address, request)
                results.append(StepResult(f"Results of 0x{routine:04X}", request.hex(" "), True, response.hex(" ")))
            except (HsfzError, OSError) as e:
                results.append(StepResult(f"Results of 0x{routine:04X}", request.hex(" "), False, detail=str(e)))
        return results

    def probe_dids(
        self,
        start: int,
        end: int,
        patterns: dict[str, bytes] | None = None,
        on_hit: Callable[[dict], None] | None = None,
        on_progress: Callable[[int], None] | None = None,
        should_stop: Callable[[], bool] = lambda: False,
        keep_alive: float | None = None,
    ) -> list[dict]:
        """ReadDataByIdentifier (0x22) over a DID range. Read-only.

        Returns every DID that answered positively, flagging data that contains
        any of ``patterns`` (e.g. a known entry's date and mileage) or that
        parses as service records in the write layout. ``keep_alive`` sends
        tester-present at that interval (seconds) so a non-default session holds.
        """
        hits = []
        last_alive = time.monotonic()
        for did in range(start, end + 1):
            if should_stop():
                break
            if keep_alive and time.monotonic() - last_alive >= keep_alive:
                self.tester_present()
                last_alive = time.monotonic()
            if on_progress:
                on_progress(did)
            request = bytes([0x22]) + did.to_bytes(2, "big")
            try:
                response = self.client.request(self.address, request)
            except NegativeResponse:
                continue
            except (HsfzError, OSError) as e:
                hit = {"did": f"0x{did:04X}", "error": str(e)}
                hits.append(hit)
                if on_hit:
                    on_hit(hit)
                break
            data = response[3:]
            hit = {
                "did": f"0x{did:04X}",
                "length": len(data),
                "data": data.hex(" "),
                "matches": [name for name, pat in (patterns or {}).items() if pat in data],
                "records": [
                    {"offset": off, **rec.to_dict()} for off, rec in find_records(data)
                ],
            }
            hits.append(hit)
            if on_hit:
                on_hit(hit)
        return hits
