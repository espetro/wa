"""Send policy: the choke point every outbound message passes through.

Mechanisms (whatsapp-tui already caps sends at 20/min) are not policy.
This adds: minimum spacing with jitter, a per-minute ceiling, an optional
chat allowlist, quiet hours, and an append-only audit log.
"""

from __future__ import annotations

import json
import os
import random
import time
from dataclasses import dataclass
from pathlib import Path


@dataclass
class Policy:
    min_interval_s: float = 4.0          # base gap between sends
    jitter_s: float = 4.0                # extra random 0..jitter
    max_per_minute: int = 12             # below whatsapp-tui's hard 20
    quiet_hours: tuple[int, int] | None = None  # (start_h, end_h) local, e.g. (23, 8)
    allowlist_file: Path | None = None   # one chat JID/name substring per line; None = all
    audit_log: Path = Path.home() / ".local" / "state" / "wa" / "send-audit.jsonl"

    @classmethod
    def from_env(cls) -> "Policy":
        return cls(
            min_interval_s=float(os.environ.get("WA_MIN_INTERVAL_S", "4")),
            jitter_s=float(os.environ.get("WA_JITTER_S", "4")),
            max_per_minute=int(os.environ.get("WA_MAX_PER_MINUTE", "12")),
            quiet_hours=_parse_quiet(os.environ.get("WA_QUIET_HOURS", "")),
            allowlist_file=Path(p) if (p := os.environ.get("WA_ALLOWLIST_FILE")) else None,
        )


def _parse_quiet(spec: str) -> tuple[int, int] | None:
    if not spec or "-" not in spec:
        return None
    a, b = spec.split("-", 1)
    return int(a), int(b)


class SendDenied(Exception):
    pass


class SendGuard:
    def __init__(self, policy: Policy | None = None):
        self.policy = policy or Policy.from_env()
        self._last_send = 0.0
        self._window: list[float] = []

    def check(self, chat: str) -> None:
        p = self.policy
        if p.allowlist_file and p.allowlist_file.exists():
            allowed = {ln.strip() for ln in p.allowlist_file.read_text().splitlines() if ln.strip()}
            if chat not in allowed and not any(chat.endswith(a) for a in allowed):
                raise SendDenied(f"chat {chat!r} not in allowlist {p.allowlist_file}")
        if p.quiet_hours:
            start, end = p.quiet_hours
            h = time.localtime().tm_hour
            in_quiet = start <= h < end if start < end else h >= start or h < end
            if in_quiet:
                raise SendDenied(f"quiet hours {start}:00-{end}:00 local")
        now = time.monotonic()
        self._window = [t for t in self._window if now - t < 60]
        if len(self._window) >= p.max_per_minute:
            raise SendDenied(f"rate limit: {p.max_per_minute}/min reached")
        gap = p.min_interval_s + random.uniform(0, p.jitter_s)
        wait = self._last_send + gap - now
        if wait > 0:
            time.sleep(wait)

    def record(self, chat: str, text: str, reply_to: str | None, result: Any) -> None:
        p = self.policy
        now = time.time()
        self._last_send = time.monotonic()
        self._window.append(now)
        p.audit_log.parent.mkdir(parents=True, exist_ok=True)
        with p.audit_log.open("a") as f:
            f.write(json.dumps({
                "ts": now, "chat": chat, "text": text[:500],
                "reply_to": reply_to, "result": result,
            }) + "\n")
