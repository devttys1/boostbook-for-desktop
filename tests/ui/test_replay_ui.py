"""Drive Replay in a real browser (Playwright + Chromium) with the sample drive.

Map imagery and terrain come from the internet, which the browser here doesn't reach (conftest.py; UI_INTERNET=1
lets it): the checks don't depend on them, and the one that needs terrain serves its own (hills()).
"""

import gzip
import json
import math
import os
import re
import struct
import threading
import zlib
from pathlib import Path

import pytest

pytest.importorskip("playwright")

from playwright.sync_api import Page, expect  # noqa: E402
from werkzeug.serving import make_server  # noqa: E402

from bmw_service_manager.web import create_app  # noqa: E402

# A BLE CAN Logger session, as on its USB drive (tests/fixtures/README.md).
BLR = Path(__file__).parent.parent / "fixtures/LOG_00042_20261111-0805.BLR"
# The X1's DME values through F303 in turn (tests/fixtures/README.md, to).
F303 = Path(__file__).parent.parent / "fixtures/private-b2b30447.bblog.gz"
# 2 min of an iPhone + ENET drive with hills, the one the car left the line in.
CHASE = Path(__file__).parent.parent / "fixtures/private-ad54b5e5.bblog.gz"

# A car model coming in and first drawn: drawn in software on a 2-core CI runner, beside a drive that's playing,
# that took most of 20 s (a minute under Docker on a Mac).
MODEL_LOAD = 60000


def needs(*paths):
    """tests/fixtures is private (real drives): not in the public repository, where these tests skip."""
    gone = [p.name for p in paths if not p.exists()]
    return pytest.mark.skipif(bool(gone), reason=f"needs {', '.join(gone)} (a private fixture)")


def page_error(errors: list):
    """A page error, with its stack: one from a library (MapLibre's) says where it came from.
    Not counted: WebKit's report of an internet tile server's answer without CORS headers (ArcGIS sends its 404
    for a missing tile that way), which it raises even though the page handles the failed fetch; Chromium
    doesn't. The imagery is the internet's, not under test (above)."""
    def on(e):
        text = str(e)
        if "due to access control checks" in text and "127.0.0.1" not in text.split(" due to ")[0]:
            return
        errors.append(f"{text} at {(e.stack or '')[:1500]}")
    return on


def drawn(page: Page, frames: int = 2):
    """After `frames` of the page's frames: what a resize, a drag or a click changes is on the screen. A fixed
    wait was too short where a frame takes seconds (a runner without a GPU draws WebGL in software)."""
    page.evaluate("async (n) => { for (let k = 0; k < n; k++) await new Promise((r) => requestAnimationFrame(r)); }", frames)


def seek(page: Page, t: float):
    """To `t` s in the drive, once the frame that shows it is drawn (the HUD, the values and the map with it)."""
    page.evaluate("""async (t) => {
        window.replay.seek(t);
        for (let k = 0; k < 600 && window.replay.state.dirty; k++) await new Promise((r) => requestAnimationFrame(r));
    }""", t)
    drawn(page, 1)


def map_idle(page: Page, timeout: float = 5000):
    """Until the map has stopped moving and every tile it needs is in (or has failed), or `timeout` ms: drawn in
    software, terrain can keep it loading for longer than a test should wait."""
    page.evaluate("""(ms) => new Promise((r) => {
        const m = window.replay.state.map.map;
        m.once("idle", r);
        setTimeout(r, ms);
        m.triggerRepaint();
    })""", timeout)


def terrarium_png(z: int, x: int, y: int) -> bytes:
    """A 256-pixel Terrarium elevation tile of made-up hills: 400 m, give or take 160, a hill every 1 to 1.5 km."""
    world = 40075016.686
    size = 256 * 2 ** z

    def metres(i):  # the middle of pixel i across the world, in Web Mercator metres
        return (i + 0.5) / size * world

    across = [80 * math.sin(2 * math.pi * metres(x * 256 + i) / 1500) for i in range(256)]
    down = [80 * math.sin(2 * math.pi * metres(y * 256 + j) / 1100) for j in range(256)]
    rows = bytearray()
    for dy in down:
        rows.append(0)  # PNG filter: none
        for dx in across:
            v = 400 + dx + dy + 32768  # Terrarium: (R * 256 + G + B / 256) - 32768 m
            whole = int(v)
            rows += bytes((whole >> 8, whole & 0xFF, int((v - whole) * 256)))

    def chunk(kind, data):
        return struct.pack(">I", len(data)) + kind + data + struct.pack(">I", zlib.crc32(kind + data))

    return (b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", 256, 256, 8, 2, 0, 0, 0))
            + chunk(b"IDAT", zlib.compress(bytes(rows), 1)) + chunk(b"IEND", b""))


def hills(page: Page):
    """The map's elevation tiles from here, not the internet (the tests run off it, conftest.py): the same hills
    on every run, in at once."""
    made = {}

    def tile(route):
        z, x, y = map(int, re.search(r"/(\d+)/(\d+)/(\d+)\.png$", route.request.url).groups())
        if (z, x, y) not in made:
            made[z, x, y] = terrarium_png(z, x, y)
        route.fulfill(status=200, content_type="image/png", body=made[z, x, y], headers={"Access-Control-Allow-Origin": "*"})

    page.route(re.compile(r"/terrarium/\d+/\d+/\d+\.png$"), tile)


@pytest.fixture
def replay(page: Page):
    web = make_server("127.0.0.1", 0, create_app(), threaded=True)
    threading.Thread(target=web.serve_forever, daemon=True).start()
    errors = []
    page.on("pageerror", page_error(errors))
    # a Content-Security-Policy refusal is a console error, not a page error: count it too.
    page.on("console", lambda m: errors.append(m.text) if "Content Security Policy" in m.text else None)
    page.set_viewport_size({"width": 1400, "height": 900})
    # Drawn in software (no GPU on the CI runner, 2 cores), a frame of the map and the close-up can take seconds,
    # and a click waits for the page to take it: a minute, not Playwright's 30 s.
    page.set_default_timeout(60000)
    res = page.goto(f"http://127.0.0.1:{web.server_port}/replay")
    # the page really runs under the viewer policy, so a refusal above would show.
    assert "'wasm-unsafe-eval'" in res.headers.get("content-security-policy", "")
    yield page
    web.shutdown()
    assert not errors, f"JavaScript errors: {errors}"


