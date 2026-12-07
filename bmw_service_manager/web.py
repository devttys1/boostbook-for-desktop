"""Local web UI and JSON API."""

from __future__ import annotations

import base64
import datetime as dt
import hashlib
import ipaddress
import json
import os
import re
import sys
import threading
from contextlib import contextmanager
from pathlib import Path
from urllib.parse import urlsplit

from flask import Flask, jsonify, redirect, request, send_from_directory
from werkzeug.exceptions import Forbidden, UnsupportedMediaType

from . import __version__, hsfz, transfer, updates
from .cbs import BRAKE_FLUID, DME, OIL, NotCbsOwner, check_owner, owner, read_cbs, read_dme_status, read_item, reset_cbs
from .headunit import SESSION_PATHS, HeadUnit, HistoryRead, hex_dump, write_plan
from .records import (
    ITEM_STATUSES,
    ITEM_TYPES,
    MAX_ITEMS,
    RECORD_STATUSES,
    RecordError,
    ServiceRecord,
    dump_tst,
    known_entry_patterns,
    parse_tst,
)

STATIC = Path(__file__).parent / "static"

KEEP_SCANS = 3  # finished DID scans kept for the page to read
MAX_HITS = 5000  # answers kept per scan; later ones are counted, not kept


class BadBody(ValueError):
    """A request body of the wrong shape."""


class CarBusy(Exception):
    """Another operation already has the car."""


class CarGuard:
    """one car operation at a time, process-wide. A DID scan, a CBS read or reset, a history write,
    the status poll and discovery would otherwise each hold their own connection to the gateway as tester
    0xF4 at once (two tabs, or a scan left running while Write is clicked), and an F-series gateway answers
    a second 0xF4 connection unpredictably."""

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self.what = ""

    def take(self, what: str, wait: float = 0.0) -> None:
        got = self._lock.acquire(timeout=wait) if wait > 0 else self._lock.acquire(blocking=False)
        if not got:
            raise CarBusy(f"the car is busy ({self.what or 'another operation'}); wait for it to finish, or stop it")
        self.what = what

    def give(self) -> None:
        self.what = ""
        self._lock.release()

    @contextmanager
    def hold(self, what: str, wait: float = 0.0):
        self.take(what, wait)
        try:
            yield
        finally:
            self.give()

    @property
    def busy(self) -> bool:
        return self._lock.locked()


def _split_host(value: str) -> tuple[str, int | None] | None:
    """"127.0.0.1:8800" / "[::1]:8800" / "localhost" -> (host, port). None when it doesn't parse."""
    try:
        parts = urlsplit("//" + value)
        return (parts.hostname or "").lower(), parts.port
    except ValueError:
        return None


def _own_host(host: str) -> bool:
    """A name the tool itself is reached by: localhost or an IP address. A domain name is refused, so a
    site that points its own name at 127.0.0.1 (DNS rebinding) can't reach the API."""
    if host == "localhost":
        return True
    try:
        ipaddress.ip_address(host)
        return True
    except ValueError:
        return False


def same_origin_problem(environ: dict, headers) -> str | None:
    """Why a request isn't from the tool's own pages (None when it is). The Host must be localhost or an
    IP address, on the port the tool serves on; an Origin, when the browser sends one, must be that same
    http://host:port. Browsers send Origin on every POST, so a POST from another site is refused here; a
    client with no Origin (curl, the tests) isn't a browser page and can't be tricked into sending one."""
    try:
        server_port = int(environ.get("SERVER_PORT") or 80)
    except ValueError:
        server_port = 80
    host = _split_host(headers.get("Host", ""))
    if host is None or not _own_host(host[0]) or (host[1] or 80) != server_port:
        return "unknown Host"
    origin = headers.get("Origin")
    if origin is None:
        return None
    o = urlsplit(origin)
    try:
        o_port = o.port
    except ValueError:
        return "foreign Origin"
    if o.scheme != "http" or (o.hostname or "").lower() != host[0] or (o_port or 80) != server_port:
        return "foreign Origin"
    return None


def data_dir() -> Path:
    """The app's own folder in the user's app data."""
    if sys.platform == "darwin":
        base = Path.home() / "Library" / "Application Support"
    elif os.name == "nt":
        base = Path(os.environ.get("APPDATA") or Path.home() / "AppData" / "Roaming")
    else:
        base = Path(os.environ.get("XDG_DATA_HOME") or Path.home() / ".local" / "share")
    return base / "Boostbook for Desktop"


