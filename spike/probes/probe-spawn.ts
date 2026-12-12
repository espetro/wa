import { spawnSync } from "node:child_process"
const r = spawnSync("echo", ["hi"], { encoding: "utf8" })
console.log(r.stdout)
