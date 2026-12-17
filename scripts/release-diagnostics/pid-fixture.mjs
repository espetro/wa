// Controlled non-wa process for the pid-validation matrix. Its argv deliberately
// contains `daemon run`; it never loads wa code or opens any socket.

const stop = () => process.exit(0)
process.on("SIGTERM", stop)
process.on("SIGINT", stop)
console.log(JSON.stringify({ pid: process.pid, argv: process.argv.slice(2) }))
setInterval(() => {}, 1000)
