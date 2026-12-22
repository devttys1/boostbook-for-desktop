"""Run the local web UI: ``python -m bmw_service_manager``."""

import argparse
import ipaddress
import json
import logging
import re
import socket
import threading
import urllib.request
import webbrowser

from werkzeug.serving import make_server

from . import __version__, simulator
from .hsfz import DIAG_PORT
from .web import TOKEN_HEADER, addons, create_app


def already_running(url: str) -> bool:
    """True when this app (not some other program) answers at `url`."""
    try:
        # the API asks for the secret its page carries, so the page comes first.
        with urllib.request.urlopen(url, timeout=1) as res:
            found = re.search(r'<meta name="boostbook-token" content="([^"]*)">', res.read(200_000).decode("utf-8", "replace"))
        req = urllib.request.Request(url + "api/meta", headers={TOKEN_HEADER: found.group(1) if found else ""})
        with urllib.request.urlopen(req, timeout=1) as res:
            return "item_types" in json.load(res)
    except (OSError, ValueError):
        return False


def loopback(bind: str) -> bool:
    """Whether an address is reachable from this computer only."""
    if bind == "localhost":
        return True
    try:
        return ipaddress.ip_address(bind).is_loopback
    except ValueError:
        return False


def port_free(bind: str, port: int) -> bool:
    """True if nothing is listening on the port. (Werkzeug exits the program instead of raising.)"""
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        try:
            s.bind((bind, port))
            return True
        except OSError:
            return False


def exit_with_parent() -> None:
    """Stop when the program that started this one goes away, even if it crashed or was force-quit."""
    import os
    import threading
    import time

    parent = os.getppid()

    def watch():
        while os.getppid() == parent:
            time.sleep(1)
        os._exit(0)

    threading.Thread(target=watch, daemon=True).start()


def main() -> None:
    parser = argparse.ArgumentParser(description="BMW head-unit service history manager")
    parser.add_argument("--bind", default="127.0.0.1", help="address for the web UI (default 127.0.0.1, this computer only). "
                        "Any other address needs --allow-network: the page has no password, so every device that can "
                        "reach it could write service history and reset CBS on the connected car")
    parser.add_argument("--allow-network", action="store_true", help="allow a --bind address other devices can reach")
    parser.add_argument("--port", type=int, default=8800, help="port for the web UI (default 8800, or the next free one)")
    parser.add_argument("--simulate", action="store_true", help="talk to a built-in fake car instead of a real one")
    parser.add_argument("--no-browser", action="store_true", help="do not open a browser window")
    parser.add_argument("--exit-with-parent", action="store_true", help=argparse.SUPPRESS)  # the Mac app's launcher
    if addons is not None:  # a private build's own options (none in a published copy)
        addons.add_arguments(parser)
    args = parser.parse_args()
    if not loopback(args.bind) and not args.allow_network:
        # --bind 0.0.0.0 used to let any device on the network write to the car, unannounced.
        parser.error(f"--bind {args.bind} lets other devices use the car through this app with no password; "
                     "add --allow-network if that is what you want")
    if args.exit_with_parent:
        exit_with_parent()

    host, port = "", DIAG_PORT
    if args.simulate:
        server, _ = simulator.start()
        host, port = server.server_address
        print(f"Simulated car on {host}:{port}")

    main_port = None
    for p in range(args.port, args.port + 10):
        url = f"http://{args.bind}:{p}/"
        if not args.simulate and already_running(url):
            # Started twice (a second double-click): show the one that's running.
            print(f"Boostbook for Desktop is already running at {url}")
            if not args.no_browser:
                webbrowser.open(url)
            return
        if port_free(args.bind, p):
            main_port = p
            break
        # taken by another program: try the next port
    if main_port is None:
        raise SystemExit(f"Ports {args.port} to {args.port + 9} are all in use. Close another program, or start with --port.")
    # Drive Replay and Video Overlay open other people's drive files, so they get their own origin (a
    # second port, main + 100, so 8900 for 8800): a script that got into them can't reach the car API.
    viewer_port = next((v for v in range(main_port + 100, main_port + 110) if port_free(args.bind, v)), None)
    if viewer_port is None:
        raise SystemExit(f"Ports {main_port + 100} to {main_port + 109} are all in use (Drive Replay and Video Overlay use one). "
                         "Close another program, or start with --port.")

    app = create_app(default_host=host, default_port=port, simulated=args.simulate, main_port=main_port, viewer_port=viewer_port,
                     options=vars(args))
    web = make_server(args.bind, main_port, app, threaded=True)
    viewers = make_server(args.bind, viewer_port, app, threaded=True)
    threading.Thread(target=viewers.serve_forever, daemon=True).start()

    logging.getLogger("werkzeug").setLevel(logging.WARNING)  # no line per request
    url = f"http://{'127.0.0.1' if args.bind in ('0.0.0.0', '') else args.bind}:{web.server_port}/"
    print(f"Boostbook for Desktop {__version__} is running.")
    print(f"Your web browser should open by itself. If it doesn't, open {url}")
    print("Leave this window open while you use it. Close it (or press Ctrl+C) to stop.")
    if not args.no_browser:
        webbrowser.open(url)
    try:
        web.serve_forever()
    except KeyboardInterrupt:
        print("Stopped.")


if __name__ == "__main__":
    main()