def test_sample_drive_plays(replay: Page):
    page = replay
    expect(page.locator("#empty")).to_be_visible()
    page.click("#sample2")
    page.wait_for_function("window.replay?.state.drive", timeout=20000)
    expect(page.locator("#player")).to_be_visible()
    expect(page.locator("#drive-name")).to_contain_text("Mount Panorama")
    # The simulator's X1 (F48, Alpine White) is drawn as the X1 model, credited.
    expect(page.locator("#car-credit")).to_contain_text("2020 BMW X1 xDrive 18d by Ddiaz Design, CC BY-NC-SA 4.0", timeout=MODEL_LOAD)
    # It plays: the clock moves.
    page.wait_for_function("window.replay.state.t > 1", timeout=10000)
    page.click("#play")  # pause
    # Two laps of Mount Panorama, the flying one the best, a little over three minutes.
    page.click('.tabs button[data-tab="laps"]')
    rows = page.locator("#laps tr[data-lap]")
    expect(rows).to_have_count(2)
    expect(page.locator("#laps tr.best")).to_contain_text("3:0")
    # Seek: down the hill on Conrod Straight, the HUD and values follow.
    seek(page, 152)
    assert int(page.locator("#hud-speed").inner_text()) > 180
    expect(page.locator("#hud-lap-n")).to_contain_text("Lap 1/2")
    # Pulling away from the line, xDrive sends hundreds of Nm to the rear axle.
    seek(page, 5.5)
    assert int(page.locator('#hud-grid [data-value="xDrive (est.)"]').inner_text().split()[0]) > 400
    # Lap 2 from the table.
    rows.nth(1).click()
    expect(page.locator("#hud-lap-n")).to_contain_text("Lap 2/2")
    # Exports.
    with page.expect_download() as kml:
        page.click("#export-kml")
    assert kml.value.suggested_filename.endswith(".kml")
    text = open(kml.value.path(), encoding="utf-8").read()
    assert "<gx:Track>" in text and "<gx:angles>" in text and "Lap 2" in text
    with page.expect_download() as csv:
        page.click("#export-csv")
    header = open(csv.value.path(), encoding="utf-8").readline()
    assert header.startswith("time_s,lat,lon") and "Rear axle (Nm)" in header


def test_not_a_drive_log(replay: Page, tmp_path):
    bad = tmp_path / "notes.bblog"
    bad.write_text('{"format": "stampbook-history"}\n')
    replay.set_input_files("#open2", str(bad))
    expect(replay.locator("#load-error")).to_contain_text("isn't a Boostbook drive log")


@needs(BLR)
def test_opens_a_logger_session(replay: Page, tmp_path):
    """A .BLR straight from the logger plays as the iOS app imports it."""
    replay.set_input_files("#open2", str(BLR))
    replay.wait_for_function("window.replay?.state.drive", timeout=20000)
    expect(replay.locator("#player")).to_be_visible()
    expect(replay.locator("#drive-name")).to_contain_text("(logger)")
    drive = replay.evaluate("""() => { const d = window.replay.state.drive;
        return { fixes: d.raw.gps.length, duration: d.duration, started: d.started.toISOString(), source: d.header.source,
                 channels: d.raw.channels.map((c) => c.name), readings: d.raw.car.length, notes: d.raw.notes.map((n) => n.text) }; }""")
    assert drive["fixes"] == 20 and abs(drive["duration"] - 21) < 0.1
    assert drive["started"] == "2026-11-11T08:05:00.000Z", "the GPS's time"
    assert drive["source"] == {"device": "ble-can-logger", "file": BLR.name, "session": 42, "firmware": "0.1.0"}
    assert set(drive["channels"]) == {"RPM", "Speed", "Coolant", "Throttle valve", "Battery"} and 100 <= drive["readings"] <= 120
    assert "Part of the log was lost (a bad storage block)" in drive["notes"]
    assert "3 of the logger's records are missing" in drive["notes"] and "6 damaged bytes in the logger's file were skipped" in drive["notes"]
    # Saved as a drive log: gzipped, and it opens again as the same drive.
    with replay.expect_download() as saved:
        replay.click("#export-bblog")
    assert saved.value.suggested_filename.endswith("(logger).bblog.gz")
    lines = gzip.decompress(Path(saved.value.path()).read_bytes()).decode().splitlines()
    assert json.loads(lines[0])["source"]["device"] == "ble-can-logger" and sum('"gps"' in line for line in lines[1:]) == 20
    assert "SAMPLE001" not in "".join(lines), "no VIN"
    copy = tmp_path / saved.value.suggested_filename
    copy.write_bytes(Path(saved.value.path()).read_bytes())
    replay.set_input_files("#open", str(copy))
    replay.wait_for_function("window.replay.state.drive.raw.gps.length === 20 && window.replay.state.drive.raw.car.length > 99")
    # Without the session header (its first page lost), by its name: the same drive.
    cut = tmp_path / BLR.name.lower()
    cut.write_bytes(BLR.read_bytes()[64:])
    replay.set_input_files("#open", str(cut))
    replay.wait_for_function("window.replay.state.drive.header.source.file !== " + repr(BLR.name), timeout=20000)
    assert replay.evaluate("window.replay.state.drive.raw.gps.length") == 20
    # A session with no fix says so.
    nofix = tmp_path / "LOG_00043_NOTIME.BLR"
    nofix.write_bytes(BLR.read_bytes()[:64])
    replay.set_input_files("#open", str(nofix))
    # 20 s, as the opens above: on a busy runner the page was still working after the default 5 s (main, 20 Dec).
    expect(replay.locator("#load-error")).to_contain_text("logger session has no GPS fixes", timeout=20000)