def backup_dir() -> Path:
    """Where a copy of the records is saved before an erase: the user's app data folder, which a
    reload, a crashed browser or a quit app leaves alone. BOOSTBOOK_BACKUP_DIR moves it (the tests do)."""
    if os.environ.get("BOOSTBOOK_BACKUP_DIR"):
        return Path(os.environ["BOOSTBOOK_BACKUP_DIR"])
    return data_dir() / "Service history backups"


def reads_dir() -> Path:
    """Where each head-unit read is saved: its requests and answers, and the file's raw bytes.
    BOOSTBOOK_READS_DIR moves it (the tests do)."""
    if os.environ.get("BOOSTBOOK_READS_DIR"):
        return Path(os.environ["BOOSTBOOK_READS_DIR"])
    return data_dir() / "Service history reads"


def save_read(read: HistoryRead, frames: list[tuple[str, str]], vin: str = "") -> dict:
    """a read, kept whatever came of it: a text log (every request and answer in hex, the file name, the byte
    count, the outcome) and, when file bytes came, the bytes as they came. Returns the paths saved."""
    folder = reads_dir()
    folder.mkdir(parents=True, exist_ok=True)
    now = dt.datetime.now()
    stem = base = f"{vin + ' ' if vin else ''}head unit read {now:%Y-%m-%d %H.%M.%S}"
    n = 2
    while (folder / f"{stem}.txt").exists() or (folder / f"{stem}.bin").exists():
        stem = f"{base} ({n})"  # two reads in one second: the first one's log stays
        n += 1
    lines = [
        f"Boostbook for Desktop {__version__}: service history read from the head unit (experimental)",
        f"Time: {now.astimezone().isoformat(timespec='seconds')}",
        f"Outcome ({read.stage}): {read.text}",
        f"Export answer: {read.export_answer.hex(' ') or '(none)'}",
        f"Routine results (31 03 F0 20): {read.results_answer.hex(' ') or '(not asked)'}",
        f"File name: {read.filename or '(none)'} ({read.filename_how or 'no answer'})",
        f"File size given: {read.file_size if read.file_size is not None else '(not given)'}",
        f"Bytes received: {len(read.data) if read.data is not None else '(no file read)'}",
        "",
        "Steps:",
    ]
    for step in read.steps:
        lines.append(f"  {'OK  ' if step.ok else 'FAIL'} {step.label}")
        lines.append(f"       -> {step.request}")
        lines.append(f"       <- {step.response or '(no answer)'}{'  ' + step.detail if step.detail else ''}")
    lines += ["", "Frames (HSFZ, as sent and received):"]
    lines += [f"  {'tx' if d == 'tx' else 'rx'} {h}" for d, h in frames]
    if read.data:
        lines += ["", "File bytes:", hex_dump(read.data)]
    paths = {}
    log_path = folder / f"{stem}.txt"
    log_path.write_text("\n".join(lines) + "\n", encoding="utf-8")
    paths["log"] = str(log_path)
    if read.data is not None:
        bin_path = folder / f"{stem}.bin"
        bin_path.write_bytes(read.data)
        paths["file"] = str(bin_path)
    return paths


def save_backup(records: list[ServiceRecord], vin: str = "") -> Path:
    """The records about to be written, as the page's JSON export (Import JSON reads it back). The head
    unit's own history can't be read, so this is the copy there is: if a write stops after the erase,
    these are what to write again."""
    folder = backup_dir()
    folder.mkdir(parents=True, exist_ok=True)
    now = dt.datetime.now()
    data = {"format": "stampbook-history", "version": 1, "saved": now.astimezone().isoformat(timespec="seconds"),
            "records": [r.to_dict() for r in records]}
    if vin:
        data["vin"] = vin
    path = folder / f"{vin + ' ' if vin else ''}before erase {now:%Y-%m-%d %H.%M.%S}.json"
    path.write_text(json.dumps(data, indent=2), encoding="utf-8")
    return path


# the pages that open other people's drive files (Drive Replay, Video Overlay) are "viewer" pages.
VIEWER_PAGES = {"/replay": "replay.html", "/overlay": "overlay.html"}


