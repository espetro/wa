// Shared test harness for the TUI: the app drawn with createTestApp against a fake hub.

import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createTestApp, type Frame } from "tui"
import { createTui, type RunTuiOptions, type TuiController } from "../../src/tui/main.ts"
import { TUI_TOKEN, startFakeHubExt, type FakeHubExt, type FakeHubExtOptions } from "./fake-hub-ext.ts"

export interface Harness {
  hub: FakeHubExt
  controller: TuiController
  app: ReturnType<typeof createTestApp>
  /** The temp dir the harness owns: the MRU file and any config file live here. */
  dir: string
  screen(): string[]
  close(): Promise<void>
}

export async function harness(
  opts: FakeHubExtOptions = {},
  columns = 120,
  rows = 24,
  locale = "en",
  tui: Partial<RunTuiOptions> = {},
): Promise<Harness> {
  const hub = await startFakeHubExt(opts)
  const dir = mkdtempSync(join(tmpdir(), "wa-tui-"))
  const controller = createTui({
    ...(locale === "" ? {} : { locale }),
    socket: hub.path,
    token: TUI_TOKEN,
    mruPath: join(dir, "tui-mru.json"),
    ...tui,
  })
  const app = createTestApp({
    columns,
    rows,
    mouse: { motion: false },
    surfaces: false,
    view: (frame: Frame) => controller.view(frame),
    keys: (key) => controller.keys(key, () => {}),
  })
  await controller.start()
  app.settle()
  return {
    hub,
    controller,
    app,
    dir,
    screen: () => app.screen(),
    close: async () => {
      controller.stop()
      await hub.close()
      rmSync(dir, { recursive: true, force: true })
    },
  }
}

/** Waits until the pending hub calls have landed. */
export async function settle(): Promise<void> {
  await new Promise<void>((resolve) => setTimeout(resolve, 120))
}

/** Runs a command-center command: ctrl+k, type the query, enter. */
export async function palette(h: Harness, query: string): Promise<void> {
  h.app.press("ctrl+k")
  h.app.settle()
  h.app.type(query)
  h.app.settle()
  h.app.press("enter")
  await settle()
  h.app.settle()
}
