import { defineConfig } from "vite"

// Browser bundle for the e2e rig: app.ts -> dist/app.js (+ css/wasm assets).
export default defineConfig({
  root: import.meta.dirname,
  build: {
    outDir: "dist",
    emptyOutDir: true,
    lib: {
      entry: "app.ts",
      formats: ["es"],
      fileName: () => "app.js",
    },
    rollupOptions: {
      output: {
        assetFileNames: "assets/[name][extname]",
      },
    },
  },
})
