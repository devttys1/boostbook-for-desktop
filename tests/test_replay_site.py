"""Drive Replay as a static site (tools/build_replay_site.py, WP-C1), and its .BLR reader in the
browser (static/replay/blr.js, tested in Node by tests/js)."""

import json
import re
import shutil
import subprocess
import sys
from pathlib import Path

import pytest

ROOT = Path(__file__).parent.parent
sys.path.insert(0, str(ROOT / "tools"))
import build_replay_site  # noqa: E402


def test_hosted_build_has_no_server_calls_and_only_safe_assets(tmp_path):
    out = tmp_path / "site"
    config = build_replay_site.build(out, car_models="none", aerial=["NSW", "Queensland"], layout="pages", hosted=True)
    site = out / "replay"
    page = (site / "index.html").read_text()
    assert config == {"hosted": True, "carModels": False, "aerial": ["NSW", "Queensland"], "models": 0}
    assert "window.REPLAY_SITE = " in page and '"three": "./static/vendor/three.module.min.js"' in page
    assert not re.search(r'["\'(`]/(static|api)/', page), "no absolute server paths"
    assert "Tasmanian" not in page, "the credits name only the imagery used"
    assert [f.name for f in (site / "static" / "cars").glob("*.glb")] == ["generic.glb"], \
        "no non-commercial car models: only our own generic one"
    assert (site / "static" / "cars" / "thumbs" / "generic.webp").exists()
    assert json.loads((site / "static" / "cars" / "models.json").read_text()) == []
    assert (out / ".nojekyll").exists() and "url=replay/" in (out / "index.html").read_text()
    assert sum(f.stat().st_size for f in out.rglob("*") if f.is_file()) < 5e6
    for js in (site / "static" / "replay").glob("*.js"):
        assert "/static/" not in js.read_text(), f"{js.name} must use relative URLs (site.js asset())"


def test_app_copy_is_embedded(tmp_path):
    """the iOS app's copy says so (site.js EMBEDDED) and has the licence-safe set."""
    config = build_replay_site.build(tmp_path / "a", car_models="none", aerial=["NSW", "Queensland"], layout="folder",
                                     hosted=True, embedded=True)
    assert config["embedded"] is True and config["models"] == 0
    assert '"embedded": true' in (tmp_path / "a" / "index.html").read_text()
    assert (tmp_path / "a" / "static" / "sample-drive.bblog.gz").exists(), "the sample, for Watch the sample drive"
    cars = tmp_path / "a" / "static" / "cars"
    assert [f.name for f in cars.glob("*.glb")] == ["generic.glb"], "the app draws the generic car, its own"
    assert build_replay_site.model_licence(cars / "generic.glb") == "Boostbook's own (tools/generic_car.py)"


def read_glb(path: Path) -> dict:
    blob = path.read_bytes()
    n = int.from_bytes(blob[12:16], "little")
    return json.loads(blob[20:20 + n])


def test_generic_car_fits_the_replay():
    """the generic car (tools/generic_car.py) is built the way car3d.js draws a model: the car
    node with its size and credit, the body, four wheels at their hubs that turn, callipers that
    steer, materials tagged for paint, glass, brake lights, tyres, discs and X-ray; original
    (no textures, our own licence) and small."""
    glb = ROOT / "bmw_service_manager" / "static" / "cars" / "generic.glb"
    assert glb.stat().st_size < 1_000_000
    gltf = read_glb(glb)
    nodes = {n.get("name"): n for n in gltf["nodes"] if n.get("name")}
    car = nodes["car"]["extras"]
    assert car["generic"] and car["author"] == "Boostbook" and car["license"].startswith("Boostbook's own")
    # A sports saloon's size, in metres: the replay scales and places the car by these.
    assert 4.5 < car["length"] < 4.8 and 1.85 < car["width"] < 2.1 and car["wheelbase"] == 2.75
    assert car["track"] == 1.6 and car["wheelRadius"] == 0.345
    # The car's axes (x forward, y left, z up): the wheels at their hubs, front left at +x +y.
    for corner, sx, sy in (("FL", 1, 1), ("FR", 1, -1), ("RL", -1, 1), ("RR", -1, -1)):
        x, y, z = nodes[f"wheel_{corner}"]["translation"]
        assert (x, y, z) == pytest.approx((sx * 1.375, sy * 0.8, 0.345)), corner
        assert nodes[f"caliper_{corner}"]["translation"] == pytest.approx([x, y, z])
    assert "body" in nodes
    roles = {m.get("extras", {}).get("role") for m in gltf["materials"]}
    assert {"paint", "glass", "tail", "tyre", "disc", "interior"} <= roles
    assert not gltf.get("images") and not gltf.get("textures"), "drawn from numbers: no pictures in it"
    assert "EXT_meshopt_compression" in gltf["extensionsUsed"], "packed by gltfpack, as the 32 are"
    # Not in models.json (that's the 32, which the app and the hosted page leave out).
    index = json.loads((ROOT / "bmw_service_manager" / "static" / "cars" / "models.json").read_text())
    assert all(e["file"] != "generic.glb" for e in index) and len(index) == 32


