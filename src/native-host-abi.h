#ifndef SPROUT_NATIVE_HOST_ABI_H
#define SPROUT_NATIVE_HOST_ABI_H
#include <stddef.h>
#include <stdint.h>
// Experimental, trusted compiler output only. This ABI is not an isolation boundary.
typedef struct { const char* data; size_t length; } SproutBytes;
typedef struct { SproutBytes name, value; } SproutHeader;
typedef struct {
  SproutBytes method, url, body;
  const SproutHeader* headers;
  size_t header_count;
} SproutRequest;
typedef void (*SproutReply)(void*, int, const SproutHeader*, size_t, SproutBytes);
typedef struct {
  uint32_t version, size;
  void* context;
  void (*timer_start)(void*, uint32_t, int, int);
  void (*timer_clear)(void*, uint32_t);
  // B19: a streamed response body, by the id the prelude put in its x-sb-stream header.
  // stream_write copies the bytes and returns 0, or -1 once the client is gone.
  int (*stream_write)(void*, uint32_t, SproutBytes);
  void (*stream_end)(void*, uint32_t);
  // B22: a short text note from the runtime to the host (what to wake the app for: its
  // crons, when queued messages and alarms fall due). The bytes are borrowed for the call.
  void (*note)(void*, SproutBytes);
  // B19, streamed request bodies: the app took CONSUMED bytes of request ID's body, or is done
  // with it (closed: read to the end, cancelled, or never read before the reply).
  void (*body_credit)(void*, uint32_t id, size_t consumed, int closed);
  // B19, WebSockets: a message (0 text, 1 binary) or a close (2, with code) the app sends on
  // socket ID. Returns 0, or -1 once the socket is gone. The bytes are borrowed for the call.
  int (*ws_send)(void*, uint32_t id, int kind, uint32_t code, SproutBytes);
  // The app has dispatched BYTES of what socket ID received.
  void (*ws_ack)(void*, uint32_t id, size_t bytes);
} SproutHostV1;
typedef struct {
  uint32_t version, size;
  int (*init)(const SproutHostV1*);
  int (*dispatch)(const SproutRequest*, SproutReply, void*);
  void (*fire_timer)(uint32_t);
  void (*collect_quiet)(void);
  // Async I/O (B18): a readable fd means finished outbound requests; call io_ready.
  // -1 when the runtime has none.
  int (*io_fd)(void);
  void (*io_ready)(void);
  // B19, called once after init: SPROUT_FEATURE_* bits. Null in modules that have none.
  uint32_t (*features)(void);
  // A streamed request body (SPROUT_FEATURE_REQUEST_BODIES): kind 3 makes ID the body of the
  // next dispatch; then 0 data, 1 end, 2 failed (the client went away or sent too much).
  void (*body_event)(uint32_t id, int kind, SproutBytes);
  // What the client sent on socket ID: 0 text, 1 binary, 2 close (code), 3 connection lost.
  void (*ws_event)(uint32_t id, int kind, uint32_t code, SproutBytes);
} SproutModuleV1;
#define SPROUT_FEATURE_REQUEST_BODIES 1u
#define SPROUT_FEATURE_WEBSOCKETS 2u
// The runtime answers R2 transfer tickets (/__sb/r2/transfer/BUCKET/TOKEN) itself and reads a PUT's body streamed,
// whatever the app's compatibility date. A streamed response's flow control also uses the body_event channel: kind
// 4 for a stream id, with the bytes the client's connection took (4 bytes, little-endian), and kind 5 when the
// client went away.
#define SPROUT_FEATURE_R2_TRANSFER 4u
// Batch-linked template diagnostic. No app initialization may run in prepare.
typedef struct {
  uint32_t version, size, app_count;
  int (*prepare)(void);
} SproutTemplateV1;
#ifdef __cplusplus
extern "C" {
#endif
const SproutModuleV1* sprout_module_v1(void);
#ifdef __cplusplus
}
#endif
#endif