@needs(F303)
def test_map_follows_a_drag(replay: Page):
    """Dragging the timeline, the map lands where the drive is; our scale bar, not MapLibre's,
    which read the GPU back on every move; a drive without a pedal shows the throttle valve."""
    page = replay
    page.set_input_files("#open2", str(F303))
    page.wait_for_function("window.replay?.state.mapReady", timeout=30000)
    page.evaluate("window.replay.pause()")
    assert not page.evaluate("window.replay.state.map.map._controls.some((c) => c instanceof maplibregl.ScaleControl)")
    expect(page.locator(".maplibregl-ctrl-scale")).to_have_text(re.compile(r"^\d+ (m|km)$"))
    expect(page.locator('#hud-grid [data-label="Throttle valve"]')).to_have_text("Throttle valve")
    expect(page.locator('#hud-grid [data-label="Pedal"]')).to_have_count(0)
    off = """() => { const s = window.replay.state, d = s.drive, c = s.map.map.getCenter();
        const i = Math.min(d.n - 1, Math.round(s.t * d.rate));
        return Math.hypot((c.lng - d.lon[i]) * 111320 * Math.cos(d.lat[i] * Math.PI / 180), (c.lat - d.lat[i]) * 110540); }"""
    box = page.locator("#timeline").bounding_box()
    y = box["y"] + box["height"] / 2
    page.mouse.move(box["x"] + 0.05 * box["width"], y)
    page.mouse.down()
    for k in range(1, 21):
        page.mouse.move(box["x"] + (0.05 + 0.04 * k) * box["width"], y)
    assert page.evaluate("window.replay.state.scrubbing")
    page.mouse.up()
    assert not page.evaluate("window.replay.state.scrubbing")
    assert page.evaluate("window.replay.state.t") > 0.8 * page.evaluate("window.replay.state.drive.duration")
    page.wait_for_function(f"({off})() < 5", timeout=2000)
    expect(page.locator('#hud-grid [data-value="Throttle valve"]')).to_have_text(re.compile(r"^\d+ %$"))


@needs(CHASE)
def test_car_stays_on_the_line_after_zooming(replay: Page):
    """after the map's − (an animated zoom), MapLibre kept the middle of the map at the height
    it had then, so up and down hills the imagery and the line were drawn tens of metres from the
    car. Through the whole drive, following the car: the middle's height is the ground's where the
    car is, and the car is in the middle of the map, where the line is."""
    page = replay
    hills(page)
    page.set_input_files("#open2", str(CHASE))
    page.wait_for_function("window.replay?.state.mapReady", timeout=30000)
    page.evaluate("window.replay.pause()")
    page.click('.seg button[data-mode="chase"]')
    seek(page, 30)
    map_idle(page)  # the terrain where the car is
    page.click(".maplibregl-ctrl-zoom-out")
    page.wait_for_function("!window.replay.state.map.map.isMoving()")
    check = """async (t) => {
        const s = window.replay.state, m = s.map.map;
        window.replay.seek(t);
        for (let k = 0; k < 2; k++) await new Promise((r) => requestAnimationFrame(r));
        // A moment for the terrain there to come in: drawn in software, a tile can take seconds.
        await new Promise((r) => { m.once("idle", r); setTimeout(r, 3000); m.triggerRepaint(); });
        // Measured as a frame is drawn, against the terrain that frame used: a tile that comes in between a frame
        // and the measurement moves the ground, not the middle, which isn't.
        return await new Promise((r) => {
            m.once("render", () => {
                const p = s.map.carLayer.pose, c = m.getCanvas();
                const ground = m.terrain ? m.terrain.getElevationForLngLatZoom(m.getCenter(), m.transform.tileZoom) : null;
                const at = m.project([p.lon, p.lat]);
                r({ t, ground, middle: m.transform.elevation, px: Math.hypot(at.x - c.clientWidth / 2, at.y - c.clientHeight / 2) });
            });
            m.triggerRepaint();
        });
    }"""
    duration = page.evaluate("window.replay.state.drive.duration")
    seen = [page.evaluate(check, t) for t in range(0, int(duration), 6)]
    assert len(seen) >= 20
    for s in seen:
        assert s["ground"] is not None, f"no terrain at {s['t']} s"
        assert abs(s["middle"] - s["ground"]) < 1, f"the map's middle {s['middle']:.1f} m, the ground {s['ground']:.1f} m at {s['t']} s"
        assert s["px"] < 3, f"the car {s['px']:.0f} px from the middle of the map at {s['t']} s"
    grounds = [s["ground"] for s in seen]
    assert max(grounds) - min(grounds) > 30, f"up and down hills: {min(grounds):.0f} to {max(grounds):.0f} m"
    assert not page.evaluate("window.replay.state.map.map._elevationFreeze")


def test_cars_get_their_own_model(replay: Page):
    """A log's chassis picks the model: its own, else the nearest, else its series."""
    picks = replay.evaluate("""async () => {
        const m = await import("/static/replay/car3d.js");
        const cars = [{ model: "X5 xDrive30d (G05)" }, { model: "X3", chassis: "G045" }, { model: "3 Series 320d (F30 LCI)" },
                      { model: "X1 sDrive18i (U11)" }, { model: "5 Series" }, { model: "i3 (I01)" }, {}];
        return Promise.all(cars.map(async (c) => { const e = await m.modelFor(c); return e && [e.file, e.exact]; }));
    }""")
    assert picks == [["x5-g05.glb", True], ["x3-g01.glb", False], ["m3-f80.glb", False], ["x1-f48.glb", False],
                     ["m5-f90.glb", False], None, None]


def test_pick_another_car(replay: Page):
    """The log's car by default; any model from the list, with its picture; the log's again."""
    page = replay
    page.click("#sample2")
    expect(page.locator("#car-pick-btn")).to_contain_text("X1 F48", timeout=MODEL_LOAD)
    page.click("#play")  # pause
    page.click("#car-pick-btn")
    options = page.locator("#car-list li")
    expect(options).to_have_count(34)  # the log's car, 32 models, the generic car
    expect(options.first).to_contain_text("X1 xDrive18d (F48): X1 F48")
    expect(options.first).to_have_attribute("aria-selected", "true")
    page.wait_for_function("[...document.querySelectorAll('#car-list img')].slice(0, 8).every((i) => i.complete && i.naturalWidth > 0)")
    page.locator("#car-list li", has_text="2023 BMW M2 G87").click()
    expect(page.locator("#car-list")).to_be_hidden()
    expect(page.locator("#car-pick-btn")).to_contain_text("M2 G87")
    expect(page.locator("#car-credit")).to_contain_text("2023 BMW M2 G87 Coupé by Ddiaz Design", timeout=MODEL_LOAD)
    page.wait_for_function("window.replay.state.view.car.model?.chassis === 'G87'")
    # The dials show its outline: a coupé is long and low from the side.
    side = page.evaluate("(({ width, height }) => [width, height])(window.replay.state.view.shapes.side)")
    assert 4.3 < side[0] < 4.8 and 1.2 < side[1] < 1.6, side
    # By keyboard, back to the log's car.
    page.focus("#car-pick-btn")
    page.keyboard.press("ArrowDown")
    page.keyboard.press("Home")
    page.keyboard.press("Enter")
    expect(page.locator("#car-pick-btn")).to_contain_text("X1 F48")
    page.wait_for_function("window.replay.state.view.car.model?.chassis === 'F48'")


