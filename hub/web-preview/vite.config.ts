import { fileURLToPath } from "node:url"
import { defineConfig } from "vite"
import { hubBridge } from "./vite-plugin-hub.ts"

const shim = (name: string) => fileURLToPath(new URL(`./shims/${name}.ts`, import.meta.url))

// The TUI source runs unchanged in a worker; the few node: modules it touches are replaced by
// browser shims. `node:net` becomes a WebSocket to the read-only /hub bridge (vite-plugin-hub.ts), served by Vite itself.
const HOST = "127.0.0.1"
const PORT = Number(process.env.WA_PREVIEW_PORT ?? 5273)

export default defineConfig({
  root: fileURLToPath(new URL(".", import.meta.url)),
  plugins: [hubBridge()],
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
  server: { host: HOST, port: PORT, strictPort: true, hmr: false, fs: { allow: [fileURLToPath(new URL("..", import.meta.url))] } },
  preview: { host: HOST, port: PORT, strictPort: true },
})
