# The transport

wa speaks one transport on every platform: loopback TCP. There is no unix socket and no socket path.

The daemon binds `127.0.0.1` on a port the operating system picks, and publishes the endpoint in a file. The file is the only source of truth for where the daemon listens: a client reads the file, dials the port and presents the transport token.

## The endpoint file

| What | Path |
|---|---|
| The hub | `$WA_HUB_ADDR`, else `<state dir>/hub.addr` |
| The sidecar | `$WA_SIDECAR_ADDR`, else `<state dir>/sidecar.addr` |

The state dir is `%LOCALAPPDATA%\wa` on Windows, `$XDG_STATE_HOME/wa` elsewhere, else `~/.local/state/wa`.

The file holds three lines:

```
host=127.0.0.1
port=5123
token=<64 hex characters>
```

The token is a secret, so the file is written `0600` inside a `0700` directory. On Windows there are no POSIX modes: the per-user state directory ACL is what keeps the file private, and `chmodSecure` does nothing there rather than pretending.

The file is written to `<path>.tmp` and renamed, so a client never reads half an endpoint.

`WA_SOCKET` and `WA_SIDECAR_SOCKET` are still read as aliases for the two paths. The name is left over from the unix socket days; the value names an endpoint file, not a socket. The explicit names win.

## The handshake

A TCP port has no `0600` mode, so the token is the access control. Every connection presents it as its first line, before any protocol:

```
token <the token>
```

The server answers with one line, `ok` when the token was accepted and `denied` when it was not, and then the NDJSON framing starts. The answer is not part of the framing: a client reads it once and ignores it.

A connection with a missing or wrong token is refused and logged (`refused a connection: ...`). The comparison is constant time.

The hub's NDJSON requests carry their own `auth` field, the per-profile token the daemon checks against its token store. That is a different thing from the transport token: the transport token opens the connection, the profile token says who is speaking.

## Ports

The daemon binds port `0` and publishes the port it got. A failed bind is retried a bounded number of times (five) and each failure is logged before the daemon gives up.

Two daemons never share an endpoint: a published endpoint that still answers is refused, the same way a live unix socket was refused. A stale endpoint file of a dead daemon is removed and replaced.

Because the port is chosen by the operating system, another process cannot take it over by accident, and because the token is checked on every connection, a client that reaches a port that is not wa is told so instead of talking to a stranger.

## The states of an endpoint

`wa daemon status`, `wa sidecar status` and `wa doctor` name the state they find, because the repairs differ:

| State | What it means | Repair |
|---|---|---|
| `no-endpoint-published` | No endpoint file. The daemon never published one. | `wa daemon start` |
| `unreadable` | The file is there but cannot be used. | `wa doctor` |
| `published-nothing-answering` | The file names a port and nothing answers on it. | `wa daemon stop && wa daemon start` |
| `transport-token-refused` | Something answers and it refuses the token: the port is not wa. | `wa daemon stop && wa daemon start` |
| `answering` | The endpoint answers and accepts the token. | nothing |

Every client error names the path it looked at and the command that repairs the state. A bare `connection refused` is not an answer a user can act on.

The probe that names these states is `probeEndpoint(path)` in `hub/src/hubaddr.ts`; it returns an `EndpointState` with a `kind`, the `path` it read, the published `addr` and a `detail`. `describeEndpointState(state)` and `endpointRepairCommand(state)` turn it into a line and a command.

## The clients

Every client reads the published endpoint: the CLI, the MCP server, the TUI, the sidecar adapter and `wa doctor`. The endpoint file is read again on every connect, because the daemon publishes a new port when it restarts.

## The sidecar

The sidecar speaks the same transport on every platform. It binds `127.0.0.1`, publishes `host`, `port` and `token` in `sidecar.addr`, answers the handshake with `ok` or `denied`, and requires the transport token in the `auth` field of every request as well.

The sidecar answers a `shutdown` request. That is how the hub stops it: a signal is not deliverable on every platform, a request is.

## The sidecar is a process wa has to own

The sidecar wa spawns is recorded in `<state dir>/sidecar.pid`, 0600, and the file is removed when that sidecar exits. The pid file is what makes `wa sidecar stop` and `wa sidecar restart` possible without ever signalling a process wa did not start.

A pid is only ours when its command line says so: the binary has to be `wa-sidecar`, the command has to be `serve`, and the endpoint file in the command line has to be ours. A pid that was recycled by the operating system, a sidecar of another installation, and a process of another tool all fail that check, and nothing is signalled. When the endpoint answers but the process on it is not ours, `wa sidecar stop` says so and leaves it alone.

The sidecar is asked to stop over its own transport first, because a signal does not reach a Go process on Windows. The signal is the fallback, and only after the identity check passed.

The hub owns the sidecar's lifetime: when the sidecar is gone, the daemon starts one again. The sidecar publishes a new port when it restarts, and every client reads the endpoint file again on every connect, so the daemon follows it to the new port. `wa sidecar stop` therefore only lasts while the hub is stopped.

## The states of a sidecar

The status reply names the sidecar state, because the repairs differ:

| State | What it means | Repair |
|---|---|---|
| `connected` | The sidecar answers and WhatsApp is connected. | nothing |
| `up` | The sidecar answers but WhatsApp is not connected. | `wa sidecar restart` |
| `unreachable` | The sidecar does not answer on its published endpoint. | `wa sidecar restart` |

The reply carries a `reason` and an `action` next to the state. A sidecar that answers but is not linked is a different problem again, and the surfaces that can see the linked state say so with the `paired` field.

## The linked state and the session store

The session database holds the device keys. It is created 0600 inside a 0700 directory, and the process runs with a private umask so the SQLite siblings (`-wal`, `-shm`) are private as well.

`wa-sidecar linked` reads the session store and says whether it holds a linked device. It never talks to WhatsApp, so it is safe to run right after a pairing and it works with no network at all.

