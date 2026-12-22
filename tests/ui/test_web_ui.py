"""The web page driven in a real browser (Playwright + Chromium) against the simulated car.

    pip install -e '.[dev,ui]' && python -m playwright install chromium
    python -m pytest tests/ui
"""

import datetime as dt
import re
import threading

import pytest

pytest.importorskip("playwright")

from playwright.sync_api import Page, expect  # noqa: E402
from werkzeug.serving import make_server  # noqa: E402

from bmw_service_manager import simulator  # noqa: E402
from bmw_service_manager.web import create_app  # noqa: E402


@pytest.fixture
def car():
    server, hu = simulator.start()
    web = make_server("127.0.0.1", 0, create_app(*server.server_address), threaded=True)
    threading.Thread(target=web.serve_forever, daemon=True).start()
    yield f"http://127.0.0.1:{web.server_port}/", hu
    web.shutdown()
    server.shutdown()
    server.server_close()


@pytest.fixture
def app(page: Page, car):
    url, hu = car
    errors = []
    page.on("pageerror", lambda e: errors.append(str(e)))
    # a Content-Security-Policy refusal is a console error, not a page error: count it too.
    page.on("console", lambda m: errors.append(m.text) if "Content Security Policy" in m.text else None)
    page.goto(url)
    expect(page.locator("#version")).not_to_be_empty()
    yield page, hu
    assert not errors, f"JavaScript errors: {errors}"


def mileages(page: Page) -> list[int]:
    return [int(t.replace(",", "").replace(" km", "")) for t in page.locator(".record .km").all_inner_texts()]


def add_record(page: Page, km: int, remaining_km: int) -> None:
    page.click("#add-record")
    rec = page.locator(".record").last
    rec.locator('[data-act="edit"]').click()
    mileage = rec.locator('[data-f="mileage_km"]')
    expect(mileage).to_have_value("")  # empty, with a grey 0: nothing to delete first
    assert mileage.get_attribute("placeholder") == "0"
    mileage.fill(str(km))
    mileage.dispatch_event("change")
    remaining = rec.locator('[data-k="remaining_distance"]')
    expect(remaining).to_have_value("")
    remaining.fill(str(remaining_km))
    remaining.dispatch_event("change")
    rec.locator('[data-act="edit"]').click()  # Done


def test_history_with_large_mileages(app):
    page, hu = app
    page.set_viewport_size({"width": 1280, "height": 1600})  # every record on screen, to drag between
    for km in [65_536, 4_294_967_295, 12_345, 65_535]:
        add_record(page, km, 4_294_967_295)
    assert mileages(page) == [65_536, 4_294_967_295, 12_345, 65_535]

    page.click("#sort-km")
    assert mileages(page) == [4_294_967_295, 65_536, 65_535, 12_345], "highest mileage first"
    expect(page.locator("#sort-km")).to_be_disabled()

    # Drag the bottom record onto the top half of the first.
    records = page.locator(".record")
    records.nth(3).drag_to(records.nth(0), target_position={"x": 40, "y": 5})
    assert mileages(page) == [12_345, 4_294_967_295, 65_536, 65_535], "dragged to the top"
    expect(page.locator("#sort-km")).to_be_enabled()
    page.locator(".record").nth(0).locator('[data-act="down"]').click()
    assert mileages(page) == [4_294_967_295, 12_345, 65_536, 65_535], "the down button still works"

    remove = page.locator('.record [data-act="remove"]').first
    # Red text and outline (Redline, light or dark); only Write to car is filled.
    assert remove.evaluate("b => getComputedStyle(b).color") in ("rgb(200, 40, 30)", "rgb(255, 90, 79)"), "Remove is red"
    page.locator('.record [data-act="remove"]').last.click()
    page.locator('.record [data-act="remove"]').nth(1).click()
    assert mileages(page) == [4_294_967_295, 65_536]

    page.click("#preview")
    expect(page.locator("#write-output")).to_contain_text("4294967295 km")
    assert "ff ff ff ff" in page.locator("#write-output").inner_text()

    page.click("#write")
    page.click("#write")  # the second click within 5 s confirms
    expect(page.locator("#write-output")).to_contain_text("Write complete.", timeout=30_000)
    assert [r.mileage_km for r in hu.records] == [4_294_967_295, 65_536]
    assert hu.records[0].items[0].remaining_distance == 4_294_967_295


