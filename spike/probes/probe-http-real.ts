import { get } from "node:http"
const req = get({ socketPath: "/tmp/probe-http.sock", path: "/" }, (res) => {
  res.setEncoding("utf8")
  let body = ""
  res.on("data", (c: string) => (body += c))
  res.on("end", () => { console.log("STATUS", res.statusCode, "BODY", body); process.exit(0) })
})
req.on("error", (e) => { console.log("err", e.message); process.exit(1) })
req.end()
