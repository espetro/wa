"""wa: agent-friendly CLI over the whatsapp-tui local API.

Everything prints JSON to stdout; errors go to stderr with exit 1.
Non-interactive by default; `watch` is the only streaming command.
"""

from __future__ import annotations

import argparse
import json
import sys
from typing import Any

from .client import Client, WaError
from .policy import SendDenied, SendGuard


def _out(obj: Any) -> None:
    print(json.dumps(obj, ensure_ascii=False, indent=None if isinstance(obj, list) else 2))


def _err(msg: str) -> int:
    print(f"error: {msg}", file=sys.stderr)
    return 1


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(prog="wa", description=__doc__.splitlines()[0])
    sub = ap.add_subparsers(dest="cmd", required=True)

    sub.add_parser("status", help="is the whatsapp-tui API up, and is sending allowed?")

    p = sub.add_parser("chats", help="chat list, pinned first")
    p.add_argument("--limit", type=int, default=None)

    p = sub.add_parser("read", help="messages in a chat (oldest first)")
    p.add_argument("chat", help="chat JID, e.g. 9198…@s.whatsapp.net")
    p.add_argument("--limit", type=int, default=50)
    p.add_argument("--before", type=int, default=None, help="unix seconds; page older")

    p = sub.add_parser("search", help="full-text search across chats")
    p.add_argument("query")
    p.add_argument("--chat", default=None)
    p.add_argument("--limit", type=int, default=None)

    p = sub.add_parser("send", help="send a text message (policy-guarded)")
    p.add_argument("chat")
    p.add_argument("text")
    p.add_argument("--reply-to", default=None, help="message ID to quote-reply to")
    p.add_argument("--force", action="store_true", help="skip SendGuard (still logged)")

    p = sub.add_parser("watch", help="NDJSON stream of events (message,mention,reaction,reminder)")
    p.add_argument("--events", default=None, help="comma-separated subset")

    args = ap.parse_args(argv)

    try:
        with Client() as c:
            if args.cmd == "status":
                _out(c.call("status"))
            elif args.cmd == "chats":
                params = {}
                if args.limit is not None:
                    params["limit"] = args.limit
                _out(c.call("chats", **params))
            elif args.cmd == "read":
                params = {"chat": args.chat, "limit": args.limit}
                if args.before is not None:
                    params["before"] = args.before
                _out(c.call("messages", **params))
            elif args.cmd == "search":
                params = {"query": args.query}
                if args.chat:
                    params["chat"] = args.chat
                if args.limit is not None:
                    params["limit"] = args.limit
                _out(c.call("search", **params))
            elif args.cmd == "send":
                guard = SendGuard()
                if not args.force:
                    try:
                        guard.check(args.chat)
                    except SendDenied as e:
                        return _err(f"send denied by policy: {e}")
                if args.reply_to:
                    result = c.call("reply", chat=args.chat, text=args.text, reply_to=args.reply_to)
                else:
                    result = c.call("send", chat=args.chat, text=args.text)
                guard.record(args.chat, args.text, args.reply_to, result)
                _out({"sent": result})
            elif args.cmd == "watch":
                events = args.events.split(",") if args.events else None
                for ev in c.subscribe(events):
                    sys.stdout.write(json.dumps(ev, ensure_ascii=False) + "\n")
                    sys.stdout.flush()
        return 0
    except WaError as e:
        return _err(str(e))
    except KeyboardInterrupt:
        return 0


if __name__ == "__main__":
    sys.exit(main())
