"""MCP server exposing the wa surface to MCP-capable agents (Claude, etc.).

Run: wa-mcp   (stdio transport)
"""

from __future__ import annotations

import sys
from typing import Any

from .client import Client, WaError
from .policy import SendDenied, SendGuard


def _guard_send(chat: str, text: str) -> None:
    try:
        SendGuard().check(chat)
    except SendDenied as e:
        raise RuntimeError(f"send denied by policy: {e}") from e


def _record(chat: str, text: str, reply_to: str | None, result: Any) -> None:
    SendGuard().record(chat, text, reply_to, result)


def build_server():
    from mcp.server.mcpserver import MCPServer

    mcp = MCPServer("whatsapp")

    @mcp.tool()
    def wa_status() -> dict:
        """Is the WhatsApp session connected, and is sending allowed?"""
        with Client() as c:
            return c.call("status")

    @mcp.tool()
    def wa_chats(limit: int = 20, unread_only: bool = False) -> list[dict]:
        """List WhatsApp chats, pinned first. Filter to unread with unread_only."""
        with Client() as c:
            chats = c.call("chats", limit=limit * 3 if unread_only else limit)
        if unread_only:
            chats = [ch for ch in chats if ch.get("unread")]
        return chats[:limit]

    @mcp.tool()
    def wa_read(chat: str, limit: int = 30, before: int | None = None) -> list[dict]:
        """Read messages in a chat (oldest first). `before` pages older by unix seconds."""
        params: dict[str, Any] = {"chat": chat, "limit": min(limit, 200)}
        if before is not None:
            params["before"] = before
        with Client() as c:
            return c.call("messages", **params)

    @mcp.tool()
    def wa_search(query: str, chat: str | None = None, limit: int = 20) -> list[dict]:
        """Search all message text (every word, any order, newest first)."""
        params: dict[str, Any] = {"query": query, "limit": limit}
        if chat:
            params["chat"] = chat
        with Client() as c:
            return c.call("search", **params)

    @mcp.tool()
    def wa_send(chat: str, text: str, reply_to: str | None = None, confirm: bool = False) -> dict:
        """Send a WhatsApp text message. Requires confirm=true — sends are rate-limited and audited."""
        if not confirm:
            return {"sent": False, "reason": "pass confirm=true to actually send"}
        _guard_send(chat, text)
        with Client() as c:
            if reply_to:
                result = c.call("reply", chat=chat, text=text, reply_to=reply_to)
            else:
                result = c.call("send", chat=chat, text=text)
        _record(chat, text, reply_to, result)
        return {"sent": result}

    @mcp.tool()
    def wa_mark_read(chat: str) -> dict:
        """Mark a chat read (sends read receipts)."""
        with Client() as c:
            return {"result": c.call("mark_read", chat=chat)}

    return mcp


def main() -> None:
    try:
        build_server().run()
    except WaError as e:
        print(f"error: {e}", file=sys.stderr)
        sys.exit(1)


if __name__ == "__main__":
    main()
