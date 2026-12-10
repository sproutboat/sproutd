#include "native-host-abi.h"
#include <errno.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
#include <unistd.h>
// Trusted fixture for test/app-copies-smoke.ts (design 048, copies of a busy app): a stand-in runtime (module-a.so) whose requests are CPU-bound,
// I/O-bound or fatal, and which says which worker process answered. The app's secrets file (NAME=VALUE lines) sets:
//   COPIES_DO   1: the app has used a Durable Object (it notes "do ..."), so it must not have copies
//   COPIES_DO_AFTER  N: after its Nth request a worker notes "do ..." (a Durable Object used LATE, as a deploy that flagged copies wrongly would see it)
//   COPIES_VER  the version every answer carries (header x-version); default v1
// Requests (the answer is "pid=PID", header x-pid):
//   /pid             at once
//   /spin?ms=N       the JavaScript thread is busy for N ms of its own CPU time, then answers: a CPU-bound handler
//   /sleep?ms=N      answers after N ms with no CPU: a handler that waits on a fetch()
//   /crash           runaway recursion: the worker dies on its stack guard page, as an app that recurses forever does (Porffor does not throw RangeError)
//   /abort           abort()
//   /echo            POST: the body comes back
//   /kill?pid=N      kill(N,0): a copy must not reach its sibling ("rc=0" would be a hole; the answer is "rc=-1 errno=E")
//   /counter         a per-process counter (1, 2, 3, ...): module globals are not shared between copies
static SproutHostV1 host;
static char version[32]="v1";
static int do_after=0,served=0;
typedef struct { SproutReply reply; void* context; } Pending;
#define SLOTS 8192
static Pending pending[SLOTS];
static void note(const char* text) { host.note(host.context,(SproutBytes){text,strlen(text)}); }
static int init(const SproutHostV1* hooks) {
  if(!hooks || hooks->version!=1 || hooks->size!=sizeof(*hooks) || !hooks->note)return -1;
  host=*hooks;
  const char* v=getenv("COPIES_VER");if(v && *v)snprintf(version,sizeof(version),"%s",v);
  note("hosted");
  const char* doo=getenv("COPIES_DO");if(doo && *doo=='1')note("do objects_awake=1 objects_pinned=0");
  const char* late=getenv("COPIES_DO_AFTER");if(late && *late)do_after=atoi(late);
  return 0;
}
static void say(SproutReply reply,void* context,int status,const char* body,size_t length) {
  char pid[24];snprintf(pid,sizeof(pid),"%d",(int)getpid());
  SproutHeader h[2]={{{"x-pid",5},{pid,strlen(pid)}},{{"x-version",9},{version,strlen(version)}}};
  reply(context,status,h,2,(SproutBytes){body,length});
}
static void pid_reply(SproutReply reply,void* context) {
  char body[48];int n=snprintf(body,sizeof(body),"pid=%d",(int)getpid());say(reply,context,200,body,(size_t)n);
}
static double cpu_ms(void) { struct timespec t;clock_gettime(CLOCK_THREAD_CPUTIME_ID,&t);return (double)t.tv_sec*1000.0+(double)t.tv_nsec/1e6; }
__attribute__((noinline)) static int recurse(volatile char* up,int depth) {
  volatile char frame[4096];frame[0]=(char)depth;frame[4095]=(char)(up?up[0]:0);
  return recurse(frame,depth+1)+frame[0];
}
static int dispatch(const SproutRequest* request,SproutReply reply,void* context) {
  char path[512];size_t n=request->url.length<sizeof(path)-1?request->url.length:sizeof(path)-1;
  memcpy(path,request->url.data,n);path[n]=0;
  const char* p=strstr(path,"://");p=p?strchr(p+3,'/'):path;if(!p)p="/";
  if(do_after>0 && ++served==do_after)note("do objects_awake=1 objects_pinned=0");
  if(!strncmp(p,"/spin?ms=",9)){
    const double until=cpu_ms()+atoi(p+9);volatile unsigned long x=0;
    while(cpu_ms()<until)for(int i=0;i<2000;i++)x+=(unsigned long)i;
    pid_reply(reply,context);return 0;
  }
  if(!strncmp(p,"/sleep?ms=",10)){
    for(int i=0;i<SLOTS;i++)if(!pending[i].reply){pending[i]=(Pending){reply,context};host.timer_start(host.context,(uint32_t)(16+i),atoi(p+10),0);return 0;}
    say(reply,context,503,"slots",5);return 0;
  }
  if(!strncmp(p,"/kill?pid=",10)){errno=0;int rc=kill((pid_t)atoi(p+10),0);char body[64];int m=snprintf(body,sizeof(body),"rc=%d errno=%d",rc,rc?errno:0);say(reply,context,200,body,(size_t)m);return 0;}
  if(!strcmp(p,"/crash"))return recurse(NULL,0);
  if(!strcmp(p,"/abort"))abort();
  if(!strcmp(p,"/echo")){say(reply,context,200,request->body.data?request->body.data:"",request->body.length);return 0;}
  if(!strcmp(p,"/counter")){static int count=0;char body[48];int m=snprintf(body,sizeof(body),"pid=%d count=%d",(int)getpid(),++count);say(reply,context,200,body,(size_t)m);return 0;}
  pid_reply(reply,context);return 0;
}
static void fire(uint32_t id) {
  if(id>=16 && id<16+SLOTS){Pending* s=&pending[id-16];if(!s->reply)return;SproutReply reply=s->reply;void* context=s->context;s->reply=NULL;pid_reply(reply,context);}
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
