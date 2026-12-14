# Browser preview of the TUI

`cd hub && pnpm preview` runs plain Vite (`vite --config web-preview/vite.config.ts`) on `127.0.0.1:5273`. There is no separate app server. Set `WA_PREVIEW_PORT` to use another port.

Browsers cannot open unix sockets, so `web-preview/vite-plugin-hub.ts` adds a `/hub` WebSocket to Vite's own HTTP server (`configureServer` and `configurePreviewServer` hooks). It pipes to the hub socket through `guard.ts`:

- localhost bind, and the upgrade is refused unless `Origin` is the page's own origin
- only read methods pass (`status`, `chats`, `read`, `search`, `draft.list`, `subscribe`); everything else gets a `denied` reply
- the hub token is injected server-side and never reaches the browser bundle or logs
- nothing is logged about chats

`pnpm preview:build` builds `web-preview/dist`, and `pnpm preview:serve` serves that build with `vite preview` through the same plugin. The preview never starts the hub; with no hub the TUI shows its offline state. The language follows `navigator.language` (en, es).