@pytest.mark.skipif(not (ROOT / "tools" / "generic_car.py").exists(), reason="tools/generic_car.py stays private (not in the public copy)")
def test_generic_car_shape_is_sporty():
    """the generic car's lofted shape (tools/generic_car.py, without Blender): long bonnet,
    low roof, rear hips wider than the doors, fenders above the bonnet, closed at both ends."""
    import generic_car as g

    top = g.CURVE["top"]
    roof = max(top(x / 100) for x in range(-150, 50))
    assert 1.3 < roof < 1.4, "a low roof"
    cowl = next(x / 100 for x in range(200, -100, -1) if top(x / 100) > 0.93)
    assert cowl - g.AXLE_F > -1.0 and g.FRONT - cowl > 1.6, "a long bonnet: the screen starts well behind the front axle"
    assert g.CURVE["w_body"](g.AXLE_R) > g.CURVE["w_body"](-0.4) + 0.03, "wide rear hips"
    assert g.CURVE["belt"](1.3) > top(1.3), "the fenders stand above the bonnet"
    assert g.plan_scale(g.FRONT) < 0.2 and g.plan_scale(g.REAR) < 0.2 and g.plan_scale(0) == 1
    xs = g.stations()
    assert xs == sorted(xs) and xs[0] == pytest.approx(g.REAR) and xs[-1] == pytest.approx(g.FRONT)
    for edge in (g.DLO_REAR_LOW, g.DLO_FRONT, *g.B_PILLAR, *g.SCREEN, *g.BACKLIGHT):
        assert edge in xs, "the glass's edges are on the grid"
    # Every section is the same ring of points, the sill to the roof's middle.
    params = [p for _, p in g.section(0.0)]
    assert params == [p for _, p in g.section(2.2)] and params[0] == 0 and params[-1] == len(g.SEGMENTS)


def test_cc_by_models_only(tmp_path):
    config = build_replay_site.build(tmp_path / "f", car_models="by", aerial=[], layout="folder", hosted=True)
    index = json.loads((tmp_path / "f" / "static" / "cars" / "models.json").read_text())
    assert config["models"] == len(index) >= 1
    for e in index:
        assert build_replay_site.model_licence(tmp_path / "f" / "static" / "cars" / e["file"]).startswith("CC BY ")
    assert "governments' aerial photos" not in (tmp_path / "f" / "index.html").read_text()


# The schema and the shared fixtures live with the iOS app; the public web app's copy has neither
# (tools/publish-web.sh copies only the web app), so the schema check runs here only, and the JS tests
# that need a private fixture skip themselves there (tests/js/fixtures.mjs).
IOS = ROOT / "ios-app" / "tools"


@pytest.mark.skipif(not IOS.exists(), reason="needs the iOS app's tools (not in the public copy)")
def test_blr_schema_js_is_current():
    subprocess.run([sys.executable, "-I", str(ROOT / "ios-app/tools/blr/gen_blr.py"), "--check"], check=True)


@pytest.mark.skipif(shutil.which("node") is None, reason="needs Node.js")
def test_blr_reader_in_node():
    tests = sorted(str(p) for p in (ROOT / "tests" / "js").glob("*.test.mjs"))
    r = subprocess.run(["node", "--test", *tests], capture_output=True, text=True, cwd=ROOT)
    assert r.returncode == 0, r.stdout[-3000:] + r.stderr[-2000:]


def test_update_check_asks_at_most_once_a_day(tmp_path, monkeypatch):
    from bmw_service_manager import updates

    monkeypatch.delenv("BOOSTBOOK_NO_UPDATE_CHECK", raising=False)
    asked = []
    fetch = lambda current: asked.append(current) or "v1.5.0"  # noqa: E731
    cache = tmp_path / "update.json"
    first = updates.check("1.4.0", path=cache, now=1000, fetch=fetch)
    assert first["state"] == "newer" and first["latest"] == "1.5.0" and first["url"].startswith("https://github.com/")
    assert updates.check("1.4.0", path=cache, now=1000 + 3600, fetch=fetch)["state"] == "newer"
    assert len(asked) == 1, "the second check within a day uses the cached answer"
    updates.check("1.4.0", path=cache, now=1000 + updates.DAY + 1, fetch=fetch)
    assert len(asked) == 2
    assert updates.check("1.5.0", path=cache, now=1000 + updates.DAY + 2, fetch=fetch)["state"] == "current"
    assert updates.version_tuple("v1.10.0") > updates.version_tuple("1.9.3")

    def offline(_):
        raise OSError("no network")
    assert updates.check("1.4.0", path=tmp_path / "other.json", now=0, fetch=offline)["state"] == "unknown"
    monkeypatch.setenv("BOOSTBOOK_NO_UPDATE_CHECK", "1")
    assert updates.check("1.4.0", path=cache, fetch=fetch)["state"] == "off"