def test_generic_car(replay: Page):
    """the generic sports car, our own model, is in the list (last) and drawn like the 32:
    a model with its wheels and paint, no credit to give; its outline is a long, low car."""
    page = replay
    page.click("#sample2")
    expect(page.locator("#car-pick-btn")).to_contain_text("X1 F48", timeout=MODEL_LOAD)
    page.click("#play")  # pause
    page.click("#car-pick-btn")
    last = page.locator("#car-list li").last
    expect(last).to_contain_text("Generic sports car")
    page.wait_for_function("(() => { const i = [...document.querySelectorAll('#car-list img')].at(-1); return i.complete && i.naturalWidth > 0; })()")
    last.click()
    expect(page.locator("#car-pick-btn")).to_contain_text("Sports car")
    page.wait_for_function("window.replay.state.view.car.model?.generic === true", timeout=MODEL_LOAD)
    expect(page.locator("#car-credit")).to_be_hidden()
    assert page.evaluate("window.replay.state.map.carLayer.options.model?.info.generic") is True
    assert page.evaluate("window.replay.state.wheelbase") == 2.75
    side = page.evaluate("(({ width, height }) => [width, height])(window.replay.state.view.shapes.side)")
    assert 4.5 < side[0] < 4.8 and 1.1 < side[1] < 1.45, side
    # Painted by the log's paint code (the sample's Alpine White), like the real models.
    paint = page.evaluate("""(() => { let c = null; window.replay.state.view.car.body.traverse((o) => {
        if (o.material?.userData.role === "paint") c = o.material.color.getHexString(); }); return c; })()""")
    assert paint == "f2f3f0", paint


def test_panes_resize(replay: Page):
    """Drag the side panel, the chart and the car view; the sizes are kept; double-click resets."""
    page = replay
    page.click("#sample2")
    page.wait_for_function("window.replay?.state.drive", timeout=20000)
    page.click("#play")  # pause

    def drag(handle, dx, dy):
        box = page.locator(handle).bounding_box()
        x, y = box["x"] + box["width"] / 2, box["y"] + box["height"] / 2
        page.mouse.move(x, y)
        page.mouse.down()
        page.mouse.move(x + dx / 2, y + dy / 2)
        page.mouse.move(x + dx, y + dy)
        page.mouse.up()

    width = lambda s: page.locator(s).bounding_box()["width"]  # noqa: E731
    height = lambda s: page.locator(s).bounding_box()["height"]  # noqa: E731
    side, chart, car, stage = width(".side"), height("#chart"), height(".car-panel"), height(".stage")
    drag("#split-side", -100, 0)
    drag("#split-chart", 0, -80)
    drag("#split-car", 0, 60)
    assert abs(width(".side") - (side + 100)) < 3
    assert abs(height("#chart") - (chart + 80)) < 3 and height(".stage") < stage - 70
    assert abs(height(".car-panel") - (car + 60)) < 3
    page.reload()
    page.click("#sample2")
    page.wait_for_function("window.replay?.state.drive", timeout=20000)
    assert abs(width(".side") - (side + 100)) < 3, "kept"
    page.dblclick("#split-side")
    assert abs(width(".side") - side) < 3


def test_turning_the_close_up_while_paused(replay: Page):
    """Dragging the close-up turns its camera and draws it again, paused or not."""
    page = replay
    page.click("#sample2")
    page.wait_for_function("window.replay?.state.drive", timeout=20000)
    page.click("#play")  # pause
    page.wait_for_function("window.replay.state.view.car.model && window.replay.state.mapReady", timeout=MODEL_LOAD)
    # The pause and the model's load each ask for a frame; in software one takes seconds, so let them be drawn
    # before counting (the runner counted one of them as an idle draw).
    page.evaluate("""async () => {
        for (let k = 0; k < 600 && window.replay.state.dirty; k++) await new Promise((r) => requestAnimationFrame(r));
    }""")
    drawn(page)
    page.evaluate("""() => {
        const v = window.replay.state.view;
        window.renders = 0;
        const render = v.render.bind(v);
        v.render = (...a) => { window.renders++; return render(...a); };
    }""")
    # Idle while paused: nothing draws it until something changes.
    page.wait_for_timeout(500)
    assert page.evaluate("window.renders") == 0
    before = page.evaluate("window.replay.state.view.camera.position.toArray()")
    box = page.locator("#car-view canvas").bounding_box()
    x, y = box["x"] + box["width"] / 2, box["y"] + box["height"] / 2
    page.mouse.move(x, y)
    page.mouse.down()
    page.mouse.move(x + 40, y + 10)
    page.mouse.move(x + 80, y + 20)
    page.mouse.up()
    drawn(page)
    assert page.evaluate("window.replay.state.view.camera.position.toArray()") != before
    assert page.evaluate("window.renders") > 0, "drawn again while paused"


def test_gps_lag_is_taken_off(replay: Page):
    """An iPhone's GPS gives each fix out late: found against the gyro and the car's speed."""
    lags = replay.evaluate("""async () => {
        const m = await import("/static/replay/drivelog.js");
        const text = await m.readLog(await fetch("/static/sample-drive.bblog.gz"));
        const late = (s, drop) => {
            const raw = m.parseLog(text);
            raw.gps.forEach((g) => { g[0] += s; });
            if (drop === "car") raw.car = [];
            if (drop === "motion") raw.motion = [];
            return m.processLog(raw).gpsLag;
        };
        return [late(0), late(1.9), late(1.9, "car"), late(1.2, "motion"), late(0, "motion")];
    }""")
    assert lags == [0, 1.9, 1.9, 1.2, 0], lags


def test_old_iphone_logs_turn_the_acceleration_round(replay: Page):
    """A real iPhone's log from before "accel": "car" has Core Motion's acceleration, the other way round."""
    signs = replay.evaluate("""async () => {
        const m = await import("/static/replay/drivelog.js");
        const text = await m.readLog(await fetch("/static/sample-drive.bblog.gz"));
        const lines = text.split("\\n"), header = JSON.parse(lines[0]);
        const as = (h) => m.parseLog([JSON.stringify({ ...header, ...h }), ...lines.slice(1)].join("\\n"));
        const sample = m.parseLog(text), old = as({ simulated: false }), fixed = as({ simulated: false, accel: "car" });
        const k = sample.motion.findIndex((r) => Math.abs(r[4]) > 0.01);
        return [old.motion[k][4] / sample.motion[k][4], fixed.motion[k][4] / sample.motion[k][4],
                old.end.forward[0] / sample.end.forward[0], old.motion[k][1] / sample.motion[k][1]];
    }""")
    assert signs == [-1, 1, -1, 1]


