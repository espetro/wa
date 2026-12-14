import { fileURLToPath } from "node:url"
import { defineConfig } from "vite"

const shim = (name: string) => fileURLToPath(new URL(`./shims/${name}.ts`, import.meta.url))

// The TUI source runs unchanged in a worker; the few node: modules it touches are replaced by
// browser shims. `node:net` becomes a WebSocket to the preview server's read-only bridge.
export default defineConfig({
  root: fileURLToPath(new URL(".", import.meta.url)),
  esbuild: { jsx: "automatic" },
  resolve: {
    alias: {
      "node:net": shim("net"),
      "node:fs/promises": shim("fs"),
      "node:fs": shim("fs"),
      "node:os": shim("os"),
      "node:path": shim("path"),
      "node:url": shim("url"),
      "node:child_process": shim("fs"),
    },
  },
  worker: { format: "es" },
  build: { outDir: "dist", emptyOutDir: true, target: "es2022" },
  server: { fs: { allow: [fileURLToPath(new URL("..", import.meta.url))] } },
})
