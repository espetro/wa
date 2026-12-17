#!/usr/bin/env python3
"""Relay raw stdin/stdout through one owned pseudo-terminal."""

import fcntl
import os
import select
import signal
import struct
import subprocess
import sys
import termios


def main():
    if len(sys.argv) < 2:
        raise SystemExit("usage: pty-driver.py <command> [args...]")
    rows = int(os.environ.get("LINES", "30"))
    columns = int(os.environ.get("COLUMNS", "120"))
    master, slave = os.openpty()
    fcntl.ioctl(slave, termios.TIOCSWINSZ, struct.pack("HHHH", rows, columns, 0, 0))
    child = subprocess.Popen(sys.argv[1:], stdin=slave, stdout=slave, stderr=slave, start_new_session=True)
    os.close(slave)

    def stop(_signum, _frame):
        if child.poll() is None:
            os.killpg(child.pid, signal.SIGTERM)

    signal.signal(signal.SIGTERM, stop)
    signal.signal(signal.SIGINT, stop)
    inputs = [master, 0]
    status = None
    try:
        while inputs:
            ready, _, _ = select.select(inputs, [], [], 0.2)
            if master in ready:
                try:
                    data = os.read(master, 65536)
                except OSError:
                    data = b""
                if data:
                    os.write(1, data)
                else:
                    inputs.remove(master)
            if 0 in ready:
                data = os.read(0, 65536)
                if data:
                    os.write(master, data)
                else:
                    inputs.remove(0)
            if child.poll() is not None and master not in inputs:
                break
            if child.poll() is not None and not ready:
                try:
                    data = os.read(master, 65536)
                    if data:
                        os.write(1, data)
                        continue
                except OSError:
                    pass
                break
        status = child.wait()
    finally:
        if child.poll() is None:
            os.killpg(child.pid, signal.SIGTERM)
            try:
                status = child.wait(timeout=4)
            except subprocess.TimeoutExpired:
                os.killpg(child.pid, signal.SIGKILL)
                status = child.wait()
        os.close(master)
    return status


if __name__ == "__main__":
    raise SystemExit(main())