def inline_script_hashes() -> list[str]:
    """CSP hashes of the pages' inline scripts (index.html's theme snippet, replay.html's import map), worked
    out from the files so an edit to one can't silently break the page."""
    found = set()
    for page in ("index.html", *VIEWER_PAGES.values()):
        html = (STATIC / page).read_text(encoding="utf-8")
        for body in re.findall(r"<script(?![^>]*\bsrc=)[^>]*>(.*?)</script>", html, re.S):
            found.add("'sha256-" + base64.b64encode(hashlib.sha256(body.encode()).digest()).decode() + "'")
    return sorted(found)


def content_security_policy(viewer: bool, hashes: list[str]) -> str:
    """no script but the tool's own files and the hashed inline ones, on every page. The service-history
    page talks to this server only; the viewer pages also load map imagery and terrain from the internet
    (https), decode car models with WebAssembly and run the map's worker from a blob."""
    scripts = " ".join(["'self'", *(["'wasm-unsafe-eval'"] if viewer else []), *hashes])
    common = (f"default-src 'self'; script-src {scripts}; style-src 'self' 'unsafe-inline'; font-src 'self' data:; "
              "object-src 'none'; base-uri 'none'; frame-ancestors 'none'")
    if viewer:
        return (f"{common}; img-src 'self' data: blob: https:; connect-src 'self' data: blob: https:; "
                "worker-src 'self' blob:; child-src 'self' blob:; media-src 'self' data: blob:; form-action 'none'")
    return f"{common}; img-src 'self' data: blob:; connect-src 'self'; form-action 'none'"