def test_tst_import_never_ticks_erase(app, tmp_path):
    """a .tst that asks for an erase leaves the box as it was, and the page says what the file asked."""
    from bmw_service_manager.records import ServiceItem, ServiceRecord, dump_tst

    page, hu = app
    tst = tmp_path / "history.tst"
    tst.write_text(dump_tst([ServiceRecord(dt.date(2026, 10, 13), 85000, True, "1234567", 1, [ServiceItem(1)])], True))
    expect(page.locator("#erase")).not_to_be_checked()
    page.set_input_files("#import-tst", str(tst))
    expect(page.locator("#log")).to_contain_text("history.tst asks for an erase")
    expect(page.locator("#erase-asked")).to_be_visible()
    expect(page.locator("#erase")).not_to_be_checked()
    tst.write_text(dump_tst([ServiceRecord(dt.date(2026, 10, 13), 85000, True, "1234567", 1, [ServiceItem(1)])], False))
    page.set_input_files("#import-tst", str(tst))
    expect(page.locator("#erase-asked")).to_be_hidden()
    assert hu.records == []


def test_erase_is_confirmed_in_the_page_and_a_stopped_write_can_be_finished(app, tmp_path, monkeypatch):
    """erase is off by default; ticked, Write asks in the page (no browser dialog) and Cancel sends
    nothing; a write that stops after the erase says what the head unit holds and writes the rest on request."""
    page, hu = app
    # with the page runs under its Content-Security-Policy (the fixture fails on any refusal).
    assert "script-src 'self'" in page.request.get(page.url).headers.get("content-security-policy", "")
    monkeypatch.setenv("BOOSTBOOK_BACKUP_DIR", str(tmp_path))
    page.on("dialog", lambda d: pytest.fail(f"a browser dialog: {d.message}"))
    add_record(page, 85_000, 15_000)
    add_record(page, 62_000, 30_000)
    expect(page.locator("#erase")).not_to_be_checked()

    page.check("#erase")
    page.click("#write")
    page.click("#write")
    confirm = page.locator("#erase-confirm")
    expect(confirm).to_be_visible()
    expect(confirm).to_contain_text("2 records")
    page.click("#erase-cancel")
    expect(confirm).to_be_hidden()
    assert hu.records == [] and list(tmp_path.iterdir()) == [], "nothing sent, nothing saved"

    hu.refuse_adds_after = 1
    page.click("#write")
    page.click("#write")
    page.click("#erase-go")
    out = page.locator("#write-output")
    expect(out).to_contain_text("1 of 2 records were written", timeout=30_000)
    expect(out).to_contain_text("A copy of the list was saved before the erase")
    assert [r.mileage_km for r in hu.records] == [85_000]
    assert len(list(tmp_path.glob("before erase *.json"))) == 1

    hu.refuse_adds_after = None
    rest = page.locator("#write-remaining")
    expect(rest).to_have_text("Write the remaining record")
    rest.click()
    expect(out).to_contain_text("Written: 1 of 1 records.", timeout=30_000)
    expect(rest).to_be_hidden()
    assert [r.mileage_km for r in hu.records] == [85_000, 62_000]


def test_cbs_placeholder_until_read(app):
    page, _ = app
    expect(page.locator("#cbs-list")).to_contain_text("Not read yet")
    page.click("#read-cbs")
    expect(page.locator(".cbs-item").first).to_be_visible()
    expect(page.locator("#cbs-list")).not_to_contain_text("Not read yet")


def test_probe_hidden_until_turned_on(app):
    page, _ = app
    expect(page.locator("#probe-card")).to_be_hidden()
    page.check("#show-probe")
    expect(page.locator("#probe-card")).to_be_visible()
    page.reload()
    expect(page.locator("#probe-card")).to_be_visible()  # remembered
    page.uncheck("#show-probe")
    expect(page.locator("#probe-card")).to_be_hidden()