def test_xdrive_torque_is_worked_out(replay: Page):
    """xDrive passes the smaller of what its clutch is set to carry and its axle's share of the road's torque."""
    result = replay.evaluate("""async () => {
        const m = await import("/static/replay/drivelog.js");
        const text = await m.readLog(await fetch("/static/sample-drive.bblog.gz"));
        const run = (fixed) => {
            const raw = m.parseLog(text);
            if (fixed) raw.car.forEach(([, v]) => { if (v["Rear axle"] !== undefined) v["Rear axle"] = fixed; });
            const d = m.processLog(raw);
            const set = d.byName["Rear axle"].values, est = d.byName["xDrive (est.)"].values, all = d.byName["All wheels (est.)"].values;
            let kept = 0, n = 0, over = 0;
            for (let i = 0; i < d.n; i++) {
                if (!(set[i] > 50) || !Number.isFinite(est[i])) continue;
                n++; kept += est[i] / set[i];
                if (est[i] > set[i] + 0.5 || est[i] > Math.max(0, all[i]) * 0.8 + 0.5) over++;
            }
            return { kept: kept / n, over, chassis: d.figures.chassis };
        };
        return [run(), run(3000)];
    }""")
    real, high = result
    assert real["chassis"] == "F48"
    # The simulator's figure is what its clutch passes: the estimate keeps it.
    assert real["kept"] > 0.95 and real["over"] == 0, real
    # Set to 3,000 Nm, far more than the road could take: the axle's share of it is what passes.
    assert high["kept"] < 0.2 and high["over"] == 0, high


def test_phone_layout(replay: Page):
    """on a phone either way up, one screen that doesn't scroll: the map, play and the
    timeline, and a panel of tabs; the chart moves into its tab and back on a wide window."""
    page = replay
    page.set_viewport_size({"width": 390, "height": 760})
    page.click("#sample2")
    page.wait_for_function("window.replay?.state.drive", timeout=20000)
    page.click("#play")  # pause
    no_scroll = "document.scrollingElement.scrollHeight <= innerHeight + 1 && document.scrollingElement.scrollWidth <= innerWidth + 1"
    assert page.evaluate("document.body.classList.contains('compact')")
    assert page.evaluate(no_scroll), "nothing to scroll"
    # The chart's tab first, with the chart and its values to pick in it.
    expect(page.locator('.tabs button[data-tab="chart"]')).to_have_attribute("aria-selected", "true")
    expect(page.locator("#tab-chart #chart")).to_be_visible()
    expect(page.locator("#tab-chart #chips .chip.on").first).to_be_visible()
    expect(page.locator(".car-panel")).to_be_hidden()
    # The map's settings fold away.
    expect(page.locator("#basemap")).to_be_hidden()
    page.click("#map-more")
    expect(page.locator("#basemap")).to_be_visible()
    # The car's tab: the close-up and its dials, and the chart hidden.
    page.click('.tabs button[data-tab="car"]')
    expect(page.locator(".car-panel")).to_be_visible()
    expect(page.locator("#incline")).to_be_visible()
    expect(page.locator("#chart")).to_be_hidden()
    # The close-up sizes itself to its panel on a later frame: wait for it rather than read it at once. (It was
    # "taller than 100 px", which only the canvas's default 300 x 150 before that frame passed: the panel is what the
    # tab has left under the map, 100 px on this phone, and CI's runner, a frame further on, failed it.)
    page.wait_for_function("""() => {
        const panel = document.querySelector('.car-view').getBoundingClientRect();
        const canvas = document.querySelector('.car-view canvas').getBoundingClientRect();
        return panel.height >= 80 && Math.abs(canvas.height - panel.height) < 1 && Math.abs(canvas.width - panel.width) < 1;
    }""", timeout=10000)
    # Laps play from their row, as on a computer.
    page.click('.tabs button[data-tab="laps"]')
    page.locator("#laps tr[data-lap]").nth(1).click()
    expect(page.locator("#hud-lap-n")).to_contain_text("Lap 2/2")
    page.click("#play")
    # On its side: the panel beside the map, still one screen; the tab kept.
    page.set_viewport_size({"width": 844, "height": 390})
    drawn(page)
    assert page.evaluate("document.body.classList.contains('landscape')")
    assert page.evaluate(no_scroll)
    side, stage = page.locator(".side").bounding_box(), page.locator(".stage").bounding_box()
    assert side["x"] >= stage["x"] + stage["width"] - 1, "the panel is to the right of the map"
    expect(page.locator('.tabs button[data-tab="laps"]')).to_have_attribute("aria-selected", "true")
    # A wide window again: the desktop's layout, the chart back under the timeline.
    page.set_viewport_size({"width": 1400, "height": 900})
    drawn(page)
    assert not page.evaluate("document.body.classList.contains('compact')")
    expect(page.locator(".transport #chart")).to_be_visible()
    expect(page.locator(".car-panel")).to_be_visible()
    expect(page.locator('.tabs button[data-tab="chart"]')).to_be_hidden()
    expect(page.locator('.tabs button[data-tab="laps"]')).to_have_attribute("aria-selected", "true")


def test_app_copy_shows_only_the_player(page: Page, tmp_path):
    """the iOS app's copy (build_replay_site.py --app): no header or drop page, no car models
    to pick, no sample until the app asks; the app reads exports as text."""
    import functools
    import http.server
    import sys

    sys.path.insert(0, str(Path(__file__).parent.parent.parent / "tools"))
    import build_replay_site

    build_replay_site.build(tmp_path / "app", car_models="none", aerial=["NSW", "Queensland"], layout="folder",
                            hosted=True, embedded=True)
    handler = functools.partial(http.server.SimpleHTTPRequestHandler, directory=str(tmp_path / "app"))
    handler.func.log_message = lambda *a: None
    server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    errors = []
    page.on("pageerror", page_error(errors))
    # a Content-Security-Policy refusal is a console error, not a page error: count it too.
    page.on("console", lambda m: errors.append(m.text) if "Content Security Policy" in m.text else None)
    page.set_viewport_size({"width": 402, "height": 760})
    page.goto(f"http://127.0.0.1:{server.server_port}/index.html?demo=none")
    page.wait_for_function("window.replay")
    expect(page.locator(".replay-bar")).to_be_hidden()
    expect(page.locator("#sample2")).to_be_hidden()
    assert not page.evaluate("window.replay.state.drive"), "nothing opened by itself"
    page.evaluate("window.replay.sample()")
    page.wait_for_function("window.replay.state.drive && window.replay.state.playing", timeout=20000)
    expect(page.locator("#car-pick")).to_be_hidden()
    assert page.evaluate("window.replay.exportText('csv')").startswith("time_s,lat,lon")
    assert "<gx:Track>" in page.evaluate("window.replay.exportText('kml')")
    server.shutdown()
    assert not errors, f"JavaScript errors: {errors}"


