# TUI grid diff: terminal vs preview

`scripts/tui-grid-diff.mjs` drives the compiled `dist/wa` in a PTY and the browser preview rig through the same fixture data, terminal size, locale and key sequence, then diffs the two character grids cell by cell. It exists to answer one question with evidence: does the real terminal still render what the preview renders, or did the gap the owner saw come from the data?

## How it works

- The terminal side spawns `dist/wa tui` under `scripts/release-diagnostics/pty-driver.py` against `scripts/release-diagnostics/fake-hub.ts`, the same fake hub the release gate uses, at `COLUMNS`x`LINES` with `TERM=xterm-256color`.
- The preview side runs `hub/scripts/tui-web.ts` with `--fixture`, `--now`, `--cols`, `--rows` and `--lang` matched to the terminal side, and reads the styled cell grid back over `GET /snapshot`.
- `scripts/release-diagnostics/ansi-screen.mjs` is the shared ANSI screen model. It parses the byte stream into a character grid using the `tui` package's own width tables and grapheme scanner, and it only parses complete synchronized-output frames (`?2026h`/`?2026l`), so a cluster split across PTY reads cannot corrupt a cell.
- Every step writes `terminal-<step>.txt`, `preview-<step>.txt` and a cell-by-cell `diff.json` under the output directory.

## Fixtures

`--fixture` selects the seed on both sides at once: `default` (the curated fixture), `hostile` (the shapes a real archive produces) and `empty` (no chats at all). The hostile set lives in `hub/test/tui/fixture.ts` as `hostileFixtureOptions()`: Devanagari, Arabic, Hebrew and ZWJ-emoji names, a very long name, a media-only chat, a 1500-message transcript with an unbroken token, about 300 bulk chats, an archived chat and an unsynced chat (empty history). `scripts/release-diagnostics/fake-hub.ts` honors `WA_FAKE_FIXTURE` so the terminal side serves the same seed.

## Divergence classes

Every cell difference is one of three kinds. A genuine defect in the terminal path is a bug to fix. A page-only artifact is the browser's font or CSS, like the known Devanagari clipping in `docs/PREVIEW.md`. A rig mismatch means the two fake hubs served different data, which is a harness bug and has to be fixed before any grid difference means anything.

One normalization is applied before comparing, and it is a page-only artifact by design: the preview folds a spacing mark (a Devanagari vowel sign and friends) into the box of the non-ASCII cell before it so the browser can shape the pair (`hub/scripts/tui-web.ts`), while a real terminal keeps the mark in its own cell. `foldMarks` in `scripts/tui-grid-diff.mjs` applies the same fold to the terminal grid so Indic names do not read as divergences.

## Results

Measured on the compiled binary at `dist/wa`, 2026-12 onward, all under `.release-evidence/`:

- `default`, `empty` and `hostile` at 120x30 en: 0 differing cells on every step.
- `hostile` at 120x30 en with `--list-down 40 --reconnect`: 0 differing cells on all 9 steps, including the scroll, the open and the reconnect.
- `hostile` at 80x24 en with `--list-down 30`: 0 differing cells on all 8 steps.
- `hostile` at 120x30 es: 0 differing cells on every step.

The conclusion the evidence supports: on fixture data the terminal already matches the preview cell for cell. The gap the owner saw is the live archive, not a rendering regression, which is why the live pass below matters.

## Live pass

The live pass cannot run until the device is linked (item 57, waiting on the owner's phone). It needs no preview side: the preview rig serves fixtures only, so live mode captures the terminal grids alone for review.

With the device linked and `wa` pointing at the real hub through the normal isolated environment, run:

```sh
node scripts/tui-grid-diff.mjs --live --out .release-evidence/tui-grid-diff-live
```

`--live` skips `isolatedEnv` on purpose: the pass must read the linked account's hub, so `WA_HUB_ADDR` and `WA_TOKEN` come from the environment untouched. Add `--list-down 40 --reconnect` to exercise scrolling and the reconnect path against real data. Review the `live-<step>.txt` grids by eye; there is nothing to diff against until a live preview exists.
