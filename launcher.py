#!/usr/bin/env python3
"""
RxSuite — Desktop Launcher
===========================
Runs the exact same Flask server as `python server.py`, but instead of
requiring the doctor to open a browser tab, it opens the app in its own
native window (via pywebview) — feels like a normal desktop program.

RxSuite runs in exactly one place: this native window. The underlying
Flask server only listens on 127.0.0.1 (localhost) — it is not reachable
from any other device on the network, there is no link to share, and no
browser is ever needed to use the app.

This is also the entry point PyInstaller packages into the .exe (see
README.md — that final packaging step must run on Windows itself).
"""

import socket
import threading
import time

import server as rx_server

HOST = "127.0.0.1"  # the desktop window always talks to the local server


def _wait_for_server(host, port, timeout=8.0):
    """Poll until the Flask server is actually accepting connections, so the
    desktop window doesn't flash a connection-refused error on a slow start."""
    deadline = time.time() + timeout
    while time.time() < deadline:
        try:
            with socket.create_connection((host, port), timeout=0.5):
                return True
        except OSError:
            time.sleep(0.15)
    return False


def main():
    import os
    port = int(os.environ.get("RXSUITE_PORT", "8891"))

    server_thread = threading.Thread(
        target=rx_server.run_server,
        kwargs={"host": HOST, "port": port, "debug": False},
        daemon=True,
    )
    server_thread.start()
    _wait_for_server(HOST, port)

    try:
        import webview
    except ImportError:
        print(
            "pywebview یافت نشد. برای اجرای پنجرهٔ دسکتاپ:\n"
            "    pip install pywebview\n"
            "سرور همچنان روی http://127.0.0.1:%d در حال اجراست — "
            "می‌توانید آن را در مرورگر باز کنید." % port
        )
        server_thread.join()
        return

    webview.create_window(
        "RxSuite — دستیار نسخه",
        f"http://{HOST}:{port}",
        width=1180,
        height=820,
        min_size=(820, 600),
    )
    webview.start()


if __name__ == "__main__":
    main()