def background(page: Page) -> str:
    return page.evaluate("getComputedStyle(document.body).backgroundColor")


def test_appearance_light_dark_and_system(app):
    page, _ = app
    light, dark = "rgb(245, 247, 251)", "rgb(11, 22, 48)"  # the brand book's Paper and Midnight
    page.emulate_media(color_scheme="light")
    assert background(page) == light, "System follows a light computer"
    page.emulate_media(color_scheme="dark")
    assert background(page) == dark, "System follows a dark computer"
    page.select_option("#theme", "light")
    assert background(page) == light, "Light overrides a dark computer"
    page.reload()
    assert background(page) == light and page.input_value("#theme") == "light", "remembered"
    page.emulate_media(color_scheme="light")
    page.select_option("#theme", "dark")
    assert background(page) == dark, "Dark overrides a light computer"
    page.select_option("#theme", "system")
    assert background(page) == light


def test_qr_code_for_stampbook(app):
    page, _ = app
    page.fill("#vin", "wba00000sample001")
    for km in [4_294_967_295, 65_536]:
        add_record(page, km, 0)
    page.click("#show-qr")
    expect(page.locator("#qr-code svg")).to_be_visible()
    expect(page.locator("#qr-nav")).to_be_hidden()  # a short history: one code
    box = page.locator("#qr-code svg").bounding_box()
    assert box["width"] >= 250, "big enough to scan off the screen"
    # A change to the records hides the code it no longer matches.
    page.click("#add-record")
    expect(page.locator("#qr-panel")).to_be_hidden()

    # A long history: several codes, with Previous and Next.
    page.evaluate("""records = Array.from({length: 120}, (_, i) => ({date: "2020-01-01", mileage_km: 1000 * i + 7 * i * i,
        bmw_dealer: i % 2 == 0, dealer_number: String(10000 + i * 37), status: 1 + i % 3, correction: i % 256,
        items: Array.from({length: 1 + i % 13}, (_, j) => ({code: [1,2,3,4,5,6,10,11,12,100][j % 10], status: 1 + j % 3,
        remaining_distance: (i * 7919 + j * 104729) % 4294967296, remaining_time: (i * 31 + j) % 65536}))})); render();""")
    page.click("#show-qr")
    expect(page.locator("#qr-count")).to_have_text(re.compile(r"1 of ([2-9]|\d\d+)"))  # the new codes, not the last ones
    total = int(page.inner_text("#qr-count").split(" of ")[1])
    assert total > 1
    expect(page.locator("#qr-prev")).to_be_disabled()
    for n in range(2, total + 1):
        page.click("#qr-next")
        expect(page.locator("#qr-count")).to_have_text(f"{n} of {total}")
    expect(page.locator("#qr-next")).to_be_disabled()


def test_connection_light(app):
    page, _ = app
    light = page.locator("#car-status")
    # The test app's car is the simulator, reached like a real one: no UDP identity, so by TCP.
    expect(light).to_have_attribute("data-state", "connected", timeout=10_000)
    expect(light).to_contain_text("Connected")
    page.fill("#port", "1")  # nothing listens there
    page.dispatch_event("#port", "change")
    expect(light).to_have_attribute("data-state", "no_answer", timeout=10_000)
    expect(light).to_contain_text("Not responding")
    page.fill("#host", "")
    page.dispatch_event("#host", "change")
    expect(light).to_have_attribute("data-state", "not_set", timeout=10_000)


def test_dealers_remembered(app):
    page, _ = app
    page.click("#add-record")
    rec = page.locator(".record").last
    rec.locator('[data-act="edit"]').click()
    rec.locator('[data-f="bmw_dealer"]').select_option("0")
    rec.locator('[data-f="dealer_number"]').fill("TEST1")
    rec.locator('[data-f="dealer_number"]').dispatch_event("change")
    rec.locator('[data-act="edit"]').click()
    assert page.locator("#dealers option").evaluate_all("os => os.map(o => [o.value, o.textContent])") == [["TEST1", "Independent"]]

    # A new record: picking the dealer brings its type with it.
    page.click("#add-record")
    rec = page.locator(".record").last
    rec.locator('[data-act="edit"]').click()
    expect(rec.locator('[data-f="bmw_dealer"]')).to_have_value("1")
    assert rec.locator('[data-f="dealer_number"]').get_attribute("list") == "dealers"
    rec.locator('[data-f="dealer_number"]').fill("TEST1")
    rec.locator('[data-f="dealer_number"]').dispatch_event("change")
    expect(rec.locator('[data-f="bmw_dealer"]')).to_have_value("0")

    # Remembered in this browser, even with no records left.
    page.reload()
    assert page.locator("#dealers option").evaluate_all("os => os.map(o => o.value)") == ["TEST1"]


