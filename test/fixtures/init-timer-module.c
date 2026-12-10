#include "native-host-abi.h"
#include <stdio.h>
#include <string.h>
// Trusted fixture for test/init-timer-smoke.ts: a stand-in runtime (module-a.so) whose
// init starts a timer, as a compiled app's top-level setInterval does (the prelude's
// cron, queue and alarm triggers). The host used to report that timer on the request
// socket before attaching it and aborted the worker ("IPC write failed"). Every request
// answers with how many times the timer has fired.
static SproutHostV1 host;
static unsigned fired;
static int init(const SproutHostV1* hooks) {
  if(!hooks || hooks->version!=1 || hooks->size!=sizeof(*hooks))return -1;
  host=*hooks;host.timer_start(host.context,1,1,0);return 0;
}
static int dispatch(const SproutRequest* request,SproutReply reply,void* context) {
  (void)request;char body[32];int n=snprintf(body,sizeof(body),"fired=%u",fired);
  reply(context,200,NULL,0,(SproutBytes){body,(size_t)n});return 0;
}
static void fire(uint32_t id) { if(id==1)fired++; }
static void quiet(void) {}
static int io_fd(void) { return -1; }
static void io_ready(void) {}
static int prepare(void) { return 0; }
const SproutModuleV1* sprout_module_v1(void) {
  static const SproutModuleV1 api={1,sizeof(api),init,dispatch,fire,quiet,io_fd,io_ready};return &api;
}
const SproutTemplateV1* sprout_template_v1(void) {
  static const SproutTemplateV1 api={1,sizeof(api),1,prepare};return &api;
}
