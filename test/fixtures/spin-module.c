#include "native-host-abi.h"
#include <errno.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
// Trusted fixture for test/spin-smoke.ts: a stand-in runtime (module-a.so) whose handler, or whose init, never returns, as `for(;;){}` in an
// app's fetch handler or at its top level does. The worker is then not in its event loop and never reads the end-of-file the frontend gives
// it when it retires the worker: only a signal ends it.
//   /spin           the handler loops forever (busy)
//   /fast, others   "ok" at once
// An app whose state directory name contains "spininit" loops forever in init, before the worker reports ready; one containing "slowinit" sleeps 7 s
// there (no CPU: what an init starved by memory.high throttling looks like from outside) and then reports ready.
static int init(const SproutHostV1* hooks) {
  if(!hooks || hooks->version!=1 || hooks->size!=sizeof(*hooks))return -1;
  const char* dir=getenv("SB_DATA_DIR");
  if(dir && strstr(dir,"spininit")){volatile unsigned long n=0;for(;;)n++;}
  if(dir && strstr(dir,"slowinit")){struct timespec t={7,0};while(nanosleep(&t,&t)&&errno==EINTR){}}
  return 0;
}
static int dispatch(const SproutRequest* request,SproutReply reply,void* context) {
  char path[512];size_t len=request->url.length<sizeof(path)-1?request->url.length:sizeof(path)-1;memcpy(path,request->url.data,len);path[len]=0;
  const char* p=strstr(path,"://");p=p?strchr(p+3,'/'):path;  // the URL is absolute
  if(p && !strncmp(p,"/spin",5)){volatile unsigned long n=0;for(;;)n++;}
  reply(context,200,NULL,0,(SproutBytes){"ok",2});return 0;
}
static void fire(uint32_t id) { (void)id; }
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
