// Shared test harness for the TUI: the app drawn with createTestApp against a fake hub.

import { createTestApp, type Frame } from "tui"
import { createTui, type TuiController } from "../../src/tui/main.ts"
import { TUI_TOKEN, startFakeHubExt, type FakeHubExt, type FakeHubExtOptions } from "./fake-hub-ext.ts"

export interface Harness {
  hub: FakeHubExt
  controller: TuiController
  app: ReturnType<typeof createTestApp>
  screen(): string[]
  close(): Promise<void>
}

export async function harness(opts: FakeHubExtOptions = {}, columns = 120, rows = 24, locale = "en"): Promise<Harness> {
  const hub = await startFakeHubExt(opts)
  const controller = createTui({ locale, socket: hub.path, token: TUI_TOKEN })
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
    screen: () => app.screen(),
    close: async () => {
      controller.stop()
      await hub.close()
    },
  }
}

/** Waits until the pending hub calls have landed. */
export async function settle(): Promise<void> {
  await new Promise<void>((resolve) => setTimeout(resolve, 120))
}
