"""the car API asks for a per-start secret that only the tool's own page is served with, so a program on this
computer (which sends no Origin) can't erase the head unit's history through it. And the page's own words about what
the head unit read, a .tst import and an erase do."""

import datetime as dt
import re
from pathlib import Path

import pytest

from bmw_service_manager import simulator
from bmw_service_manager.records import ServiceItem, ServiceRecord
from bmw_service_manager.web import TOKEN_HEADER, create_app

OWN = "http://127.0.0.1:8800"
STATIC = Path(__file__).parents[1] / "bmw_service_manager" / "static"
RECORD = ServiceRecord(dt.date(2026, 10, 13), 85000, True, "1234567", 1, [ServiceItem(1)]).to_dict()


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


def no_token(client):
    client.environ_base.pop("HTTP_X_BOOSTBOOK_TOKEN", None)
    return client


def page_token(client) -> str:
    page = client.get("/", base_url=OWN)
    assert page.status_code == 200 and page.headers["Cache-Control"] == "no-store"
    return re.search(r'<meta name="boostbook-token" content="([^"]+)">', page.get_data(as_text=True)).group(1)


def test_an_erase_without_the_secret_is_refused(client, car, tmp_path, monkeypatch):
    _, hu = car
    monkeypatch.setenv("BOOSTBOOK_BACKUP_DIR", str(tmp_path))
    dealer = ServiceRecord(dt.date(2025, 1, 2), 40000, True, "7654321", 1, [ServiceItem(1)])
    hu.records.append(dealer)
    body = {"records": [RECORD], "erase": True, "reset": False}
    token = page_token(client)
    no_token(client)
    # No Origin (a local program), with no secret, a wrong one, or one from another start of the tool.
    for headers in ({}, {TOKEN_HEADER: ""}, {TOKEN_HEADER: "guess"}, {TOKEN_HEADER: create_app().config["API_TOKEN"]}):
        res = client.post("/api/write", base_url=OWN, json=body, headers=headers)
        assert res.status_code == 403 and "reload" in res.get_json()["error"]
    assert hu.records == [dealer] and list(tmp_path.iterdir()) == [], "nothing sent, nothing saved"
    res = client.post("/api/write", base_url=OWN, json=body, headers={TOKEN_HEADER: token})
    assert res.status_code == 200 and [r.mileage_km for r in hu.records] == [85000]


@pytest.mark.parametrize("method,path,body", [
    ("get", "/api/meta", None),
    ("get", "/api/status?host=192.0.2.1", None),
    ("post", "/api/discover", {}),
    ("post", "/api/read", {}),
    ("post", "/api/cbs", {}),
    ("post", "/api/cbs/reset", {"item": "oil"}),
    ("post", "/api/probe/routines", {}),
    ("post", "/api/probe/dids", {"start": "F000", "end": "F001"}),
    ("post", "/api/plan", {"records": [RECORD]}),
])
def test_every_api_route_asks_for_the_secret(client, car, method, path, body):
    _, hu = car
    no_token(client)
    res = getattr(client, method)(path, base_url=OWN, **({"json": body} if body is not None else {}))
    assert res.status_code == 403
    assert hu.resets == 0 and not client.application.config["CAR_GUARD"].busy


def test_the_page_is_served_with_this_starts_secret(client):
    token = page_token(client)
    assert token == client.application.config["API_TOKEN"] and len(token) >= 32
    assert create_app().config["API_TOKEN"] != token, "a new secret each start"
    assert client.get("/api/meta", base_url=OWN, headers={TOKEN_HEADER: token}).status_code == 200
    # The pages without the API need nothing: the viewer pages and the static files.
    no_token(client)
    for path in ("/replay", "/overlay", "/static/app.js"):
        assert client.get(path, base_url=OWN).status_code == 200, path


def test_the_page_sends_the_secret_on_every_call():
    js = (STATIC / "app.js").read_text()
    assert 'document.querySelector(\'meta[name="boostbook-token"]\')' in js
    assert '"X-Boostbook-Token": TOKEN' in js
    assert js.count("fetch(") == 1, "every call goes through api()"


def test_the_read_says_it_can_change_the_session():
    # the read can put the head unit in its extended session (10 03) for a few seconds; the page says so.
    html = (STATIC / "index.html").read_text()
    assert "nothing is written and the head unit carries on as normal" not in html and "It only reads" not in html
    assert "extended diagnostic session for a few seconds, then back to normal" in html


def test_a_tst_import_never_ticks_erase():
    # a file can ask for an erase; the box stays as it was and the page says what the file asked.
    js = (STATIC / "app.js").read_text()
    assert not re.search(r'\$\("#erase"\)\.checked\s*=', js)
    assert '$("#erase-asked").hidden = !res.erase' in js
    assert 'id="erase-asked"' in (STATIC / "index.html").read_text()


def test_the_erase_text_is_true():
    # the head unit's history isn't read before an erase (the diagnostic read is experimental and an NBT Evo
    # doesn't answer it); the page no longer says it can't be, and points at Read from the car for a copy.
    html = (STATIC / "index.html").read_text()
    assert "can't be read first" not in html and "cannot be read back" not in html
    assert "It isn't read first, so it can't be put back" in html
    assert "use Read from the car first" in html
