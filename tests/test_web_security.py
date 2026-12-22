"""only the tool's own pages may use the API. A page on another site open in the same browser must
not write service records (/api/write) or reset CBS (/api/cbs/reset) on a connected car."""

import datetime as dt
import json
import re
import threading
import urllib.error
import urllib.request
from pathlib import Path

import pytest
from werkzeug.serving import make_server

from bmw_service_manager import simulator
from bmw_service_manager.records import ServiceItem, ServiceRecord
from bmw_service_manager.web import create_app

OWN = "http://127.0.0.1:8800"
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


def write_body():
    return {"records": [RECORD], "erase": True, "reset": False}


def test_cross_site_text_plain_write_is_refused(client, car):
    # What a <form enctype="text/plain"> or a no-preflight fetch from another site sends.
    _, hu = car
    before = list(hu.records)
    res = client.post(
        "/api/write", base_url=OWN, data=json.dumps(write_body()),
        headers={"Content-Type": "text/plain", "Origin": "https://evil.example"},
    )
    assert res.status_code == 403
    assert "Origin" in res.get_json()["error"]
    assert hu.records == before


def test_text_plain_body_is_refused_even_without_an_origin(client, car):
    # JSON bodies only: no more get_json(force=True).
    _, hu = car
    for path in ("/api/write", "/api/cbs/reset", "/api/plan", "/api/cbs"):
        res = client.post(path, base_url=OWN, data=json.dumps(write_body()), headers={"Content-Type": "text/plain"})
        assert res.status_code == 415, path
        assert res.get_json()["error"]
    assert hu.records == []
    assert hu.resets == 0


@pytest.mark.parametrize("origin", ["https://evil.example", "http://127.0.0.1:9999", "http://localhost:8800", "null", "https://127.0.0.1:8800"])
def test_foreign_origin_is_refused_even_with_a_json_body(client, car, origin):
    _, hu = car
    for path, body in (("/api/write", write_body()), ("/api/cbs/reset", {"item": "oil"})):
        res = client.post(path, base_url=OWN, json=body, headers={"Origin": origin})
        assert res.status_code == 403, (path, origin)
    assert hu.records == []
    assert hu.resets == 0


@pytest.mark.parametrize("host", ["evil.example:8800", "127.0.0.1:9999", "rebind.evil.example"])
def test_foreign_host_is_refused(client, host):
    # DNS rebinding: another site's name pointed at 127.0.0.1, so the browser calls it same-origin.
    res = client.get("/api/meta", base_url=OWN, headers={"Host": host})
    assert res.status_code == 403
    res = client.post("/api/cbs/reset", base_url=OWN, json={"item": "oil"}, headers={"Host": host, "Origin": f"http://{host}"})
    assert res.status_code == 403


def test_own_requests_are_accepted(client, car):
    _, hu = car
    for base in (OWN, "http://localhost:8800", "http://[::1]:8800"):
        h = {"Origin": base}
        env = {"SERVER_PORT": "8800"}  # the test client gets the port of an IPv6 base_url wrong; a real server doesn't
        assert client.get("/", base_url=base, environ_overrides=env).status_code == 200
        assert client.get("/api/meta", base_url=base, environ_overrides=env).status_code == 200
        assert client.post("/api/plan", base_url=base, json=write_body(), headers=h, environ_overrides=env).status_code == 200
    res = client.post("/api/write", base_url=OWN, json=write_body(), headers={"Origin": OWN})
    assert res.status_code == 200, res.get_json()
    assert all(r["ok"] for r in res.get_json()["results"])
    assert len(hu.records) == 1
    client.post("/api/cbs", base_url=OWN, json={}, headers={"Origin": OWN})
    res = client.post("/api/cbs/reset", base_url=OWN, json={"item": "oil"}, headers={"Origin": OWN})
    assert res.status_code == 200, res.get_json()
    # The .tst import is the one text body, and only from the tool's own page.
    tst = client.post("/api/export/tst", base_url=OWN, json=write_body(), headers={"Origin": OWN})
    assert tst.status_code == 200
    res = client.post("/api/import/tst", base_url=OWN, data=tst.data, headers={"Content-Type": "text/plain", "Origin": OWN})
    assert res.status_code == 200
    res = client.post("/api/import/tst", base_url=OWN, data=tst.data, headers={"Content-Type": "text/plain", "Origin": "https://evil.example"})
    assert res.status_code == 403


def test_real_server_on_its_chosen_port(car):
    # The port is picked at start-up (8800 or the next free one), so the check uses the one it serves on.
    (host, port), hu = car
    web = make_server("127.0.0.1", 0, create_app(default_host=host, default_port=port), threaded=True)
    threading.Thread(target=web.serve_forever, daemon=True).start()
    own = f"http://127.0.0.1:{web.server_port}"
    try:
        # the page carries this start's secret, and every API call sends it.
        with urllib.request.urlopen(own + "/", timeout=10) as r:
            token = re.search(r'<meta name="boostbook-token" content="([^"]+)">', r.read().decode()).group(1)

        def post(path, body, origin, ctype="application/json", token=token):
            req = urllib.request.Request(own + path, data=json.dumps(body).encode(), method="POST",
                                         headers={"Content-Type": ctype, "Origin": origin, "X-Boostbook-Token": token})
            try:
                with urllib.request.urlopen(req, timeout=10) as r:
                    return r.status
            except urllib.error.HTTPError as e:
                return e.code

        assert post("/api/cbs/reset", {"item": "oil"}, "https://evil.example", "text/plain") == 403
        assert post("/api/cbs/reset", {"item": "oil"}, own, "text/plain") == 415
        assert hu.resets == 0
        assert post("/api/cbs", {}, own) == 200
        assert post("/api/cbs/reset", {"item": "oil"}, own, token="") == 403  # no secret, no reset
        assert post("/api/cbs/reset", {"item": "oil"}, own) == 200
        assert post("/api/plan", write_body(), own) == 200
    finally:
        web.shutdown()
        web.server_close()


def test_pages_send_json():
    # The page's one fetch helper: objects go as application/json; only the .tst import sends text.
    static = Path(__file__).parents[1] / "bmw_service_manager" / "static"
    js = (static / "app.js").read_text()
    assert '"Content-Type": typeof body === "string" ? "text/plain" : "application/json"' in js
    assert '"X-Boostbook-Token": TOKEN' in js  # every call carries the page's secret
    assert "JSON.stringify(body)" in js
    text_calls = re.findall(r'api\("([^"]+)", await file\.text\(\)', js)
    assert text_calls == ["/api/import/tst"]
    # No other page or script posts to the API by itself.
    for f in static.rglob("*"):
        if f.suffix in (".js", ".html") and f.name != "app.js":
            assert not re.search(r"fetch\([^)]*/api/", f.read_text(errors="ignore")), f


def test_vendored_code_ships_its_licences():
    """each vendored library's licence text is served beside it (MIT and BSD ask for the notice), Tabler's icons'
    included; the replay page names every map server a drive's area is sent to."""
    client = create_app().test_client()
    for name in ["maplibre", "three", "mp4-muxer", "tabler"]:
        page = client.get(f"/static/vendor/LICENSE-{name}.txt")
        assert page.status_code == 200 and (b"Permission" in page.data or b"Redistribution" in page.data), name
    text = client.get("/replay").get_data(as_text=True)
    for provider in ["NSW", "Queensland", "Tasmanian", "Esri", "OpenTopoMap", "OpenStreetMap", "AWS"]:
        assert provider in text, provider
