// Browser stand-in for node:fs (and the other fs-ish modules tui's CLI files import, which the
// preview never calls). Reads fail like a missing file; writes are no-ops.

function missing(): never {
  const err = new Error("ENOENT: no filesystem in the browser preview") as Error & { code: string }
  err.code = "ENOENT"
  throw err
}
const noop = (): void => {}
const reject = (): Promise<never> => Promise.reject(Object.assign(new Error("ENOENT"), { code: "ENOENT" }))

export const writeSync = noop
export const readFileSync = missing
export const existsSync = (): boolean => false
export const chmodSync = noop
export const mkdirSync = noop
export const readdirSync = (): string[] => []
export const statSync = missing
export const unlinkSync = noop
export const rmSync = noop
export const cp = reject
export const readFile = reject
export const readdir = reject
export const writeFile = reject
export const mkdir = reject
export const mkdtemp = reject
export const rm = reject
export const spawn = missing
