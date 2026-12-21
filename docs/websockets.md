# Streamed request bodies and WebSockets on sproutd (B19)

Design note, 2026-10-25. Goal: an app gets a streamed `request.body` and can accept
WebSockets on sproutd as it does on workerd. Until now the frontend buffered every request
body (1 MiB cap) and answered nothing but HTTP.

## What the app sees

- **Request bodies** stream from compatibility date **2026-10-27**, the date that already
  means "request bodies stream" in the runtime (0.28.0) on standalone and platform sprouts.
  sproutd was the one host that did not honour it; it now does, so an app behaves the same on
  every host at the same date. The limit is Cloudflare's: **100 MB** (100 MiB here, as on the
  other hosts), 413 by `Content-Length` before the handler runs; a chunked body that grows past
  it fails the handler's stream and closes the connection. Before 2026-10-27 nothing changes:
  the frontend buffers the body, 1 MiB.
- **WebSockets** from compatibility date **2026-10-30**: `WebSocketPair`, `WebSocket`
  (`accept`, `send`, `close`, `addEventListener`/`on*`, `readyState`), `new Response(null,
  { status: 101, webSocket })` and `response.webSocket`, and for Durable Objects the
  hibernation API (`ctx.acceptWebSocket(ws, tags)`, `getWebSockets(tag)`, `getTags`,
  `setWebSocketAutoResponse`/`getWebSocketAutoResponse`, `WebSocketRequestResponsePair`,
  `serializeAttachment`/`deserializeAttachment`, and the `webSocketMessage`,
  `webSocketClose` and `webSocketError` handlers).
  - A pair whose two ends stay in the worker (a Worker talking to its Durable Object) is
    plain JavaScript in the prelude, so it works on every host, standalone and platform too.
  - A client end returned in a 101 response becomes a real socket only where the host
    carries it: sproutd. Elsewhere the response is a 501 that says so (follow-up below).
  - **Message size: 32 MiB** inbound, Cloudflare's limit since 2025-10-31; a larger message
    closes the socket with 1009. Outbound messages have no cap of their own. In practice
    the app's memory limit (32 MiB by default on sproutd, 128 MB on Cloudflare) bounds
    messages well before that.

## Path of a streamed request body

```
client --HTTP--> frontend (uWS) --IPC frames--> worker bridge --sb_reqbody_*--> prelude ReadableStream
                    ^  pause/resume                 |
                    +------- credit frames ---------+
```

1. Each worker tells the fork server, on its ready pipe, whether its runtime turned
   streaming on (`sb_reqbody_enable`, called at module init from 2026-10-27). The fork
   server passes that with the pid, so the frontend knows before any request reaches the
   worker; no race with the first request, and an app at an older date keeps today's
   buffered path exactly.
2. For a streaming app the frontend sends the request head as soon as the headers are in
   (it still waits for a free slot of the 8), marked "body follows", then body frames
   (`BODY_FRAME`: request id, data / end / failed). Bytes that arrive before the request is
   sent wait in the frontend with the same window as below.
3. The bridge implements the runtime's `sb_reqbody_*` hooks (the weak fallbacks in the
   toolchain stay for every other host): a buffer per body, a parked timer that fires when
   bytes, the end or an error arrive, exactly as the standalone shim does.