# An F20 logger drive (a private fixture): RPM, Speed, Throttle and Boost only.
TESTER = Path(__file__).parent.parent / "fixtures/private-80d2bd26.bblog.gz"


@needs(TESTER)
def test_readout_shows_the_values_the_drive_has(replay: Page):
    """no Torque or xDrive rows on a rear-drive car's drive; its values where read; the GPS's speed marked."""
    page = replay
    page.set_input_files("#open2", str(TESTER))
    page.wait_for_function("window.replay?.state.mapReady", timeout=30000)
    page.evaluate("window.replay.pause()")
    labels = page.locator("#hud-grid span").all_inner_texts()
    assert [x.upper() for x in labels] == ["RPM", "THROTTLE VALVE", "BOOST", "HEIGHT"], labels
    # Moving, every value read: none blank, the car's own speed.
    seek(page, 1462.7)
    assert page.locator("#hud-speed").inner_text() == "23"
    # and says so.
    expect(page.locator("#hud-speed-from")).to_have_text("CAR")
    for name in ("RPM", "Throttle valve", "Boost"):
        assert page.locator(f'#hud-grid [data-value="{name}"]').inner_text() != "—", name
    # Where the logger read nothing for 9 s: the GPS's speed, marked, and — for RPM.
    seek(page, 585)
    expect(page.locator("#hud-speed-from")).to_have_text("GPS")
    expect(page.locator('#hud-grid [data-value="RPM"]')).to_have_text("—")
    shots = os.environ.get("REPLAY_SHOTS")  # a folder for the ticket's screenshots
    if shots:
        page.locator("#hud").screenshot(path=f"{shots}/hud-166-gap.png")
    if shots:
        seek(page, 1462.7)
        page.locator("#hud").screenshot(path=f"{shots}/hud-166-read.png")
    # Parked with the engine off, Speed 255 ('not available') isn't 255 km/h.
    seek(page, 1000)
    assert int(page.locator("#hud-speed").inner_text()) < 10


@needs(TESTER)
def test_readout_folds_and_says_whose_speed(replay: Page):
    """the readout's speed says CAR or GPS; a tap shows the speed only, the next hides it behind a small
    button, the next brings it all back; the choice kept."""
    page = replay
    page.set_viewport_size({"width": 402, "height": 874})  # an iPhone 17, as the app shows it
    page.set_input_files("#open2", str(TESTER))
    page.wait_for_function("window.replay?.state.mapReady", timeout=30000)
    page.evaluate("window.replay.pause()")
    hud, speed, grid, tag = page.locator("#hud"), page.locator("#hud-speed"), page.locator("#hud-grid"), page.locator("#hud-speed-from")
    seek(page, 585)
    expect(tag).to_have_text("GPS")
    expect(tag).to_be_visible()
    seek(page, 1462.7)
    expect(tag).to_have_text("CAR")
    expect(hud).to_have_attribute("data-size", "full")
    expect(page.locator("#hud-size")).to_have_attribute("aria-label", "Show the speed only")
    full = hud.bounding_box()
    shots = os.environ.get("REPLAY_SHOTS")
    if shots:
        page.screenshot(path=f"{shots}/237-readout-full.png")
    # Speed only: the number and its mark, no rows; a smaller box.
    hud.click()
    expect(hud).to_have_attribute("data-size", "speed")
    expect(speed).to_be_visible()
    expect(tag).to_be_visible()
    expect(grid).to_be_hidden()
    small = hud.bounding_box()
    assert small["height"] < full["height"] * 0.6 and small["width"] <= full["width"], (small, full)
    if shots:
        page.screenshot(path=f"{shots}/237-readout-speed.png")
    # Hidden: a button the size of a fingertip, to bring it back.
    hud.click()
    expect(hud).to_have_attribute("data-size", "none")
    expect(speed).to_be_hidden()
    expect(page.locator("#hud-size .show")).to_be_visible()
    box = hud.bounding_box()
    assert 30 <= box["width"] <= 44 and 30 <= box["height"] <= 44, box
    expect(page.locator("#hud-size")).to_have_attribute("aria-label", "Show the readout")
    if shots:
        page.screenshot(path=f"{shots}/237-readout-hidden.png")
    # Kept: open again, still hidden.
    page.reload()
    page.set_input_files("#open2", str(TESTER))
    page.wait_for_function("window.replay?.state.drive", timeout=30000)
    expect(hud).to_have_attribute("data-size", "none")
    # And back: by the keyboard too (its button), where the space bar is the readout's, not play and pause.
    assert not page.evaluate("window.replay.state.playing")
    page.locator("#hud-size").focus()
    page.keyboard.press(" ")
    expect(hud).to_have_attribute("data-size", "full")
    expect(grid).to_be_visible()
    assert not page.evaluate("window.replay.state.playing"), "the space bar on the readout doesn't play"


@needs(TESTER)
def test_readout_shows_the_more_accurate_speed(replay: Page):
    """where the car's speed and the GPS's were both read, the readout shows the more accurate and says whose:
    the sample drive's GPS (±1.1 km/h) when moving fast, the car's standing; the F20's iPhone, seconds late, never."""
    page = replay
    page.click("#sample2")
    page.wait_for_function("window.replay?.state.mapReady", timeout=30000)
    page.evaluate("window.replay.pause()")
    tag, speed = page.locator("#hud-speed-from"), page.locator("#hud-speed")
    seek(page, 0)
    expect(tag).to_have_text("CAR")
    expect(tag).to_have_attribute("title", "The car's own speed: more accurate here than the GPS's")
    seek(page, 200)
    expect(tag).to_have_text("GPS")
    expect(tag).to_have_attribute("title", "The GPS's speed: more accurate here than the car's own")
    gps = page.evaluate("Math.round(window.replay.state.drive.speed[200 * window.replay.state.drive.rate] * 3.6)")
    assert abs(int(speed.inner_text()) - gps) <= 1, (speed.inner_text(), gps)
    shots = os.environ.get("REPLAY_SHOTS")
    if shots:
        page.locator("#hud").screenshot(path=f"{shots}/237-readout-gps.png")
    # The F20's iPhone fixes run seconds behind its car's readings: the car's, wherever read.
    page.set_input_files("#open2", str(TESTER))
    page.wait_for_function("window.replay?.state.drive?.duration > 1000", timeout=30000)
    page.evaluate("window.replay.pause()")
    seek(page, 480.2)
    expect(tag).to_have_text("CAR")
    expect(tag).to_have_attribute("title", "The car's own speed: more accurate here than the GPS's")
    assert int(speed.inner_text()) <= 6


