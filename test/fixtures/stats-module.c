#include "native-host-abi.h"
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
// Trusted fixture for test/stats-smoke.ts (plan 019): a stand-in runtime (module-a.so) that answers by path, so the counters can be
// checked against a known load without Porffor.
//   /ok 200   /missing 404   /teapot 418
//   /boom      the runtime's untyped 500 "Internal Server Error" (what an uncaught exception looks like to the frontend)
//   /spin      loops forever: the worker is killed for CPU (exceededCpu)
//   /hang      never answers: the worker is killed at the wall limit (exceededWallTime)
//   /due?at=MS notes "due MS", so the frontend delivers a `due` trigger (x-sb-trigger), which answers 204
static SproutHostV1 host;
static void note(const char* text) { host.note(host.context,(SproutBytes){text,strlen(text)}); }
static int init(const SproutHostV1* hooks) {
  if(!hooks || hooks->version!=1 || hooks->size!=sizeof(*hooks) || !hooks->note)return -1;
  host=*hooks;note("hosted");note("local");return 0;
}
static int same(SproutBytes b,const char* s) { return b.length==strlen(s) && !memcmp(b.data,s,b.length); }
static void answer(SproutReply reply,void* context,int status,const char* body) { reply(context,status,NULL,0,(SproutBytes){body,strlen(body)}); }
static int dispatch(const SproutRequest* request,SproutReply reply,void* context) {
  char path[512];size_t n=request->url.length<sizeof(path)-1?request->url.length:sizeof(path)-1;
  memcpy(path,request->url.data,n);path[n]=0;
  const char* p=strstr(path,"://");p=p?strchr(p+3,'/'):path;if(!p)p="/";
  for(size_t i=0;i<request->header_count;i++)if(same(request->headers[i].name,"x-sb-trigger")){
    if(same(request->headers[i].value,"due"))note("next -1");
    reply(context,204,NULL,0,(SproutBytes){NULL,0});return 0;
  }
  if(!strncmp(p,"/due?at=",8)){char text[64];snprintf(text,sizeof(text),"due %s",p+8);note(text);answer(reply,context,200,"noted");return 0;}
  if(!strcmp(p,"/missing")){answer(reply,context,404,"not found");return 0;}
  if(!strcmp(p,"/teapot")){answer(reply,context,418,"teapot");return 0;}
  if(!strcmp(p,"/boom")){answer(reply,context,500,"Internal Server Error");return 0;}
  if(!strcmp(p,"/spin")){volatile unsigned long x=0;for(;;)x++;}
  if(!strcmp(p,"/hang"))return 0;
  answer(reply,context,200,"ok");return 0;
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
