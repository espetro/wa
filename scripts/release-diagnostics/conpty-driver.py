#!/usr/bin/env python3
"""Relay raw stdin/stdout through a ConPTY, the Windows counterpart of pty-driver.py.

Requires pywinpty (`python -m pip install pywinpty`); the wheel ships conpty.dll
and OpenConsole.exe, so the child sees the same virtual terminal Windows Terminal
uses. The interface matches pty-driver.py on purpose: the caller spawns this
script with the target command, writes terminal input on stdin, reads the ANSI
stream on stdout, and learns the exit status from the process exit code.

Shutdown: when stdin reaches EOF the driver gives the child a short grace
period and then closes the pseudoterminal, which terminates the client apps
inside it. SIGINT/SIGTERM do the same when the platform delivers them.
"""

import os
import signal
import sys
import threading
import time

GRACE_SECONDS = 4.0


def main():
    if len(sys.argv) < 2:
        raise SystemExit("usage: conpty-driver.py <command> [args...]")
    try:
        from winpty import Backend, PtyProcess
    except ImportError:
        raise SystemExit("conpty-driver.py needs pywinpty: python -m pip install pywinpty")

    rows = int(os.environ.get("LINES", "30"))
    columns = int(os.environ.get("COLUMNS", "120"))
    argv = sys.argv[1:]
    proc = PtyProcess.spawn(argv, dimensions=(rows, columns), backend=Backend.ConPTY, env=dict(os.environ))

    stdin_eof = threading.Event()
    shutdown = threading.Event()

    def stop(_signum, _frame):
        shutdown.set()

    for sig in (getattr(signal, "SIGTERM", None), getattr(signal, "SIGINT", None)):
        if sig is not None:
            try:
                signal.signal(sig, stop)
            except (ValueError, OSError):
                pass

    def pump_out():
        # proc.read() returns str and waits out split UTF-8 sequences itself,
        # so re-encoding reproduces the byte stream the child wrote.
        try:
            while not shutdown.is_set():
                data = proc.read(65536)
                if not data:
                    break
                sys.stdout.buffer.write(data.encode("utf-8"))
                sys.stdout.buffer.flush()
        except (EOFError, OSError):
            pass

    def pump_in():
        decoder = __import__("codecs").getincrementaldecoder("utf-8")()
        try:
            while not shutdown.is_set():
                chunk = sys.stdin.buffer.read1(65536)
                if not chunk:
                    break
                text = decoder.decode(chunk)
                if text:
                    proc.write(text)
            tail = decoder.decode(b"", final=True)
            if tail and not shutdown.is_set():
                proc.write(tail)
        except (EOFError, OSError, ValueError):
            pass
        finally:
            stdin_eof.set()

    out_thread = threading.Thread(target=pump_out, daemon=True)
    in_thread = threading.Thread(target=pump_in, daemon=True)
    out_thread.start()
    in_thread.start()

    status = None
    eof_at = None
    try:
        while proc.isalive():
            if shutdown.is_set():
                break
            if stdin_eof.is_set():
                # stdin closed: the parent is done feeding keys. Give the child
                # a moment to exit on its own (it normally does after "q"),
                # then take the pseudoterminal down with it.
                if eof_at is None:
                    eof_at = time.monotonic()
                elif time.monotonic() - eof_at > GRACE_SECONDS:
                    break
            time.sleep(0.05)
    finally:
        if proc.isalive():
            try:
                proc.close(force=True)
            except Exception:
                pass
        shutdown.set()
        out_thread.join(timeout=2)
        deadline = time.monotonic() + 5
        while proc.isalive() and time.monotonic() < deadline:
            time.sleep(0.1)
        status = proc.exitstatus
    # A child that had to be force-closed reports no status; that is a failure,
    # not a clean exit.
    return status if isinstance(status, int) else 1


if __name__ == "__main__":
    raise SystemExit(main())