@needs(F303, TESTER)
def test_chart_picker(replay: Page):
    """the chart's chips are its values, after a Values button; the picker has every value in its groups,
    All and None for each, a search box for a long list, and charts twelve at most, saying so. Kept per car."""
    page = replay
    page.set_viewport_size({"width": 402, "height": 874})
    page.set_input_files("#open2", str(F303))
    page.wait_for_function("window.replay?.state.mapReady", timeout=30000)
    page.evaluate("window.replay.pause()")
    names = lambda: page.evaluate("window.replay.chart.names")  # noqa: E731
    usual = names()
    assert usual == ["Speed", "RPM", "Rear axle", "xDrive (est.)", "Height"], usual
    chips = page.locator("#chips")
    expect(chips.locator(".chip").first).to_have_id("chart-pick")
    expect(chips.locator(".chip[data-name]")).to_have_count(len(usual))
    expect(page.locator("#chart-pick .n")).to_have_text(re.compile(r"^5/\d+$"))
    total = int(page.locator("#chart-pick .n").inner_text().split("/")[1])
    assert total > 30, total
    # A chip's tap takes it off.
    chips.locator('.chip[data-name="Height"]').click()
    assert names() == usual[:-1]
    # The picker: every value, in its groups.
    page.click("#chart-pick")
    picker = page.locator("#picker")
    expect(picker).to_be_visible()
    groups = page.locator(".pick-group h3").all_inner_texts()
    assert [g.upper() for g in groups] == ["IPHONE", "ENGINE", "CHASSIS", "WHEELS", "DPF", "DIESEL"], groups
    expect(page.locator("#picker-list input[type=checkbox]")).to_have_count(total)
    expect(page.locator("#picker-search")).to_be_visible()
    expect(page.locator("#picker-count")).to_have_text("4 of 12 at most")
    # The picker fits the screen: a sheet from its foot.
    box, view = picker.bounding_box(), page.viewport_size
    assert box["y"] + box["height"] <= view["height"] + 1 and box["width"] >= view["width"] - 1, box
    shots = os.environ.get("REPLAY_SHOTS")
    if shots:
        page.screenshot(path=f"{shots}/236-picker.png")
    # All of Engine (12, RPM among them): to twelve at most (8 more), and it says how many didn't fit (3).
    engine = page.evaluate("window.replay.state.drive.channels.filter((c) => c.group === 'Engine').map((c) => c.name)")
    assert len(engine) == 12 and "RPM" in engine, engine
    page.click('button[data-all="Engine"]')
    assert names() == usual[:-1] + [n for n in engine if n != "RPM"][:8]
    expect(page.locator("#picker-count")).to_have_text("12 of 12 at most")
    expect(page.locator("#picker-note")).to_contain_text("12 lines at most at once: 3 of Engine's didn't fit")
    # Full: the rest can't be ticked.
    expect(page.locator("#picker-list input:not(:checked):not(:disabled)")).to_have_count(0)
    if shots:
        page.screenshot(path=f"{shots}/236-picker-full.png")
    # Taking one off: the rest can be ticked again, and the note goes.
    page.locator('#picker-list label.pick[data-name="RPM"]').click()
    assert len(names()) == 11 and "RPM" not in names()
    expect(page.locator("#picker-note")).to_be_hidden()
    expect(page.locator("#picker-list input:not(:checked):disabled")).to_have_count(0)
    # None of Engine, then the search box: "rail" finds the rail pressure.
    page.click('button[data-none="Engine"]')
    assert names() and not [n for n in names() if n in engine], names()
    page.fill("#picker-search", "rail")
    rows = page.locator("#picker-list label.pick")
    assert 1 <= rows.count() <= 3 and all("rail" in t.lower() for t in rows.all_inner_texts()), rows.all_inner_texts()
    rows.first.click()
    picked = rows.first.get_attribute("data-name")
    assert picked in names()
    page.fill("#picker-search", "")
    # None: an empty chart, which says what to do.
    page.click("#picker-none")
    assert names() == []
    page.click("#picker-usual")
    assert names() == usual
    page.locator('#picker-list label.pick[data-name="Boost"]').click()
    page.click("#picker-done")
    expect(picker).to_be_hidden()
    expect(chips.locator(".chip[data-name]")).to_have_count(len(usual) + 1)
    if shots:
        page.screenshot(path=f"{shots}/236-chart-tab.png")
    # Kept for the car: the next drive of it opens with the same; another car's with its own.
    page.set_input_files("#open", str(TESTER))
    page.wait_for_function("window.replay.state.drive.header.car?.model !== 'X1 xDrive18d (F48)'", timeout=30000)
    assert names() == ["Speed", "RPM", "Height"], names()
    page.set_input_files("#open", str(F303))
    page.wait_for_function("window.replay.state.drive.header.car?.model === 'X1 xDrive18d (F48)'", timeout=30000)
    assert names() == usual + ["Boost"]
    # On a computer: the same row under the chart, the picker in the middle of the window.
    page.set_viewport_size({"width": 1400, "height": 900})
    drawn(page)
    expect(page.locator(".transport #chips #chart-pick")).to_be_visible()
    page.click("#chart-pick")
    box = page.locator("#picker").bounding_box()
    assert abs(box["x"] + box["width"] / 2 - 700) < 2 and box["width"] <= 440, box
    page.keyboard.press("Escape")
    expect(page.locator("#picker")).to_be_hidden()