4. **Backpressure:** at most **1 MiB** of a body is unread in the worker (the standalone
   shim's high-water mark). The bridge sends a credit frame for each take; while the
   window is full the frontend pauses the client socket. A slow reader therefore holds at
   most 1 MiB per request in the worker and one socket read in the frontend.
5. A body nobody reads by the time the handler answers is dropped (the worker says so; the
   frontend discards the rest). One still being read keeps flowing after the reply, so
   `new Response(request.body)` echoes an upload of any size.
6. Deadlines: body progress counts as progress, so a large upload the handler is reading
   is not killed by the 30 s wall limit or the 2 s CPU budget while bytes keep moving.

## Path of a WebSocket

1. A GET with `Upgrade: websocket` is a normal request to the app (it still takes one of
   the 8 slots until the app answers). The frontend keeps the upgrade's key, protocol and
   extensions.
2. The app answers `101` with a `webSocket`. The prelude opens a host socket for the client
   end (`sb_ws` hook, set by the bridge at init the way `sb_host_note_hook` is) and marks the
   reply `x-sb-websocket: ID`, as B19 marks a streamed reply. Messages the app sent before
   returning wait in the worker and follow the reply.
3. The frontend upgrades the client connection (uWS), passing the protocol the app chose
   (`Sec-WebSocket-Protocol` in its response). Any other answer goes out as plain HTTP; a
   101 to a request that was not an upgrade is a 500.
4. Frames between the frontend and the worker: `WS_FRAME` with the socket id and a kind
   (text, binary, close with code and reason, plus "more" for messages larger than one
   2 MiB IPC frame). Inbound messages reach the server end as `message` events (or
   `webSocketMessage` for a hibernatable one, after the auto-response check).
5. **Backpressure, client to app:** the worker acknowledges each message once its event
   has been dispatched; with more than 1 MiB unacknowledged on a socket the frontend stops
   reading it. **App to client:** an app that sends faster than the frontend takes (a send
   loop) waits in `send()` while more than 2 MiB is queued in the worker, so its memory
   stays bounded. uWS buffers what the client has not read; a client already 8 MiB behind
   when the app sends more is dropped (as a stream is cut off at 8 MiB), and the app sees
   1006. workerd buffers without a limit here; that is the one deliberate difference.
   Frames that do not fit the IPC queue wait in a per-peer queue instead of failing the
   worker.
6. Close: the side that closes sends its code and reason; the other end gets a `close`
   event with them and `wasClean` true. A dropped connection is 1006 with `wasClean` false.
   uWS pings idle sockets (120 s) and closes those that do not answer.

## One process per app, 8 requests at once

A WebSocket is not a request: once upgraded it holds no request slot, so an app can hold
many sockets and still serve 8 requests at once. All of an app's sockets live in its one
worker, which is what a chat room inside one app needs (a broadcast is a loop over the
sockets the app keeps). The CPU budget applies while a message is unacknowledged, so a
handler that spins on a message is still killed.

## Reaping, redeploys and density

- A worker with an open socket (or a body still flowing) is busy: it is never reaped, as an
  open stream is not. Density is unaffected for apps without sockets; an app with an open
  socket is simply an active app, which the density gate already assumes (950 active apps
  per 1,536M; see [bindings.md](bindings.md)). An open socket costs the frontend about one uWS socket plus whatever the
  client has not read.
- A redeploy swaps once in-flight requests and streams are done (as before) and closes open
  sockets with 1012 (service restart): sockets are long-lived, so waiting for them would
  only delay the deploy. A crashed worker closes its sockets with 1011.
- Hibernation proper is from compatibility date **2026-11-01** (below). Before it the API behaves as
  workerd's does but every socket keeps its worker resident.

## Hibernation (compatibility date 2026-11-01)

A Durable Object's hibernatable socket (`ctx.acceptWebSocket`) whose other end is a client socket does
not keep the worker resident. The frontend already holds the connection, so it can let the worker go:

- **Registering.** When the 101 that carries the socket goes out, the prelude marks it hibernatable
  (`sb_ws_hook` op `h`, a WS_FRAME of kind 4 to the frontend) and records its id, tags and attachment, and the
  object's auto-response, in storage scoped to the object (class `__sbws`, so it is not in the object's own
  `storage.list()`), plus an index from socket id to object. `serializeAttachment` and
  `setWebSocketAutoResponse` write through.
- **Idle.** Hibernatable sockets no longer count as open I/O for reaping (`hib_count`), and the prelude's
  parked timer for them (op `z`) is dropped from the worker's timers, which would make the app "background
  work" for another 30 s. A worker with any other open socket, stream or request is reaped as before. Reaping
  keeps the hibernatable client sockets open (`sleep(true)`).
