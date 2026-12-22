"""The service history over SSH, in a real browser, against a pretend head unit (tests/ssh_head_unit.py). Every record
is made up."""

import datetime as dt
import sys
import threading
from pathlib import Path

import pytest

pytest.importorskip("playwright")

from playwright.sync_api import Page, expect  # noqa: E402
from werkzeug.serving import make_server  # noqa: E402

from bmw_service_manager import simulator, ssh_history, web  # noqa: E402
from bmw_service_manager.records import ServiceItem, ServiceRecord  # noqa: E402

sys.path.insert(0, str(Path(__file__).parents[1]))
from ssh_head_unit import HOST, FakeHeadUnit  # noqa: E402

OLD = b"".join(r.encode() for r in [
    ServiceRecord(dt.date(2026, 2, 3), 50000, True, "1234567", 1, [ServiceItem(1), ServiceItem(100, 2, 1200, 3)]),
    ServiceRecord(dt.date(2025, 2, 3), 30000, False, "7654321", 1, [ServiceItem(3)], correction=2),
    ServiceRecord(dt.date(2024, 2, 3), 15000, True, "", 3, [ServiceItem(1)]),
])


@pytest.fixture
def head_unit(monkeypatch, tmp_path):
    monkeypatch.setenv("BOOSTBOOK_READS_DIR", str(tmp_path / "reads"))
    monkeypatch.setattr(web, "data_dir", lambda: tmp_path / "data")
    return FakeHeadUnit(tmp_path / "hu", OLD).attach(monkeypatch)


@pytest.fixture
def app(page: Page, head_unit):
    server, _ = simulator.start()
    site = make_server("127.0.0.1", 0, web.create_app(*server.server_address), threaded=True)
    threading.Thread(target=site.serve_forever, daemon=True).start()
    errors = []
    page.on("pageerror", lambda e: errors.append(str(e)))
    page.on("console", lambda m: errors.append(m.text) if "Content Security Policy" in m.text else None)
    page.on("dialog", lambda d: pytest.fail(f"a browser dialog: {d.message}"))
    page.goto(f"http://127.0.0.1:{site.server_port}/")
    page.fill("#ssh-host", HOST)
    page.fill("#ssh-password", "pw")
    yield page
    site.shutdown()
    server.shutdown()
    server.server_close()
    assert not errors, errors


def add_record(page: Page, km: int) -> None:
    page.click("#add-record")
    rec = page.locator("#records .record").last
    rec.locator('[data-act="edit"]').click()
    rec.locator('[data-f="mileage_km"]').fill(str(km))
    rec.locator('[data-f="mileage_km"]').dispatch_event("change")


def test_the_erase_panel_counts_both_sides_and_the_backup_imports_back(app, head_unit, tmp_path):
    page, panel, out = app, app.locator("#erase-confirm"), app.locator("#ssh-write-output")
    add_record(page, 60_000)
    page.click("#ssh-write")
    expect(panel).to_be_visible()
    expect(page.locator("#ssh-on-car")).to_have_text("3 records")
    expect(page.locator("#ssh-to-write")).to_have_text("1 record")
    expect(page.locator("#ssh-fewer")).to_contain_text("2 fewer records")
    expect(panel).to_contain_text("3 records on the head unit aren't in the list")
    page.click("#erase-cancel")
    expect(panel).to_be_hidden()
    assert head_unit.live.read_bytes() == OLD, "cancelled: nothing written"

    page.click("#ssh-write")
    page.click("#erase-go")
    expect(out).to_contain_text("the head unit now holds 1 record")
    backup = next((tmp_path / "reads").glob("*.json"))
    expect(out).to_contain_text(str(backup))
    assert head_unit.live.read_bytes() != OLD

    # The promise in that message: Import JSON reads it back, and a write puts the same bytes on the head unit.
    page.set_input_files("#import-json", str(backup))
    expect(page.locator("#records .record")).to_have_count(3)
    page.click("#ssh-write")
    expect(page.locator("#ssh-to-write")).to_have_text("3 records")
    expect(page.locator("#ssh-fewer")).to_have_count(0)
    page.click("#erase-go")
    expect(out).to_contain_text("the head unit now holds 3 records")
    assert head_unit.live.read_bytes() == OLD


def test_the_usual_erase_panel_keeps_its_own_words(app, head_unit):
    page, panel = app, app.locator("#erase-confirm")
    add_record(page, 60_000)
    page.click("#ssh-write")
    expect(page.locator("#ssh-on-car")).to_be_visible()
    page.check("#erase")
    page.click("#write")
    page.click("#write")
    expect(panel).to_contain_text("It isn't read first")
    expect(page.locator("#erase-confirm-count")).to_have_text("1 record")
    expect(page.locator("#ssh-on-car")).to_have_count(0)
    page.click("#erase-go")
    expect(page.locator("#write-output")).to_contain_text("Write complete.", timeout=30_000)
    assert head_unit.live.read_bytes() == OLD, "that write goes over the diagnostic line"


def test_an_empty_file_waits_for_the_tick(app, head_unit):
    page = app
    head_unit.live.write_bytes(b"")
    add_record(page, 60_000)
    page.click("#ssh-write")
    expect(page.locator("#erase-confirm-title")).to_have_text("Write to an empty service history?")
    expect(page.locator("#erase-go")).to_be_disabled()
    page.check("#ssh-allow-empty")
    page.click("#erase-go")
    expect(page.locator("#ssh-write-output")).to_contain_text("the head unit now holds 1 record")
    assert head_unit.live.read_bytes()


def test_a_broken_write_names_the_backup(app, head_unit, tmp_path):
    page = app
    add_record(page, 60_000)
    page.click("#ssh-write")
    expect(page.locator("#erase-confirm")).to_be_visible()
    head_unit.cut_at = len(head_unit.calls) + 4  # the check, the read, the write's own check, then the new file
    page.click("#erase-go")
    out = page.locator("#ssh-write-output")
    expect(out).to_contain_text("was not changed")
    expect(out).to_contain_text(str(next((tmp_path / "reads").glob("*.json"))))
    assert head_unit.live.read_bytes() == OLD


def test_another_head_unit_is_accepted_on_purpose(app, head_unit, monkeypatch):
    page, trusted, real = app, [], ssh_history.read_bytes

    def read(*a, **k):
        if not trusted:
            raise ssh_history.HostKeyChanged(HOST, "SHA256:madeup")
        return real(*a, **k)

    monkeypatch.setattr(ssh_history, "read_bytes", read)
    monkeypatch.setattr(ssh_history, "trust_head_unit", lambda host, fp, known: trusted.append((host, fp)))
    panel = page.locator("#ssh-new-head-unit")
    page.click("#ssh-read")
    expect(panel).to_contain_text("A different head unit answers at 169.254.199.99")
    expect(panel).to_contain_text("SHA256:madeup")
    page.click("#ssh-new-cancel")
    expect(panel).to_be_hidden()
    assert not trusted
    page.click("#ssh-read")
    page.click("#ssh-new-accept")
    expect(page.locator("#read-output")).to_contain_text("Read 3 records")
    expect(panel).to_be_hidden()
    assert trusted == [(HOST, "SHA256:madeup")]