def test_credits_fold_clear_of_the_camera_buttons(replay: Page):
    """the imagery's credits fold to the (i) at first; opened, the camera buttons and the scale bar go up
    over them, nothing overlapping; folded again, they come back down."""
    page = replay
    page.set_viewport_size({"width": 402, "height": 874})
    page.click("#sample2")
    page.wait_for_function("window.replay?.state.mapReady", timeout=30000)
    page.evaluate("window.replay.pause()")
    credits = page.locator(".maplibregl-ctrl-attrib")
    # MapLibre opens them once the sources' credits are in: they stay folded.
    expect(credits).to_have_class(re.compile(r"maplibregl-compact"))
    page.wait_for_function("document.querySelector('.maplibregl-ctrl-attrib-inner').textContent.includes('Esri')", timeout=20000)
    page.wait_for_timeout(500)
    expect(credits).not_to_have_class(re.compile(r"maplibregl-compact-show"))
    expect(page.locator(".maplibregl-ctrl-attrib-inner")).to_be_hidden()
    tools, scale = page.locator("#map-tools"), page.locator(".maplibregl-ctrl-scale")
    down = tools.bounding_box()

    def apart(a, b):
        return a["y"] + a["height"] <= b["y"] + 0.5 or b["y"] + b["height"] <= a["y"] + 0.5 \
            or a["x"] + a["width"] <= b["x"] + 0.5 or b["x"] + b["width"] <= a["x"] + 0.5

    assert apart(down, credits.bounding_box()), "the (i) clear of the camera buttons"
    shots = os.environ.get("REPLAY_SHOTS")
    if shots:
        page.screenshot(path=f"{shots}/238-folded.png")
    # Opened: everything at the map's foot clear of them.
    page.click(".maplibregl-ctrl-attrib-button")
    expect(credits).to_have_class(re.compile(r"maplibregl-compact-show"))
    expect(page.locator(".maplibregl-ctrl-attrib-inner")).to_contain_text("Esri")
    drawn(page)
    open_box = credits.bounding_box()
    assert apart(tools.bounding_box(), open_box), (tools.bounding_box(), open_box)
    assert apart(scale.bounding_box(), open_box), (scale.bounding_box(), open_box)
    assert tools.bounding_box()["y"] < down["y"], "the camera buttons went up"
    assert tools.bounding_box()["y"] > page.locator(".stage").bounding_box()["y"] + 100, "and stayed on the map"
    if shots:
        page.screenshot(path=f"{shots}/238-open.png")
    # Played on: they stay open (only the (i) or a drag folds them).
    seek(page, 30)
    expect(credits).to_have_class(re.compile(r"maplibregl-compact-show"))
    # Folded again: back down.
    page.click(".maplibregl-ctrl-attrib-button")
    expect(credits).not_to_have_class(re.compile(r"maplibregl-compact-show"))
    drawn(page)
    assert abs(tools.bounding_box()["y"] - down["y"]) < 1
    # Opened, then the map dragged: folded, as MapLibre does, and the buttons back down.
    page.click(".maplibregl-ctrl-attrib-button")
    expect(credits).to_have_class(re.compile(r"maplibregl-compact-show"))
    # (Headless Chromium's synthetic mouse doesn't start MapLibre's pan over 3D terrain: its event, as a pan sends it.)
    page.evaluate("window.replay.state.map.map.fire('drag')")
    expect(credits).not_to_have_class(re.compile(r"maplibregl-compact-show"))
    drawn(page)
    assert abs(tools.bounding_box()["y"] - down["y"]) < 1
    # A computer's window: folded at first too, and clear when open.
    page.set_viewport_size({"width": 1400, "height": 900})
    page.click("#sample")
    page.wait_for_function("window.replay?.state.mapReady", timeout=30000)
    page.wait_for_function("document.querySelector('.maplibregl-ctrl-attrib-inner').textContent.includes('Esri')", timeout=20000)
    page.wait_for_timeout(500)
    expect(credits).not_to_have_class(re.compile(r"maplibregl-compact-show"))
    page.click(".maplibregl-ctrl-attrib-button")
    drawn(page)
    assert apart(tools.bounding_box(), credits.bounding_box())


def long_drive(path: Path, hours: float, channel: dict) -> Path:
    """A synthetic drive of `hours`: a fix a second, heading north at 15 m/s, `channel` read every 5 s."""
    fields = {"gps": ["lat", "lon", "alt", "hacc", "vacc", "speed", "sacc", "course", "cacc"]}
    lines = [json.dumps({"format": "boostbook-drive", "version": 1, "accel": "car", "fields": fields}),
             json.dumps({"t": 0, "channels": [channel]})]
    for t in range(int(hours * 3600) + 1):
        lines.append(json.dumps({"t": t, "gps": [-33.44 + t * 15 / 111195, 149.55, 850 + (t % 1200) / 24, 3, 4, 15, 0.5, 0, 3]}))
        if t % 5 == 0:
            lines.append(json.dumps({"t": t, "car": [1 + (t % 60) / 60]}))
    path.write_bytes(gzip.compress("\n".join(lines).encode()))
    return path


@pytest.mark.parametrize("hours", [3, 10])
def test_opens_a_long_drive(replay: Page, tmp_path, hours):
    """Drives over about 83 minutes wouldn't open: Math.min(...) over every sample passed the engine's limit."""
    replay.set_input_files("#open2", str(long_drive(tmp_path / f"long-{hours}h.bblog.gz", hours, {"name": "Boost", "unit": "bar"})))
    replay.wait_for_function("window.replay?.state.drive", timeout=60000)
    expect(replay.locator("#player")).to_be_visible()
    assert replay.evaluate("window.replay.state.drive.duration") >= hours * 3600 - 1
    seek(replay, hours * 3600 - 60)
    replay.click('.tabs button[data-tab="values"]')
    expect(replay.locator("#values")).to_contain_text("Boost")
    replay.click('.tabs button[data-tab="info"]')
    expect(replay.locator("#info")).to_contain_text("850–900 m")


def test_values_tab_escapes_the_files_text(replay: Page, tmp_path):
    """A channel named with markup shows as text, and runs nothing."""
    bad = "<img src=x onerror=window.__pwned=1>"
    replay.set_input_files("#open2", str(long_drive(tmp_path / "bad.bblog.gz", 0.02, {"name": bad, "unit": bad, "group": bad})))
    replay.wait_for_function("window.replay?.state.drive", timeout=20000)
    replay.click('.tabs button[data-tab="values"]')
    expect(replay.locator("#values")).to_contain_text(bad)
    assert replay.locator("#values img").count() == 0
    replay.wait_for_timeout(300)
    assert replay.evaluate("window.__pwned") is None
