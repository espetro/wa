# Warmup window

## Why the window exists

A freshly linked device that starts sending messages right away looks like a bot to WhatsApp's abuse detection, and a restricted account is what that costs. The warmup window lets the link settle and lets the person read first. It is the primary gate that separates legitimate human use from automated bot behavior.

The refusal and the doctor both say this: a rule the user cannot see the reason for is a rule the user works around. That is why `WARMUP_WHY` is exposed in the status and health replies — the user can see and understand it.

## State-of-the-art practice

- **WhatsApp Help Center** — A number that starts messaging immediately is treated as a cold outbound, which triggers the `session_warming_up` guard (`429 session_warming_up` + `retryAfterMs`). The cold warmup defaults to 30 minutes (`SEND_WARMUP_COLD_MS = 1800000`). Source: `kobie3717/baileys-antiban`, `WhatsApp Help Center`.

- **Baileys warm-up schedule** — New numbers ramp up gradually over 7 days: day 1 = 20 msgs/day, day 2 = 36, day 3 = 65, day 4 = 117, day 5 = 210, day 6 = 378, day 7 = 680, then unlimited. Source: `GitHub kobie3717/baileys-antiban`.

- **OpenWA safe-sending** — Fresh numbers behave like a normal human user for several days: profile photo, saved contacts, real conversations, then raise volume gradually rather than jumping to full sending. Cold-blasting strangers (first message to a large batch of numbers that never messaged you) is the single most reliable pattern to get a number restricted. Source: `OpenWA docs`.

- **Baileys AntiBan presets** — The default `aggressive` preset allows 20 msgs/min, 800 msgs/hour, 4000 msgs/day, warm-up 4 days, day 1 limit 50 msgs. A `moderate` preset allows 15 msgs/min, 500 msgs/hour, 3000 msgs/day, warm-up 5 days, day 1 limit 30 msgs. A `conservative` preset allows 6 msgs/min, 150 msgs/hour, 1000 msgs/day, warm-up 7 days, day 1 limit 20 msgs. Source: `GitHub exiqonbotz/phoenix-baileys-v2 ANTIBAN.md`.

- **WhatsApp Messaging Guidelines (2026-09-23)** — Do not engage in adversarial behavior: this includes efforts to undermine WhatsApp integrity systems, abuse reporting tools, compromise user accounts, scrape data, or use unofficial clients, bulk messaging, auto-messaging, auto-dialing, or automation to harm WhatsApp or our users. WhatsApp may take action ranging from warnings to permanent suspension. Source: `WhatsApp Messaging Guidelines`.

## Duration

The default warmup period is **2 days** (`WA_WARMUP_DAYS = 2`). This is a compromise:

- A 1‑day window is too short: a number that starts sending at full volume immediately looks bot‑like.
- A 7‑day window matches the full baileys warm-up but is overly restrictive for typical personal use.
- 2 days lets the linked device settle into a human‑like rhythm (reply to inbound messages, add a profile photo, join a group or two) before any outbound.

## Configuration

- `WA_WARMUP_DAYS` — Override the default (2). Set to `0` to disable warmup entirely. An unset or empty value keeps the default.
- The warmup window is enforced by the hub's `SendGuard`. While in warmup, `sendAllowed` is `false` and the `status` reply gives the reason `warmup: X of Y: read-only`. The doctor and `wa status` both surface this reason so the user understands why sending is disabled.

## Relation to the interaction mode

The warmup window operates at the hub level, independent of the interaction mode (`r`/`rw`). Even when the mode is `rw`, a number that is still within its warmup period cannot send — the warmup gate fires first, before the mode check. After warmup completes, the interaction mode governs whether `send` goes to the wire or into the queue.

## References

- WhatsApp Help Center: `faq.whatsapp.com/1848531392146538` (temporarily banned), `faq.whatsapp.com/378279804439436` (linked devices), `faq.whatsapp.com/1217634902127718` (unofficial apps)
- Kobie3717/baileys-antiban: `github.com/kobie3717/baileys-antiban` (warm-up schedule, rate limiter details)
- OpenWA: `docs.open-wa.org/guides/safe-sending` (warm-up, pacing, opt‑in)
- Baileys AntiBan: `github.com/exiqonbotz/phoenix-baileys-v2/blob/main/documentation/ANTIBAN.md` (presets)
- WhatsApp Messaging Guidelines: `whatsapp.com/legal/messaging-guidelines` (2026-09-23)