def create_app(default_host: str = "", default_port: int = hsfz.DIAG_PORT, simulated: bool = False,
               main_port: int | None = None, viewer_port: int | None = None) -> Flask:
    """The app. With `viewer_port`, the same app also serves the viewer pages on that second port (a second
    origin): there they can't call the car API, and on the main port they redirect there. Without it
    (the tests), one port serves everything."""
    app = Flask(__name__, static_folder=None)
    car = app.config["CAR_GUARD"] = CarGuard()
    if viewer_port and not main_port:
        raise ValueError("a viewer port needs the main port")
    hashes = inline_script_hashes()
    policies = {False: content_security_policy(False, hashes), True: content_security_policy(True, hashes)}

    def served_port() -> int:
        try:
            return int(request.environ.get("SERVER_PORT") or 80)
        except ValueError:
            return 80

    def other_origin(port: int):
        name = (_split_host(request.headers.get("Host", "")) or ("127.0.0.1", None))[0]
        host = f"[{name}]" if ":" in name else name
        target = f"http://{host}:{port}{request.path}"
        if request.query_string:
            target += "?" + request.query_string.decode("latin-1")
        return redirect(target, code=302)

    @app.after_request
    def security_headers(response):
        if response.mimetype == "text/html":
            viewer = request.path in VIEWER_PAGES or request.path.startswith("/static/")
            response.headers["Content-Security-Policy"] = policies[viewer]
        response.headers.setdefault("X-Content-Type-Options", "nosniff")
        response.headers.setdefault("Referrer-Policy", "no-referrer")
        return response

    @app.before_request
    def only_own_pages():
        # a page on another site (or a rebound DNS name) must not reach the API, e.g. /api/write.
        problem = same_origin_problem(request.environ, request.headers)
        # a plain cross-site GET carries no Origin, but a browser marks it with Sec-Fetch-Site; without
        # this, GET /api/status?host=X from any site made this server send UDP/TCP to an address of its choosing.
        site = request.headers.get("Sec-Fetch-Site")
        if not problem and request.path.startswith("/api/") and site not in (None, "same-origin", "none"):
            problem = f"{site} request"
        if problem:
            raise Forbidden(f"{problem}: open Boostbook for Desktop at its own address")

    @app.before_request
    def separate_viewers():
        if not viewer_port:
            return None
        path = request.path
        if served_port() == viewer_port:
            # The viewer origin: its pages and the static files they load, nothing else.
            if path in VIEWER_PAGES or path.startswith("/static/"):
                return None
            if path.startswith("/api/"):
                raise Forbidden("the replay and overlay pages have no access to the car")
            return other_origin(main_port)
        # The main origin: viewer pages (and any page under /static) belong on the viewer port.
        if path in VIEWER_PAGES or (path.startswith("/static/") and path.endswith(".html")):
            return other_origin(viewer_port)
        return None

    @app.errorhandler(Forbidden)
    @app.errorhandler(UnsupportedMediaType)
    def refused(e):
        return jsonify(error=e.description), e.code

    def json_body() -> dict:
        """The request's JSON object (a list, string or number used to end in a 500)."""
        body = request.get_json()
        if not isinstance(body, dict):
            raise BadBody("the request body must be a JSON object")
        return body

    def records_from_body(body: dict) -> list[ServiceRecord]:
        raw = body.get("records", [])
        if not isinstance(raw, list) or not all(
            isinstance(r, dict) and isinstance(r.get("items", []), list) and all(isinstance(i, dict) for i in r.get("items", []))
            for r in raw
        ):
            raise BadBody("records must be a list of objects, each with a list of item objects")
        records = [ServiceRecord.from_dict(r) for r in raw]
        for r in records:
            r.validate()
        return records

    def connection(body: dict, keep_log: bool = True) -> hsfz.HsfzClient:
        host = body.get("host") or default_host
        if not isinstance(host, str) or not host.strip():
            raise hsfz.HsfzError("no vehicle IP address set")
        return hsfz.HsfzClient(host.strip(), int(body.get("port") or default_port), keep_log=keep_log)

    @app.errorhandler(NotCbsOwner)
    @app.errorhandler(RecordError)
    @app.errorhandler(hsfz.HsfzError)
    @app.errorhandler(OSError)
    @app.errorhandler(TypeError)  # int(None), a number where text belongs: a malformed body, not a crash
    @app.errorhandler(ValueError)
    @app.errorhandler(KeyError)
    def bad_request(e):
        return jsonify(error=str(e)), 400

    @app.errorhandler(CarBusy)
    def car_busy(e):
        return jsonify(error=str(e), busy=True), 409

    @app.get("/")
    def index():
        return send_from_directory(STATIC, "index.html")

    @app.get("/replay")
    def replay():
        """Drive Replay: plays back drives logged by the iOS app, in the browser."""
        return send_from_directory(STATIC, "replay.html")

    @app.get("/overlay")
    def overlay():
        """Video Overlay: a drive's gauges over a video of it, lined up and exported, in the browser."""
        return send_from_directory(STATIC, "overlay.html")

    @app.get("/static/<path:name>")
    def static_file(name):
        return send_from_directory(STATIC, name)

    @app.get("/api/meta")
    def meta():
        return jsonify(
            item_types=ITEM_TYPES,
            record_statuses=RECORD_STATUSES,
            item_statuses=ITEM_STATUSES,
            max_items=MAX_ITEMS,
            version=__version__,
            simulated=simulated,
            default_host=default_host,
            default_port=default_port,
        )

    @app.get("/api/update")
    def update():
        """Whether a newer version is out (asked of the releases page at most once a day). The page
        calls this only while its "Check for updates" setting is on."""
        return jsonify(updates.check(__version__))

    @app.get("/api/status")
    def status():
        """Whether the car answers right now, for the header's connection light."""
        host = (request.args.get("host") or "").strip()
        port = request.args.get("port", default_port, type=int)
        if not host:
            return jsonify(state="not_set")
        if simulated and host == default_host and port == default_port:
            return jsonify(state="simulator", ip=host)
        try:
            # Never alongside another operation: the light says so instead of asking the car.
            with car.hold("checking the connection"):
                vehicle = hsfz.identify(host)
                if vehicle:
                    return jsonify(state="connected", ip=host, vin=vehicle.vin)
                if hsfz.reachable(host, port):
                    return jsonify(state="connected", ip=host, vin="")
                return jsonify(state="no_answer", ip=host)
        except CarBusy:
            return jsonify(state="busy", ip=host, detail=car.what)

    @app.post("/api/discover")
    def discover():
        with car.hold("finding the vehicle", wait=3):
            return jsonify(vehicles=[v.to_dict() for v in hsfz.discover()])

    @app.post("/api/plan")
    def plan():
        body = json_body()
        steps = write_plan(records_from_body(body), bool(body.get("erase")), bool(body.get("reset")))
        return jsonify(steps=[{"label": label, "request": req.hex(" ")} for label, req in steps])

    @app.post("/api/write")
    def write():
        body = json_body()
        records = records_from_body(body)
        erase, reset = bool(body.get("erase")), bool(body.get("reset"))
        if not records and not erase:
            raise RecordError("nothing to write")
        # Before an erase, a copy of the records on disk: the page's list is gone with a reload.
        vin = "".join(ch for ch in str(body.get("vin") or "").upper() if ch.isalnum())[:17]
        client = connection(body)
        with car.hold("writing the service history", wait=3):
            # Saved once the car is ours, so a busy refusal leaves no stray copy behind.
            backup = str(save_backup(records, vin)) if erase else None
            with client:
                results = HeadUnit(client).write_history(records, erase=erase, reset=reset)
        return jsonify(results=[r.to_dict() for r in results], frames=client.log, backup=backup,
                       outcome=HeadUnit.outcome(records, erase, results))

    @app.post("/api/read")
    def read_history():
        """experimental (not yet tested on a car): ask the head unit for its own service history (F020, then
        the file it names). Read-only: HeadUnit.read_history sends nothing but the export and a file read."""
        body = json_body()
        vin = "".join(ch for ch in str(body.get("vin") or "").upper() if ch.isalnum())[:17]
        client = connection(body)
        with car.hold("reading the service history", wait=3):
            with client:
                read = HeadUnit(client).read_history()
        saved = save_read(read, client.log, vin)
        return jsonify(read=read.to_dict(), frames=client.log, saved=saved)

    def hex_or_none(data: bytes | None) -> str | None:
        return data.hex(" ") if data is not None else None

    # resets only for items the cluster listed in the last read (codes, kept per app).
    last_read: set[int] = set()

    def read_items(client) -> tuple[list, list[dict]]:
        skipped: list[dict] = []
        items = read_cbs(client, skipped=skipped)
        last_read.clear()
        last_read.update(i.code for i in items)
        return items, skipped

    @app.post("/api/cbs")
    def cbs():
        client = connection(json_body())
        with car.hold("reading CBS", wait=3), client:
            items, skipped = read_items(client)
            dme = read_dme_status(client)
        return jsonify(items=[i.to_dict() for i in items], skipped=skipped, dme_status=hex_or_none(dme))

    reset_names = {"oil": OIL, "brake_fluid": BRAKE_FLUID}

    @app.post("/api/cbs/reset")
    def cbs_reset():
        body = json_body()
        item = body.get("item")
        if item is None or item == "":
            item = "oil"
        # An item code (any item the cluster lists), or one of the older names.
        item = reset_names[item] if isinstance(item, str) else int(item)
        if not 0 < item <= 0xFF:
            raise ValueError("CBS item code must be within 01-FF")
        if item not in last_read:
            raise ValueError(f"CBS item 0x{item:02X} wasn't listed by the cluster: read CBS first, then reset an item it lists")

        def status(client):
            # DME items show in its raw DID 0x1001; the rest in their cluster slot 0x41xx.
            if owner(item) == DME:
                return {"raw": hex_or_none(read_dme_status(client))}
            found = read_item(client, item)
            return found.to_dict() if found else None

        client = connection(body)
        with car.hold("resetting a CBS item", wait=3), client:
            check_owner(client, item)  # the target unit keeps this item, or nothing is written
            before = status(client)
            reset_cbs(client, item)
            after = status(client)
            items, skipped = read_items(client)
        return jsonify(items=[i.to_dict() for i in items], skipped=skipped, before=before, after=after, frames=client.log)

    @app.post("/api/probe/routines")
    def probe_routines():
        client = connection(json_body())
        with car.hold("asking for routine results", wait=3), client:
            results = HeadUnit(client).probe_routine_results()
        return jsonify(results=[r.to_dict() for r in results], frames=client.log)

    scans: dict[int, dict] = {}
    scan_lock = threading.Lock()

    @app.post("/api/probe/dids")
    def probe_dids():
        body = json_body()
        start, end = int(body["start"], 16), int(body["end"], 16)
        if not 0 <= start <= end <= 0xFFFF:
            raise ValueError("DID range must be within 0000-FFFF")
        ecu = int(body.get("ecu") or "63", 16)
        if not 0 <= ecu <= 0xFF:
            raise ValueError("ECU address must be within 00-FF")
        session = int(body.get("session") or "01", 16)
        if session not in SESSION_PATHS:
            raise ValueError("session must be 01, 03 or 42")
        if session != 0x01 and body.get("allow_session_change") is not True:
            # 03/42 put the unit (any address, airbag and DSC included) in another diagnostic session and
            # hold it there for the whole scan; that is a change to the car, so it takes its own switch.
            raise ValueError("session 03 or 42 changes the unit's diagnostic session for the whole scan: "
                             "turn on 'Allow a session change' to use it, with the engine off")
        patterns = {}
        if body.get("known_date"):
            km = body.get("known_km")
            patterns = known_entry_patterns(
                dt.date.fromisoformat(body["known_date"]), int(km) if km not in (None, "") else None
            )
        client = connection(body, keep_log=False)  # a full sweep would log ~200k frames nobody reads
        # The scan holds the car until its thread ends; a write or reset meanwhile is refused.
        car.take(f"a DID scan of ECU 0x{ecu:02X} is running", wait=3)
        try:
            client.connect()
            unit = HeadUnit(client, ecu)
            if session != 0x01:
                unit.enter_session(session)
        except BaseException:
            client.close()
            car.give()
            raise
        with scan_lock:
            # keep only the last few finished scans; each can hold thousands of hits.
            for old in sorted(k for k, v in scans.items() if v["done"])[:-KEEP_SCANS]:
                del scans[old]
            scan_id = max(scans, default=0) + 1
            scan = scans[scan_id] = {
                "ecu": ecu, "session": session, "start": start, "end": end, "current": start, "hits": [], "done": False, "stop": False, "error": None, "dropped": 0,
            }

        def failed(where: str, e: Exception) -> None:
            # a transport error is a hit the page shows, not a silent end that reads as "finished".
            scan["hits"].append({"did": f"0x{scan['current']:04X}", "error": f"{where}: {e}"})
            scan["error"] = f"{where}: {e}"

        def keep_hit(hit: dict) -> None:
            if len(scan["hits"]) < MAX_HITS or "error" in hit:
                scan["hits"].append(hit)
            else:
                scan["dropped"] += 1

        def run():
            try:
                unit.probe_dids(
                    start,
                    end,
                    patterns,
                    on_hit=keep_hit,
                    on_progress=lambda did: scan.__setitem__("current", did),
                    should_stop=lambda: scan["stop"],
                    keep_alive=2.0 if session != 0x01 else None,
                )
                stopped = next((h for h in scan["hits"] if "error" in h), None)
                if stopped:
                    scan["error"] = f"scan stopped at {stopped['did']}: {stopped['error']}"
            except Exception as e:  # tester-present or the connection failing ends the scan: say so
                failed("scan stopped", e)
            finally:
                if session != 0x01:
                    try:
                        unit.enter_session(0x01)
                    except (hsfz.HsfzError, OSError) as e:
                        failed("could not return the unit to the default session (it returns by itself after a few seconds)", e)
                client.close()
                car.give()
                scan["done"] = True

        threading.Thread(target=run, daemon=True).start()
        return jsonify(id=scan_id)

    @app.get("/api/probe/dids/<int:scan_id>")
    def probe_dids_status(scan_id):
        scan = scans.get(scan_id)
        if scan is None:
            raise KeyError(f"no scan {scan_id} (only the last {KEEP_SCANS} finished scans are kept)")
        since = request.args.get("since", 0, type=int)
        return jsonify(
            ecu=scan["ecu"], session=scan["session"], start=scan["start"], end=scan["end"], current=scan["current"], done=scan["done"], error=scan["error"], dropped=scan["dropped"],
            total_hits=len(scan["hits"]), hits=scan["hits"][since:],
        )

    @app.post("/api/probe/dids/<int:scan_id>/stop")
    def probe_dids_stop(scan_id):
        if scan_id in scans:
            scans[scan_id]["stop"] = True
        return jsonify(ok=True)

    @app.post("/api/qr")
    def qr():
        """The history as QR codes for Stampbook to scan: the records themselves, no URL."""
        body = json_body()
        records = records_from_body(body)
        if not records:
            raise RecordError("add a record first")
        vin = (body.get("vin") or "").strip().upper()
        if vin and (len(vin) != 17 or not vin.isalnum() or not vin.isascii()):
            raise RecordError("a VIN is 17 letters and digits")
        parts = transfer.to_parts(records, vin, body.get("name") or "")
        return jsonify(parts=parts, svgs=transfer.qr_svgs(parts))

    @app.post("/api/import/tst")
    def import_tst():
        erase, records = parse_tst(request.get_data(as_text=True))
        return jsonify(erase=erase, records=[r.to_dict() for r in records])

    @app.post("/api/export/tst")
    def export_tst():
        body = json_body()
        return dump_tst(records_from_body(body), bool(body.get("erase"))), 200, {"Content-Type": "text/plain"}

    return app
