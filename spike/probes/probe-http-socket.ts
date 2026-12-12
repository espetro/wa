import { get } from "node:http"
const req = get({ socketPath: "/tmp/does-not-exist.sock", path: "/" }, (res) => {
  res.resume()
})
req.on("error", (e) => console.log("err", e.message))
req.end()
