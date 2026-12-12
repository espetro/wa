import { connect } from "node:net"
const sock = connect({ path: "/tmp/does-not-exist.sock" })
sock.on("error", (e) => console.log("err", e.message))
sock.on("data", (chunk: string) => console.log(chunk))
