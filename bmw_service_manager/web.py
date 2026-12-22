"""Local web UI and JSON API."""

from __future__ import annotations

import base64
import datetime as dt
import hashlib
import hmac
import ipaddress
import json
import os
import re
import secrets
import sys
import threading
from contextlib import contextmanager
from pathlib import Path
from types import SimpleNamespace
from urllib.parse import urlsplit

from flask import Flask, Response, jsonify, redirect, request, send_from_directory
from werkzeug.exceptions import Forbidden, UnsupportedMediaType

from . import __version__, hsfz, ssh_history, transfer, updates
from .cbs import BRAKE_FLUID, DME, OIL, NotCbsOwner, check_owner, owner, read_cbs, read_dme_status, read_item, reset_cbs
from .headunit import SESSION_PATHS, HeadUnit, HistoryRead, hex_dump, write_plan
# A private build's add-ons (none in a published copy, where this is None): their own routes, options and page parts.
try:
    from . import addons
except ImportError:  # the public copy
    addons = None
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


def ssh_known_hosts() -> Path:
    """The head unit's SSH host key, learned on the first read over SSH (its own file, not the user's ~/.ssh)."""
    return data_dir() / "ssh" / "head-unit-known-hosts"


def refusals_path() -> Path:
    """each car's head-unit refusal of 31 03 F0 20, by VIN, so it isn't asked again; and ("<VIN> extended") what
    it refused in the extended session, so that isn't tried again. Kept with the reads (BOOSTBOOK_READS_DIR in the
    tests)."""
    return reads_dir() / "head-unit-refusals.json"


# a refusal is remembered this long, then the head unit is asked again (a software update can change its answer).
REFUSAL_DAYS = 7


def head_unit_refusals(now: dt.datetime | None = None) -> dict[str, str]:
    """The refusals still in force: {key: refusal}. each is kept with the time it was seen and lapses after
    REFUSAL_DAYS; an entry without a time (saved before) has lapsed, and so has the old shared no-VIN key "-"."""
    now = now or dt.datetime.now(dt.timezone.utc)
    found = {}
    for key, value in _stored_refusals().items():
        if not isinstance(value, dict) or key == "-" or key.startswith("- "):
            continue
        try:
            seen = dt.datetime.fromisoformat(str(value["at"]))
        except (KeyError, ValueError):
            continue
        if seen.tzinfo is None:
            seen = seen.replace(tzinfo=dt.timezone.utc)
        if dt.timedelta(0) <= now - seen < dt.timedelta(days=REFUSAL_DAYS):
            found[key] = str(value.get("refusal", ""))
    return found


def _stored_refusals() -> dict:
    try:
        data = json.loads(refusals_path().read_text())
    except (OSError, ValueError):
        return {}
    return data if isinstance(data, dict) else {}


