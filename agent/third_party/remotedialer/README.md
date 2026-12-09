# remotedialer v0.6.2, with one change

A copy of the library's non-test sources at v0.6.2 (Apache License 2.0, `LICENSE`), which `agent/go.mod` uses in
place of the published module through a `replace` directive.

The one change is in `readbuffer.go`: upstream asks a connection's peer to pause once 2 MiB sit unread, and only logs
when a peer keeps sending. Here a connection whose peer sends past `MaxUnread` (16 MiB unread) is closed with
`ErrUnreadLimit`, so an Agent that ignores the pause cannot grow the gateway's memory without bound. A peer that
honours the pause stays far below it. `agent/internal/gateway/unread_limit_test.go` holds the gateway to it.

`node tools/remotedialer-drift.mjs` checks that every other file is still upstream's, byte for byte. Drop this copy, and
the `replace`, once a published release bounds the buffer itself.
