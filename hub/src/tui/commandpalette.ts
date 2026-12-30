// The command center's dialog, as a tui primitive.
//
// It is the library's Dialog with two additions: the content part covers the
// whole screen so the pointer reaches it outside the panel, and it hands every
// mouse and wheel event to the caller. Dialog's own slots are fixed, and a
// trapped dialog keeps the pointer away from the app's key handler, so a
// palette that wants clicks and the wheel needs a part that takes them.
// Everything else — the trap, the escape, the caller-drawn panel — works the
// way Dialog's does.

import {
  type Key,
  type PartFunction,
  type RootFunction,
  type RootProps,
  definePrimitive,
} from "tui"

/** The command palette's props: Dialog's title, plus the key and pointer callbacks. */
export interface CommandPaletteProps extends RootProps {
  /** Whether the palette is open; its content is present only then. */
  open: boolean
  /** Drawn in the panel's top edge. */
  title?: string
  /** Called when the palette asks to close. */
  onOpenChange?: (open: boolean) => void
  /** Every key while open, before the palette's own: true when handled. */
  onKey?: (key: Key) => boolean
  /** A mouse or wheel event while open, anywhere on screen: true when handled. */
  onMouse?: (key: Key) => boolean
}

interface CommandPaletteParts {
  Root: RootFunction<null, null, CommandPaletteProps>
  Content: PartFunction<null, null, CommandPaletteProps>
}

const commandPalette = definePrimitive<null, null, CommandPaletteProps, CommandPaletteParts>({
  name: "commandPalette",
  state: () => null,
  api: () => null,
  slots: (slot, Root) => {
    const Content = slot("content", {
      // A dialog: while it's drawn, only parts inside it take keys, and the
      // pointer's events come to its mouse handler anywhere on screen.
      trap: true,
      present: (content) => content.props.open,
      keysFirst: (key, content) => content.props.onKey?.(key) === true,
      keys: (key, content) => {
        if (key.name === "escape") {
          content.props.onOpenChange?.(false)
          return true
        }
        return false
      },
      mouse: (key, content) => content.props.onMouse?.(key) === true,
      wheel: (key, content) => content.props.onMouse?.(key) === true,
      // The body draws the panel and its border itself; the part's rect is
      // the whole screen so the pointer reaches it everywhere.
      decorate: (content) => content.rect,
    })
    return { Root, Content }
  },
})

/** The command palette: `Root` once per frame, `Content` inside it. */
export const CommandPalette = {
  Root: commandPalette.Root,
  Content: commandPalette.Content,
}
