#include "native-host-abi.h"
#include <fcntl.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
#include <unistd.h>
// Trusted fixture for test/trigger-smoke.ts (B22): a stand-in runtime (module-a.so) that
// speaks the host side of the trigger protocol the way the prelude does, without Porffor.
// At init it notes "hosted", its crons (TRIGGER_CRONS in its secrets file, newline as |)
// and "local". Requests:
//   x-sb-trigger: scheduled|due   checked against SB_BROKER_TOKEN; appended to events.log
//                                 in the app's state directory ("due" answers "next -1");
//                                 with TRIGGER_SLOW_MS set, scheduled answers that much later
//   /due?at=MS                    notes "due MS"
//   /bg?ms=N                      starts an N ms one-shot timer (background work) and answers
//                                 at once; the timer appends "bg done" to events.log
//   /headers                      the x-sb-* request headers it saw
//   anything else                 "ok"
static SproutHostV1 host;
static SproutReply slow_reply;static void* slow_context;
static char events[4096];
static void note(const char* text) { host.note(host.context,(SproutBytes){text,strlen(text)}); }
static void event(const char* line) {
  int fd=open(events,O_WRONLY|O_APPEND|O_CREAT|O_CLOEXEC,0600);if(fd<0)return;
  if(write(fd,line,strlen(line))){}if(write(fd,"\n",1)){}close(fd);
}
static int init(const SproutHostV1* hooks) {
  if(!hooks || hooks->version!=1 || hooks->size!=sizeof(*hooks) || !hooks->note)return -1;
  host=*hooks;
  const char* dir=getenv("SB_DATA_DIR");snprintf(events,sizeof(events),"%s/events.log",dir?dir:".");
  note("hosted");
  const char* crons=getenv("TRIGGER_CRONS");
  if(crons && *crons){char list[1024];snprintf(list,sizeof(list),"crons\n%s",crons);for(char* c=list;*c;c++)if(*c=='|')*c='\n';note(list);}
  note("local");
  event("start");
  return 0;
}
static int same(SproutBytes b,const char* s) { return b.length==strlen(s) && !memcmp(b.data,s,b.length); }
static const SproutBytes* header(const SproutRequest* r,const char* name) {
  for(size_t i=0;i<r->header_count;i++)if(same(r->headers[i].name,name))return &r->headers[i].value;
  return NULL;
}
static void answer(SproutReply reply,void* context,int status,const char* body) { reply(context,status,NULL,0,(SproutBytes){body,strlen(body)}); }
static int dispatch(const SproutRequest* request,SproutReply reply,void* context) {
  char path[512];size_t n=request->url.length<sizeof(path)-1?request->url.length:sizeof(path)-1;
  memcpy(path,request->url.data,n);path[n]=0;
  const char* p=strstr(path,"://");p=p?strchr(p+3,'/'):path;if(!p)p="/";
  const SproutBytes* trigger=header(request,"x-sb-trigger");
  if(trigger && !strstr(p,"/headers")) {
    const SproutBytes* token=header(request,"x-sb-token");const char* want=getenv("SB_BROKER_TOKEN");
    if(!want || !*want || !token || !same(*token,want)){answer(reply,context,403,"forbidden");return 0;}
    char line[1024];
    snprintf(line,sizeof(line),"%.*s %ld %.*s",(int)trigger->length,trigger->data,(long)time(NULL),(int)(request->body.length<800?request->body.length:800),request->body.data?request->body.data:"");
    event(line);
    if(same(*trigger,"due"))note("next -1");
    const char* slow=getenv("TRIGGER_SLOW_MS");
    if(same(*trigger,"scheduled") && slow && atoi(slow)>0 && !slow_reply){slow_reply=reply;slow_context=context;host.timer_start(host.context,9,atoi(slow),0);return 0;}
    reply(context,204,NULL,0,(SproutBytes){NULL,0});return 0;
  }
  // A12 (test/token-isolation-smoke.ts): this app's own tokens, and whether a pair is this app's. A real runtime compares a request's header with
  // its own environment the same way, so a request carrying another app's token is refused.
  if(!strcmp(p,"/tokens")){char out[200];const char* b=getenv("SB_BROKER_TOKEN");const char* e=getenv("SB_EDGE_TOKEN");snprintf(out,sizeof(out),"%s %s",b?b:"-",e?e:"-");answer(reply,context,200,out);return 0;}
  if(!strncmp(p,"/check?b=",9)){
    const char* b=getenv("SB_BROKER_TOKEN");const char* e=getenv("SB_EDGE_TOKEN");const char* given=p+9;const char* amp=strstr(given,"&e=");
    size_t bl=amp?(size_t)(amp-given):strlen(given);const char* ev=amp?amp+3:"";
    char out[64];snprintf(out,sizeof(out),"b=%s e=%s",b && *b && strlen(b)==bl && !strncmp(b,given,bl)?"yes":"no",e && *e && !strcmp(e,ev)?"yes":"no");
    answer(reply,context,200,out);return 0;
  }
  if(!strncmp(p,"/due?at=",8)){char text[64];snprintf(text,sizeof(text),"due %s",p+8);note(text);answer(reply,context,200,"noted");return 0;}
  if(!strncmp(p,"/bg?ms=",7)){host.timer_start(host.context,7,atoi(p+7),0);answer(reply,context,200,"bg");return 0;}
  if(!strcmp(p,"/headers")){
    char out[512]="";for(size_t i=0;i<request->header_count;i++)if(request->headers[i].name.length>5 && !memcmp(request->headers[i].name.data,"x-sb-",5)){strncat(out,request->headers[i].name.data,request->headers[i].name.length<64?request->headers[i].name.length:64);strcat(out,";");}
    answer(reply,context,200,out);return 0;
  }
  answer(reply,context,200,"ok");return 0;
}
static void fire(uint32_t id) {
  if(id==7)event("bg done");
  if(id==9 && slow_reply){SproutReply r=slow_reply;slow_reply=NULL;event("slow done");r(slow_context,204,NULL,0,(SproutBytes){NULL,0});}
}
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
