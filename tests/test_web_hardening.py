"""cross-site GETs, malformed bodies, scan memory, --bind and the update cache."""

import json
import subprocess
import sys
import time
from pathlib import Path

import pytest

from bmw_service_manager import simulator, updates, web
from bmw_service_manager.web import create_app

ROOT = Path(__file__).resolve().parents[1]


@pytest.fixture
def car():
    server, hu = simulator.start()
    yield server.server_address, hu
    server.shutdown()
    server.server_close()


@pytest.mark.parametrize("site", ["cross-site", "same-site"])
def test_cross_site_get_is_refused(car, site):
    (host, port), _ = car
    client = create_app(host, port).test_client()
    res = client.get(f"/api/status?host={host}&port={port}", headers={"Sec-Fetch-Site": site})
    assert res.status_code == 403
    assert client.get("/api/meta", headers={"Sec-Fetch-Site": site}).status_code == 403
    # The pages themselves may still be opened from a link elsewhere.
    assert client.get("/", headers={"Sec-Fetch-Site": site}).status_code == 200


@pytest.mark.parametrize("site", [None, "same-origin", "none"])
def test_own_and_typed_requests_pass(site):
    headers = {"Sec-Fetch-Site": site} if site else {}
    assert create_app().test_client().get("/api/meta", headers=headers).status_code == 200


@pytest.mark.parametrize("path, body", [
    ("/api/plan", []),
    ("/api/plan", "text"),
    ("/api/plan", {"records": "x"}),
    ("/api/plan", {"records": [1]}),
    ("/api/plan", {"records": [{"date": "2026-01-01", "mileage_km": 1, "items": [3]}]}),
    ("/api/plan", {"records": [{"date": 5, "mileage_km": 1}]}),
    ("/api/write", {"records": [], "erase": True, "host": 5}),
    ("/api/cbs", [1, 2]),
    ("/api/cbs/reset", {"item": None, "host": ["x"]}),
    ("/api/probe/dids", {"start": 5, "end": 6}),
    ("/api/qr", {"records": None}),
])
def test_malformed_bodies_are_400_not_500(path, body):
    res = create_app().test_client().post(path, json=body)
    assert res.status_code == 400, (path, body, res.status_code)
    assert res.get_json()["error"]


def test_finished_scans_are_pruned_and_not_logged(car, monkeypatch):
    (host, port), _ = car
    monkeypatch.setattr(web, "MAX_HITS", 2)
    client = create_app(host, port).test_client()
    ids = []
    for _ in range(web.KEEP_SCANS + 2):
        scan_id = client.post("/api/probe/dids", json={"ecu": "60", "start": "4100", "end": "4105"}).get_json()["id"]
        deadline = time.monotonic() + 10
        while not (s := client.get(f"/api/probe/dids/{scan_id}").get_json())["done"]:
            assert time.monotonic() < deadline
            time.sleep(0.02)
        assert s["total_hits"] == 2 and s["dropped"] == 2  # 4 answers, 2 kept
        ids.append(scan_id)
    client.post("/api/probe/dids", json={"ecu": "60", "start": "4100", "end": "4100"})
    gone = [i for i in ids if client.get(f"/api/probe/dids/{i}").status_code == 400]
    assert gone == ids[: len(ids) - web.KEEP_SCANS]


def run_main(*args):
    return subprocess.run([sys.executable, "-m", "bmw_service_manager", "--no-browser", *args], cwd=ROOT,
                          capture_output=True, text=True, timeout=20)


def test_bind_to_the_network_needs_allow_network():
    r = run_main("--bind", "0.0.0.0")
    assert r.returncode != 0
    assert "--allow-network" in r.stderr and "no password" in r.stderr
    assert "--allow-network" in run_main("--help").stdout


def test_bad_update_cache_is_ignored(tmp_path, monkeypatch):
    monkeypatch.delenv("BOOSTBOOK_NO_UPDATE_CHECK", raising=False)
    cache = tmp_path / "update.json"
    cache.write_text(json.dumps({"checked": 1000, "latest": 170}))
    assert updates.check("1.7.0", path=cache, now=1001, fetch=lambda _: "v1.8.0")["state"] == "newer"
    assert updates.check("1.7.0", path=tmp_path / "b.json", now=0, fetch=lambda _: None)["state"] == "unknown"