- **Auto-response.** Sent to the frontend (kind 6) and answered there, awake or asleep: a ping does not wake the app.
- **Waking.** A message, or a close, on a hibernated socket is held at the frontend (the 1 MiB window still
  applies) and starts a worker with an internal `websocket` trigger, like a cron or an alarm. The new worker is
  told, before its first request, which hibernatable sockets are open (WS_FRAME kind 7: a list of ids, plus
  those that just closed); each is unclaimed. The trigger's handler parks a restore timer (`R`); an event for an
  unclaimed socket fires it, the prelude takes its id (`N`), looks the object up in the index and constructs it
  (`__sbGetDOInstance`). Constructing an object restores its recorded sockets that the host still holds (`l`)
  *before the constructor runs*, so `ctx.getWebSockets()` in the constructor lists them with tags and
  attachments, as on Cloudflare. The queued events are dispatched through the input gate as
  `webSocketMessage` and `webSocketClose` once the object exists. A recorded socket the host no longer holds is
  dropped from the record.
- **Ids.** Socket ids are random, so a restarted worker never reuses the id of a hibernated socket.
- **Limits.** A redeploy and a crash still close every socket (1012 and 1011). In-memory state of the object
  is lost across a hibernation, as in workerd; what `serializeAttachment` and storage hold survives.
  `test/ws-hibernate.ts` checks all of it.

### Per-object hibernation (compatibility date 2026-11-21, plan 018)

From 2026-11-21 an *object* also leaves memory while its worker stays up: after `do-idle-ms` (default 10 s) with nothing in
flight the prelude evicts it (`docs/bindings.md`, "Durable Object lifecycle"). An object whose only sockets are host-held
hibernatable sockets is evicted like any other, and the sockets stay open at the frontend:

- **Capability.** Op `U` returns 1 when this bridge takes sockets back. Without it (an older bridge) the prelude pins an
  object that holds such a socket, and nothing is faked.
- **Giving a socket back (`g`).** The eviction (one synchronous turn) calls `g` for each hibernatable socket of the
  object, after clearing the socket's parked pump timer. `g` marks the socket unclaimed again and **keeps its event
  queue**. If the queue is not empty the socket goes on the restore list at once and the host fires the restore timer a
  millisecond later (`timer_start`, never from inside the call: the loop constructs objects, and the eviction is one turn).
  An event that arrived between the idle check and the call is therefore delivered to the next instance. The prelude parks
  the restore timer before the first `g` of a worker, so `g` works in a worker no `websocket` trigger woke.
- **Waking.** As above: a message or close for an unclaimed socket fires the restore timer, `N` takes the id, the object
  is constructed (its constructor runs, `getWebSockets()` lists the socket with tags and attachment from storage) and the
  event dispatches as `webSocketMessage` or `webSocketClose`. The auto-response is still answered by the frontend, so a
  ping does not wake an evicted object.
- **At the cap.** If an object's restore cannot get a slot within `do-wait-ms`, the socket is put back (`g`) and tried
  again; after three waits it is closed with 1013 (try again later).
- **The sweep timer (`D`).** The prelude parks one timer for the sweep with a deadline (`D`: id is the delay in ms, the
  cap argument the JS timer). It is dropped from the host's timers like `R` (so it is not background work and an app whose
  objects are all evicted is still reaped on time). The bridge exports the deadline (`sb_do_sweep_due_ns`), and the host arms
  one alarm for it (study 113; repeated 50 ms re-parks, an object that cannot be evicted, wait until 500 ms after the previous sweep), whose quiet collection fires the sweep
  *before* collecting, so what an eviction frees returns to the OS in the same call. The worker's own quiet tick then slows to
  5 s when idle, as in a worker without objects; a host or runtime without the export fires it from the 500 ms tick.
- **Not hibernation:** a plain `accept()` socket, an outbound socket, and a pair whose two ends are both in the worker pin
  their object. `test/ws-hibernate.ts` covers the object cases.

## Outbound WebSockets (compatibility date 2026-11-01)

`new WebSocket(url, protocols)` and `fetch(url, { headers: { Upgrade: "websocket" } })` are in the prelude's
embedded transport (a thread per connection through the egress policy; with sproutd, the frontend's egress
socket), so the worker needs nothing from the frontend, and the loop is woken through the async pipe. See
the runtime changelog; `test/ws-outbound.ts` checks it here. An open outbound socket does not stop the
worker from being reaped, which closes it.

## Not in this step

- `permessage-deflate` (sproutd's uWS is built without zlib) and extra headers on a 101.
- Outbound sockets on the broker transport (the platform and `sproutboat dev`), which the standalone server and sproutd do not use.
