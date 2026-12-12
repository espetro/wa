"""Minimal JSON-lines client for the whatsapp-tui local API socket."""

from __future__ import annotations

import json
import os
import socket
import tempfile
import time
from collections.abc import Iterator
from typing import Any


class WaError(Exception):
    pass


def socket_path() -> str:
    """Mirror whatsapp-tui's api.SocketPath: $XDG_RUNTIME_DIR, else $TMPDIR/whatsapp-tui-<uid>."""
    runtime = os.environ.get("XDG_RUNTIME_DIR")
    if not runtime:
        runtime = os.path.join(tempfile.gettempdir(), f"whatsapp-tui-{os.getuid()}")
    return os.path.join(runtime, "whatsapp-tui-api.sock")


class Client:
    def __init__(self, path: str | None = None, timeout: float = 15.0):
        self.path = path or socket_path()
        self.timeout = timeout
        self._sock: socket.socket | None = None
        self._file = None
        self._next_id = 0

    def _connect(self) -> None:
        if self._sock is not None:
            return
        try:
            self._sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
            self._sock.settimeout(self.timeout)
            self._sock.connect(self.path)
            self._file = self._sock.makefile("rw", encoding="utf-8", newline="\n")
        except OSError as e:
            raise WaError(f"cannot reach whatsapp-tui API at {self.path}: {e}") from e

    def _request(self, method: str, params: dict[str, Any] | None = None) -> Any:
        self._connect()
        self._next_id += 1
        rid = self._next_id
        self._file.write(json.dumps({"id": rid, "method": method, "params": params or {}}) + "\n")
        self._file.flush()
        while True:
            line = self._file.readline()
            if not line:
                self.close()
                raise WaError("whatsapp-tui closed the connection")
            msg = json.loads(line)
            if msg.get("id") != rid:
                continue  # stray event on a shared connection; skip
            if "error" in msg:
                raise WaError(str(msg["error"]))
            return msg.get("result")

    def call(self, method: str, **params: Any) -> Any:
        return self._request(method, params)

    def subscribe(self, events: list[str] | None = None) -> Iterator[dict[str, Any]]:
        """Yield event dicts forever (message/mention/reaction/reminder)."""
        self._connect()
        self._next_id += 1
        rid = self._next_id
        params = {"events": events} if events else {}
        self._file.write(json.dumps({"id": rid, "method": "subscribe", "params": params}) + "\n")
        self._file.flush()
        # first line should be the subscribe ack
        while True:
            line = self._file.readline()
            if not line:
                raise WaError("whatsapp-tui closed the connection")
            msg = json.loads(line)
            if msg.get("id") == rid:
                if "error" in msg:
                    raise WaError(str(msg["error"]))
                break
        while True:
            line = self._file.readline()
            if not line:
                raise WaError("whatsapp-tui closed the connection")
            yield json.loads(line)

    def close(self) -> None:
        try:
            if self._file:
                self._file.close()
            if self._sock:
                self._sock.close()
        finally:
            self._file = None
            self._sock = None

    def __enter__(self) -> "Client":
        return self

    def __exit__(self, *exc: Any) -> None:
        self.close()


def running() -> bool:
    try:
        with Client(timeout=3) as c:
            c.call("status")
        return True
    except WaError:
        return False
