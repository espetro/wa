// The posix path functions the TUI and tui's non-CLI code reach for.

export function join(...parts: string[]): string {
  return normalize(parts.filter(Boolean).join("/"))
}
export function normalize(p: string): string {
  const abs = p.startsWith("/")
  const out: string[] = []
  for (const seg of p.split("/")) {
    if (!seg || seg === ".") continue
    if (seg === "..") out.pop()
    else out.push(seg)
  }
  return (abs ? "/" : "") + out.join("/")
}
export const resolve = (...parts: string[]): string => join("/", ...parts)
export const dirname = (p: string): string => p.slice(0, Math.max(0, p.lastIndexOf("/"))) || "/"
export const basename = (p: string): string => p.slice(p.lastIndexOf("/") + 1)
export const relative = (_from: string, to: string): string => to
