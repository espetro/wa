// The vite bundle's entry for the native build. There is nothing to bundle —
// scriptc compiles TypeScript straight to a native executable — so the bundle
// is a stub whose only job is to give vite a valid input while the wa-native
// plugin runs the real pipeline in its hooks. Its output is discarded.
export {}
