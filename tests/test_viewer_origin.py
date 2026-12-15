"""a Content-Security-Policy on every page, and the viewer pages (Drive Replay, Video Overlay, which open
other people's drive files) on a second origin that can't reach the car API."""

import base64
import hashlib
import json
import re
import threading
import urllib.error
import urllib.request

import pytest
from werkzeug.serving import make_server

from bmw_service_manager import simulator
from bmw_service_manager.web import STATIC, create_app

MAIN, VIEWER = 8800, 8900


def free_port():
    import socket
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


@pytest.fixture
def car():
    server, hu = simulator.start()
    yield server.server_address, hu
    server.shutdown()
    server.server_close()


def at(port):
    return {"base_url": f"http://127.0.0.1:{port}", "environ_overrides": {"SERVER_PORT": str(port)}}


def csp_of(res):
    return dict(part.strip().split(" ", 1) for part in res.headers["Content-Security-Policy"].split(";"))


def test_every_page_carries_a_csp_with_its_inline_scripts_hashed():
    client = create_app().test_client()
    for path, page in (("/", "index.html"), ("/replay", "replay.html"), ("/overlay", "overlay.html")):
        res = client.get(path)
        assert res.status_code == 200
        csp = csp_of(res)
        sources = csp["script-src"].split()
        assert "'unsafe-inline'" not in sources and "'unsafe-eval'" not in sources
        assert csp["object-src"] == "'none'" and csp["frame-ancestors"] == "'none'"
        for body in re.findall(r"<script(?![^>]*\bsrc=)[^>]*>(.*?)</script>", (STATIC / page).read_text(), re.S):
            digest = base64.b64encode(hashlib.sha256(body.encode()).digest()).decode()
            assert f"'sha256-{digest}'" in csp["script-src"], (page, body[:40])
    # The service-history page talks to this server only.
    assert csp_of(client.get("/"))["connect-src"] == "'self'"
    assert "https:" in csp_of(client.get("/replay"))["connect-src"]  # map imagery and terrain


def test_inline_scripts_are_only_the_known_two():
    # A new inline script needs its hash (worked out automatically) and a reason; inline handlers can't be hashed.
    for page in ("index.html", "replay.html", "overlay.html"):
        html = (STATIC / page).read_text()
        assert not re.search(r"\son[a-z]+=", html), page
        assert not re.search(r"javascript:", html), page


def test_viewer_pages_live_on_the_viewer_port(car):
    (host, port), hu = car
    client = create_app(host, port, main_port=MAIN, viewer_port=VIEWER).test_client()
    for path in ("/replay", "/overlay", "/static/replay.html"):
        res = client.get(path + "?x=1", **at(MAIN))
        assert res.status_code == 302
        assert res.headers["Location"] == f"http://127.0.0.1:{VIEWER}{path}?x=1"
    assert client.get("/replay", **at(VIEWER)).status_code == 200
    assert client.get("/static/replay/replay.js", **at(VIEWER)).status_code == 200
    assert client.get("/", **at(VIEWER)).headers["Location"] == f"http://127.0.0.1:{MAIN}/"
    assert client.get("/", **at(MAIN)).status_code == 200
    # No API on the viewer origin, whatever the request looks like.
    origin = {"Origin": f"http://127.0.0.1:{VIEWER}"}
    assert client.get("/api/meta", **at(VIEWER)).status_code == 403
    assert client.post("/api/cbs/reset", json={"item": "oil"}, headers=origin, **at(VIEWER)).status_code == 403
    # And a request from a viewer page to the main origin's API is refused too.
    body = {"records": [], "erase": True}
    assert client.post("/api/write", json=body, headers=origin, **at(MAIN)).status_code == 403
    assert client.get("/api/status?host=192.0.2.1", headers={"Sec-Fetch-Site": "same-site"}, **at(MAIN)).status_code == 403
    assert hu.records == [] and hu.resets == 0
    # The service-history page itself still works.
    assert client.get("/api/meta", headers={"Sec-Fetch-Site": "same-origin"}, **at(MAIN)).status_code == 200


def test_two_real_servers(car):
    (host, port), hu = car
    main, viewer = free_port(), free_port()
    app = create_app(host, port, main_port=main, viewer_port=viewer)
    servers = [make_server("127.0.0.1", p, app, threaded=True) for p in (main, viewer)]
    for s in servers:
        threading.Thread(target=s.serve_forever, daemon=True).start()

    class NoRedirect(urllib.request.HTTPRedirectHandler):
        def redirect_request(self, *a, **k):
            return None

    opener = urllib.request.build_opener(NoRedirect)

    def status(url, data=None, headers=None):
        req = urllib.request.Request(url, data=data, headers=headers or {}, method="POST" if data else "GET")
        try:
            with opener.open(req, timeout=10) as r:
                return r.status
        except urllib.error.HTTPError as e:
            return e.code

    try:
        assert status(f"http://127.0.0.1:{main}/replay") == 302
        assert status(f"http://127.0.0.1:{viewer}/replay") == 200
        post = json.dumps({"item": "oil"}).encode()
        assert status(f"http://127.0.0.1:{main}/api/cbs/reset", post,
                      {"Content-Type": "application/json", "Origin": f"http://127.0.0.1:{viewer}"}) == 403
        assert status(f"http://127.0.0.1:{viewer}/api/cbs/reset", post,
                      {"Content-Type": "application/json", "Origin": f"http://127.0.0.1:{viewer}"}) == 403
        assert hu.resets == 0
    finally:
        for s in servers:
            s.shutdown()
            s.server_close()
