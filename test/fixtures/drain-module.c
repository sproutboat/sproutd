#include "native-host-abi.h"
#include <fcntl.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
#include <unistd.h>
// Trusted fixture for test/deploy-drain-smoke.ts (design 023): a stand-in runtime (module-a.so) with the behaviours a redeploy has
// to survive, controlled by the app's secrets file (NAME=VALUE lines) and the request path. It speaks the host side of the
// prelude's protocols (triggers, notes, WebSockets) without Porffor.
//   DRAIN_VERSION   the version every answer carries (header x-version and the body); default v1
//   DRAIN_BAD       throw: the handler throws (the runtime's untyped 500); crash: the worker aborts on a request;
//                   init: the module's init fails, so the deploy is refused
//   DRAIN_LOCAL     1: the app consumes queues or alarms (it notes "local"), so it owns storage
//   DRAIN_DO        1: the app has used a Durable Object (it notes "do ...")
//   DRAIN_CRON_MS   how long a scheduled run takes (TRIGGER_CRONS names the crons: expressions separated by |)
//   DRAIN_DUE_MS    how long a queue delivery ("due") takes
// Requests:
//   /fast           the version, at once
//   /slow?ms=N      the version after N ms
//   /bg?ms=N        answers at once and starts an N ms timer, background work: it appends "bg done VERSION" to events.log
//   /due?at=MS      notes "due MS": the host delivers a queue delivery then
//   /ws             a WebSocket upgrade; every message is echoed
//   /missing        404
//   anything else   the version
// events.log (in the app's state directory): "start VERSION", "scheduled start|end VERSION", "due start|end VERSION", "bg done VERSION".
static SproutHostV1 host;
static char events[4096];
static char version[32]="v1";
static const char* bad="";
static unsigned next_socket=1;
typedef struct { SproutReply reply; void* context; int kind; } Pending;  // kind 0 slow request, 1 scheduled, 2 due
#define SLOTS 8192
static Pending pending[SLOTS];
#define TIMER_BG 1
#define TIMER_SLOT 16
static void note(const char* text) { host.note(host.context,(SproutBytes){text,strlen(text)}); }
static void event(const char* line) {
  int fd=open(events,O_WRONLY|O_APPEND|O_CREAT|O_CLOEXEC,0600);if(fd<0)return;
  char text[160];int n=snprintf(text,sizeof(text),"%s %s\n",line,version);if(write(fd,text,(size_t)n)){}close(fd);
}
static int init(const SproutHostV1* hooks) {
  if(!hooks || hooks->version!=1 || hooks->size!=sizeof(*hooks) || !hooks->note)return -1;
  host=*hooks;
  const char* v=getenv("DRAIN_VERSION");if(v && *v)snprintf(version,sizeof(version),"%s",v);
  const char* b=getenv("DRAIN_BAD");if(b)bad=b;
  if(!strcmp(bad,"init"))return -1;
  const char* dir=getenv("SB_DATA_DIR");snprintf(events,sizeof(events),"%s/events.log",dir?dir:".");
  note("hosted");
  const char* crons=getenv("TRIGGER_CRONS");
  if(crons && *crons){char list[1024];snprintf(list,sizeof(list),"crons\n%s",crons);for(char* c=list;*c;c++)if(*c=='|')*c='\n';note(list);}
  const char* local=getenv("DRAIN_LOCAL");if(local && *local=='1')note("local");
  const char* doo=getenv("DRAIN_DO");if(doo && *doo=='1')note("do objects_awake=1 objects_pinned=0");
  event("start");
  return 0;
}
static int same(SproutBytes b,const char* s) { return b.length==strlen(s) && !memcmp(b.data,s,b.length); }
static const SproutBytes* header(const SproutRequest* r,const char* name) {
  for(size_t i=0;i<r->header_count;i++)if(same(r->headers[i].name,name))return &r->headers[i].value;
  return NULL;
}
static void say(SproutReply reply,void* context,int status,const char* body) {
  SproutHeader h={{"x-version",9},{version,strlen(version)}};
  reply(context,status,&h,1,(SproutBytes){body,strlen(body)});
}
static int slot(SproutReply reply,void* context,int kind) {
  for(int i=0;i<SLOTS;i++)if(!pending[i].reply){pending[i]=(Pending){reply,context,kind};return i;}
  return -1;
}
static int dispatch(const SproutRequest* request,SproutReply reply,void* context) {
  char path[512];size_t n=request->url.length<sizeof(path)-1?request->url.length:sizeof(path)-1;
  memcpy(path,request->url.data,n);path[n]=0;
  const char* p=strstr(path,"://");p=p?strchr(p+3,'/'):path;if(!p)p="/";
  const SproutBytes* trigger=header(request,"x-sb-trigger");
  if(trigger) {
    const SproutBytes* token=header(request,"x-sb-token");const char* want=getenv("SB_BROKER_TOKEN");
    if(!want || !*want || !token || !same(*token,want)){say(reply,context,403,"forbidden");return 0;}
    const char* key=same(*trigger,"scheduled")?"DRAIN_CRON_MS":same(*trigger,"due")?"DRAIN_DUE_MS":NULL;
    const char* ms=key?getenv(key):NULL;
    event(same(*trigger,"scheduled")?"scheduled start":same(*trigger,"due")?"due start":"trigger start");
    if(same(*trigger,"due") && !(ms && atoi(ms)>0))note("next -1");
    if(ms && atoi(ms)>0){
      int i=slot(reply,context,same(*trigger,"scheduled")?1:2);
      if(i>=0){host.timer_start(host.context,TIMER_SLOT+(uint32_t)i,atoi(ms),0);return 0;}
    }
    reply(context,204,NULL,0,(SproutBytes){NULL,0});return 0;
  }
  if(!strcmp(bad,"crash"))abort();
  if(!strcmp(bad,"throw")){reply(context,500,NULL,0,(SproutBytes){"Internal Server Error",21});return 0;}
  if(!strncmp(p,"/slow?ms=",9)){
    int i=slot(reply,context,0);
    if(i<0){say(reply,context,503,"slots");return 0;}
    host.timer_start(host.context,TIMER_SLOT+(uint32_t)i,atoi(p+9),0);return 0;
  }
  if(!strncmp(p,"/bg?ms=",7)){host.timer_start(host.context,TIMER_BG,atoi(p+7),0);say(reply,context,200,"bg");return 0;}
  if(!strncmp(p,"/due?at=",8)){char text[64];snprintf(text,sizeof(text),"due %s",p+8);note(text);say(reply,context,200,"noted");return 0;}
  if(!strcmp(p,"/ws")){
    char id[16];snprintf(id,sizeof(id),"%u",next_socket++);
    SproutHeader h[2]={{{"x-sb-websocket",14},{id,strlen(id)}},{{"x-version",9},{version,strlen(version)}}};
    reply(context,101,h,2,(SproutBytes){NULL,0});return 0;
  }
  if(!strcmp(p,"/missing")){say(reply,context,404,"not found");return 0;}
  say(reply,context,200,version);return 0;
}
static void fire(uint32_t id) {
  if(id==TIMER_BG){event("bg done");return;}
  if(id>=TIMER_SLOT && id<TIMER_SLOT+SLOTS){
    Pending* s=&pending[id-TIMER_SLOT];if(!s->reply)return;
    SproutReply reply=s->reply;void* context=s->context;int kind=s->kind;s->reply=NULL;
    if(kind==1){event("scheduled end");reply(context,204,NULL,0,(SproutBytes){NULL,0});}
    else if(kind==2){event("due end");note("next -1");reply(context,204,NULL,0,(SproutBytes){NULL,0});}
    else say(reply,context,200,version);
  }
}
static void ws_event(uint32_t id,int kind,uint32_t code,SproutBytes data) {
  (void)code;
  if(kind==0 || kind==1){host.ws_send(host.context,id,kind,0,data);host.ws_ack(host.context,id,data.length);}
}
static uint32_t features(void) { return SPROUT_FEATURE_WEBSOCKETS; }
static void quiet(void) {}
static int io_fd(void) { return -1; }
static void io_ready(void) {}
static int prepare(void) { return 0; }
const SproutModuleV1* sprout_module_v1(void) {
  static const SproutModuleV1 api={1,sizeof(api),init,dispatch,fire,quiet,io_fd,io_ready,features,NULL,ws_event};return &api;
}
const SproutTemplateV1* sprout_template_v1(void) {
  static const SproutTemplateV1 api={1,sizeof(api),1,prepare};return &api;
}