def test_cbs_details_in_a_tooltip(app):
    page, _ = app
    tip = page.locator("#cbs-tip")
    expect(tip).to_be_hidden()  # not a block of text on the page any more
    assert tip.inner_text().startswith("Reset sets one item to 100% and adds one to its service count, in the ECU that owns it")
    assert "manipulated" in tip.inner_text() and "2E 10 01" not in tip.inner_text()
    page.hover(".info")
    expect(tip).to_be_visible()
    page.mouse.move(0, 0)
    expect(tip).to_be_hidden()
    page.focus(".info")  # keyboard, or a tap on a touch screen
    expect(tip).to_be_visible()
    expect(page.locator(".warn").first).to_have_text(
        "An erase is permanent. To keep a copy of the head unit's own history, use Read from the car first "
        "(an NBT Evo doesn't answer it), or note the records down before writing.")


def test_read_service_history_experimental(app, monkeypatch, tmp_path):
    """Read from the car, marked experimental, on the Service history card (not the write card). A
    refusal shows its NRC; a file the head unit hands over shows as records in the list's own cards, which can be copied
    to the list. Nothing is written."""
    import datetime as dt

    from bmw_service_manager.records import ServiceItem, ServiceRecord

    page, hu = app
    monkeypatch.setenv("BOOSTBOOK_READS_DIR", str(tmp_path))
    expect(page.locator(".read-box .tag")).to_have_text("Experimental: an NBT Evo doesn't answer it")
    page.click("#read-history")
    expect(page.locator("#read-output")).to_contain_text("7F 31 31 requestOutOfRange")
    expect(page.locator("#read-records .record")).to_have_count(0)
    expect(page.locator("#read-copy")).to_be_hidden()

    made_up = [ServiceRecord(dt.date(2024, 3, 5), 20000, True, "TEST001", 1, [ServiceItem(1)]),
               ServiceRecord(dt.date(2025, 6, 7), 41000, False, "", 2, [ServiceItem(3, 2, 1500, 2)])]
    hu.export_answer = b"/tmp/servicehistory.dat\x00"
    hu.history_file = b"".join(r.encode() for r in made_up)
    page.click("#read-history")
    expect(page.locator("#read-output")).to_contain_text("Read 2 records")
    expect(page.locator("#read-records .record")).to_have_count(2)
    expect(page.locator("#read-records .record").first).to_contain_text("TEST001")
    expect(page.locator("#read-records [data-act]")).to_have_count(0)  # read-only cards
    expect(page.locator("#log")).to_contain_text("31 01 f0 20 00")
    # Export the retrieved history straight to .json (the stampbook-history format the Boostbook app imports),
    # without touching the list above.
    import json

    with page.expect_download() as dl:
        page.click("#read-export-json")
    saved = tmp_path / "exported.json"
    dl.value.save_as(str(saved))
    data = json.loads(saved.read_text())
    assert data["format"] == "stampbook-history"
    assert [r["dealer_number"] for r in data["records"]] == ["TEST001", ""]
    assert "dealer_flag" not in data["records"][0]  # the head unit's flag byte isn't part of the app's format
    expect(page.locator("#records .record")).to_have_count(0)  # the list is untouched by the export
    page.click("#read-to-list")
    expect(page.locator("#records .record")).to_have_count(2)
    assert hu.records == [] and hu.resets == 0
    assert len(list(tmp_path.glob("*.bin"))) == 1 and len(list(tmp_path.glob("*.txt"))) == 2