def remember_head_unit_refusal(vin: str, refusal: str, now: dt.datetime | None = None) -> None:
    """only for a car with a VIN (cars without one would share an entry), with the time, so it lapses."""
    if not vin or vin == "-" or vin.startswith("- "):
        return
    now = now or dt.datetime.now(dt.timezone.utc)
    all_ = {k: v for k, v in _stored_refusals().items() if isinstance(v, dict)}  # lapsed old-format entries go
    all_[vin] = {"refusal": refusal, "at": now.isoformat(timespec="seconds")}
    path = refusals_path()
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(all_, indent=1, sort_keys=True))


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
        f"Routine results (31 03 F0 20): {read.results_answer.hex(' ') or read.results_refused or ('(not asked: refused before, ' + read.results_skipped + ')' if read.results_skipped else '(not asked)')}",
        f"Extended session (10 03): {read.extended_line()}",
        f"Back to the default session (10 01): {read.session_end or '(not needed)'}",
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
    unit's own history isn't read first (the diagnostic read is experimental and an NBT Evo doesn't answer
    it), so this is the copy there is: if a write stops after the erase, these are what to write again."""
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


def save_history_backup(read: HistoryRead, vin: str = "") -> dict:
    """The head unit's own history, saved before it is replaced over SSH: the read's log and raw bytes (save_read) and,
    beside them, the records as a .json that Import JSON reads. Read back from the disk and compared with the head
    unit's bytes; ssh_history.SshError if they wouldn't come back exactly, so a write never relies on a bad copy."""
    paths = save_read(read, [], vin)
    now = dt.datetime.now()
    data = {"format": "stampbook-history", "version": 1, "saved": now.astimezone().isoformat(timespec="seconds"),
            "records": [r.to_dict() for r, _ in read.records or []]}
    if vin:
        data["vin"] = vin
    path = Path(paths["log"]).with_suffix(".json")
    path.write_text(json.dumps(data, indent=2), encoding="utf-8")
    again = [ServiceRecord.from_dict(r) for r in json.loads(path.read_text(encoding="utf-8"))["records"]]
    try:
        same = b"".join(r.encode() for r in again) == read.data and Path(paths["file"]).read_bytes() == read.data
    except (RecordError, ValueError):
        same = False
    if not same:
        raise ssh_history.SshError("Nothing was written: the head unit's history has details a backup couldn't put back "
                                   f"exactly. What was read is saved: {', '.join(paths.values())}")
    paths["json"] = str(path)
    return paths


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


# the per-start secret every /api/ request must carry. The page gets it in this tag (index() fills it in).
TOKEN_HEADER = "X-Boostbook-Token"
TOKEN_META = '<meta name="boostbook-token" content="">'


def create_app(default_host: str = "", default_port: int = hsfz.DIAG_PORT, simulated: bool = False,
               main_port: int | None = None, viewer_port: int | None = None, options: dict | None = None,
               api_token: str | None = None) -> Flask:
    """The app. With `viewer_port`, the same app also serves the viewer pages on that second port (a second
    origin): there they can't call the car API, and on the main port they redirect there. Without it
    (the tests), one port serves everything. `api_token`: the secret the API asks for, new each start
    when not given; it's app.config["API_TOKEN"]."""
    app = Flask(__name__, static_folder=None)
    car = app.config["CAR_GUARD"] = CarGuard()
    token = app.config["API_TOKEN"] = api_token or secrets.token_urlsafe(32)
    addon = None  # registered at the end, once the helpers it uses exist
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

    @app.before_request
    def api_token_check():
        # the Origin/Host checks stop other sites, but a program on this computer sends no Origin. Every API
        # request carries the secret the page was served with, so only the tool's own page can reach the car.
        if request.path.startswith("/api/") and not hmac.compare_digest(
                request.headers.get(TOKEN_HEADER, "").encode(), token.encode()):
            raise Forbidden("this page is out of date: reload it")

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
        # the page carries this start's API secret; never cached, so a restarted tool's page has the new one.
        html = (STATIC / "index.html").read_text(encoding="utf-8")
        if TOKEN_META not in html:
            raise RuntimeError("index.html lost its boostbook-token tag")
        page = Response(html.replace(TOKEN_META, f'<meta name="boostbook-token" content="{token}">', 1),
                        mimetype="text/html")
        page.headers["Cache-Control"] = "no-store"
        return page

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
            page_scripts=["/static/ssh-history.js"] + (addon.page_scripts if addon else []),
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
            head_unit_backup = None
            if addon and erase:
                # An add-on's own copy of the head unit's history first; a refusal stops the write before anything is sent.
                stop, head_unit_backup = addon.before_erase(body, vin)
                if stop is not None:
                    return stop
            # Saved once the car is ours, so a busy refusal leaves no stray copy behind.
            backup = str(save_backup(records, vin)) if erase else None
            with client:
                results = HeadUnit(client).write_history(records, erase=erase, reset=reset)
        return jsonify(results=[r.to_dict() for r in results], frames=client.log, backup=backup,
                       head_unit_backup=head_unit_backup, outcome=HeadUnit.outcome(records, erase, results))

    @app.post("/api/read")
    def read_history():
        """experimental (not yet tested on a car): ask the head unit for its own service history (F020, then
        the file it names). Read-only: HeadUnit.read_history sends nothing but the export and a file read."""
        body = json_body()
        vin = "".join(ch for ch in str(body.get("vin") or "").upper() if ch.isalnum())[:17]
        client = connection(body)
        # a head unit that refused the export's results (31 03 F0 20) isn't asked for them again; for
        # REFUSAL_DAYS, and only a car with a VIN (without one, every car would share the answer).
        refusals = head_unit_refusals() if vin else {}
        refused = refusals.get(vin)
        # nor is the extended session tried again once something in it was refused.
        refused_extended = refusals.get(f"{vin} extended")
        with car.hold("reading the service history", wait=3):
            with client:
                read = HeadUnit(client).read_history(results_refused=refused, extended_refused=refused_extended)
        if vin and read.results_refused:
            remember_head_unit_refusal(vin, read.results_refused)
        if vin and read.extended_refused:
            remember_head_unit_refusal(f"{vin} extended", read.extended_refused)
        saved = save_read(read, client.log, vin)
        return jsonify(read=read.to_dict(), frames=client.log, saved=saved)

    @app.errorhandler(ssh_history.SshError)
    def ssh_failed(e):
        if isinstance(e, ssh_history.HostKeyChanged):
            return jsonify(error=str(e), new_head_unit={"host": e.host, "fingerprint": e.fingerprint}), 409
        return jsonify(error=str(e)), 400

    def _ssh_from(body: dict) -> tuple[str, str]:
        return str(body.get("ssh_host") or "").strip(), str(body.get("ssh_password") or "")

    def _vin_from(body: dict) -> str:
        return "".join(ch for ch in str(body.get("vin") or "").upper() if ch.isalnum())[:17]

    @app.post("/api/ssh/read")
    def ssh_read_history():
        """Read the head unit's service history file over SSH, after its developer shell has been enabled with the
        Bavarian SSH Client. Read-only; the SSH address and password are the user's own and nothing is built in."""
        body = json_body()
        host, password = _ssh_from(body)
        with car.hold("reading the service history over SSH", wait=3):
            read = ssh_history.read_history(host, password, known_hosts=ssh_known_hosts())
        saved = save_read(read, [], _vin_from(body))
        return jsonify(read=read.to_dict(), saved=saved)

    @app.post("/api/ssh/trust")
    def ssh_trust():
        """The user's yes to another head unit at an address where one is already known."""
        body = json_body()
        with car.hold("checking the head unit", wait=3):
            ssh_history.trust_head_unit(_ssh_from(body)[0], str(body.get("fingerprint") or ""), ssh_known_hosts())
        return jsonify(ok=True)

    def _ssh_plan(before: HistoryRead, records: list[ServiceRecord]) -> dict:
        """What a write would replace with what, for the erase panel. The two digests come back with the write, which
        is refused if either side has changed since."""
        new = [r.encode() for r in records]
        lost = 0
        for r, _ in before.records or []:
            if r.encode() in new:
                new.remove(r.encode())
            else:
                lost += 1
        return {"on_car": len(before.records or []), "to_write": len(records), "not_in_list": lost,
                "empty": before.stage == "empty", "seen": ssh_history.digest(before.data or b""),
                "replacement": ssh_history.digest(ssh_history.encode_history(records))}

    def _ssh_records(body: dict) -> list[ServiceRecord]:
        records = records_from_body(body)
        if not records:
            raise RecordError("nothing to write")
        return records

    @app.post("/api/ssh/write/check")
    def ssh_write_check():
        """What the page's erase panel shows: the records on the head unit now and those about to be written. Read-only."""
        body = json_body()
        host, password = _ssh_from(body)
        records = _ssh_records(body)
        with car.hold("reading the service history over SSH", wait=3):
            before = ssh_history.before_write(host, password, known_hosts=ssh_known_hosts())
        return jsonify(plan=_ssh_plan(before, records), before=before.to_dict())

    @app.post("/api/ssh/write")
    def ssh_write_history():
        """Replace the head unit's service history over SSH. Only what the erase panel showed is replaced, by only what
        it showed; an empty file only with the user's yes to that; the history is saved on this computer first."""
        body = json_body()
        host, password = _ssh_from(body)
        records = _ssh_records(body)
        if not body.get("seen") or not body.get("replacement"):
            return jsonify(error="Nothing was written: check what would be erased first."), 409
        with car.hold("writing the service history over SSH", wait=3):
            before = ssh_history.before_write(host, password, known_hosts=ssh_known_hosts())
            plan = _ssh_plan(before, records)
            if (plan["seen"], plan["replacement"]) != (body["seen"], body["replacement"]):
                return jsonify(error="Nothing was written: the list or the head unit's history has changed since you "
                                     "were asked. Start the write again."), 409
            if plan["empty"] and body.get("allow_empty") is not True:
                return jsonify(error="Nothing was written: the history file on the head unit is empty, and you haven't "
                                     "agreed to write to an empty file."), 409
            backup = save_history_backup(before, _vin_from(body))
            try:
                data, steps = ssh_history.write_history(host, password, records, before.data or b"",
                                                        known_hosts=ssh_known_hosts())
            except (ssh_history.SshError, OSError) as e:
                return jsonify(error=f"{e} The history as it was before the write is saved on this computer: "
                                     f"{backup['json']} (Import JSON reads it back), and as raw bytes: {backup['file']}",
                               backup=backup), 502
        return jsonify(ok=True, steps=[s.to_dict() for s in steps], backup=backup, bytes=len(data), written=len(records))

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

    if addons is not None:
        addon = addons.register(app, SimpleNamespace(car=car, connection=connection, json_body=json_body, save_read=save_read),
                                options or {})
    return app
