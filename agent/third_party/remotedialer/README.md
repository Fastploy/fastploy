# remotedialer v0.6.2, with two changes

A copy of the library's non-test sources at v0.6.2 (Apache License 2.0, `LICENSE`), which `agent/go.mod` uses in
place of the published module through a `replace` directive.

**A bounded read buffer** (`readbuffer.go`). Upstream asks a connection's peer to pause once 2 MiB sit unread, and only logs
when a peer keeps sending. Here a connection whose peer sends past `MaxUnread` (16 MiB unread) is closed with
`ErrUnreadLimit`, so an Agent that ignores the pause cannot grow the gateway's memory without bound. A peer that
honours the pause stays far below it. `agent/internal/gateway/unread_limit_test.go` holds the gateway to it.

**A sender** (`sender.go`, with the calls to it in `wsconn.go`, `connection.go` and `session.go`). Upstream writes each
message under a lock, as fast as the socket takes it, so on a slow link a pong, a ping, a dial or a terminal's key
waits behind every byte the sockets and proxies on the way hold, which can be tens of seconds. Here one goroutine
writes for the session:

- Control messages go before data, and queueing one never blocks the session's reader.
- Each stream holds one frame of at most 16 KiB in the queue, and the streams take turns.
- At most what the link drains in half a second is under way, between 64 KiB and 4 MiB. A ping after the data tells
  when it arrived: a WebSocket's peer answers every ping, in order, once it read everything before it. So the wire
  format is upstream's, and a peer that runs upstream's code is paced just as well.

`agent/internal/gateway/slow_link_test.go` and `sender_test.go` hold it to this.

`node tools/remotedialer-drift.mjs` checks that every other file is still upstream's, byte for byte. Drop this copy, and
the `replace`, once a published release does both itself.
