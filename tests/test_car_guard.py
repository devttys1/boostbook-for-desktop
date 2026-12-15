"""one car operation at a time. A write, a CBS reset or a second scan while a DID scan runs is
refused with a clear message, and the status light doesn't open its own connection meanwhile."""

import datetime as dt
import threading
import time

import pytest

from bmw_service_manager import simulator
from bmw_service_manager.records import ServiceItem, ServiceRecord
from bmw_service_manager.web import create_app

RECORD = ServiceRecord(dt.date(2026, 10, 13), 85000, True, "1234567", 1, [ServiceItem(1)]).to_dict()


@pytest.fixture
def slow_car():
    server, hu = simulator.start()
    original = hu.handle
    release = threading.Event()

    def handle(uds):
        if uds[0] == 0x22:
            release.wait(0.05)  # a scan that takes a while
        return original(uds)

    hu.handle = handle
    yield server.server_address, hu, release
    release.set()
    server.shutdown()
    server.server_close()


def test_write_and_reset_refused_while_a_scan_runs(slow_car):
    (host, port), hu, release = slow_car
    client = create_app(default_host=host, default_port=port).test_client()
    assert client.post("/api/cbs", json={}).status_code == 200  # so a reset of oil would otherwise be allowed
    scan_id = client.post("/api/probe/dids", json={"start": "0000", "end": "0FFF"}).get_json()["id"]

    res = client.post("/api/write", json={"records": [RECORD], "erase": True})
    assert res.status_code == 409
    assert "DID scan" in res.get_json()["error"]
    assert client.post("/api/cbs/reset", json={"item": "oil"}).status_code == 409
    assert client.post("/api/cbs", json={}).status_code == 409
    assert client.post("/api/probe/dids", json={"start": "0000", "end": "0001"}).status_code == 409
    status = client.get(f"/api/status?host={host}&port={port}").get_json()
    assert status["state"] == "busy" and "DID scan" in status["detail"]
    assert hu.records == [] and hu.resets == 0

    client.post(f"/api/probe/dids/{scan_id}/stop", json={})
    deadline = time.monotonic() + 10
    while not client.get(f"/api/probe/dids/{scan_id}").get_json()["done"]:
        assert time.monotonic() < deadline
        time.sleep(0.02)
    # Free again once the scan has stopped.
    res = client.post("/api/write", json={"records": [RECORD], "erase": True})
    assert res.status_code == 200, res.get_json()
    assert len(hu.records) == 1


def test_two_writes_at_once_do_not_overlap(slow_car):
    (host, port), hu, _ = slow_car
    app = create_app(default_host=host, default_port=port)
    guard = app.config["CAR_GUARD"]
    guard.take("a test holding the car")
    try:
        res = app.test_client().post("/api/write", json={"records": [RECORD], "erase": True})
        assert res.status_code == 409 and "a test holding the car" in res.get_json()["error"]
    finally:
        guard.give()
    assert app.test_client().post("/api/write", json={"records": [RECORD], "erase": True}).status_code == 200
