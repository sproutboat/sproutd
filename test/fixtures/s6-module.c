#include "native-host-abi.h"
#include <fcntl.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>
// Trusted fixture for test/storage-s6-smoke.ts (design 029 stage S6): the gate stand-in of gate-module.c plus what the host role's smoke
// needs to see a worker: its pid and a file it writes in its own state directory (the live database file the host role replaces).
//   /pid                one line, "pid N" (the worker's pid, to see it stop on suspend and a new one start on resume)
//   /touch              append 8 bytes to SB_DATA_DIR/d1/main.sqlite: "t SIZE"
//   /slow?ms=N          a request that is in flight for N ms (the worker is busy), then appends to the same file: "s SIZE"
//   /write /read /state as in gate-module.c (a commit counts in sb_commit_seq; the host asks the store for its confirmation)
uint64_t sb_commit_seq, sb_commit_confirmed;
int sb_baseline_v1=1;  // storage S12: this stand-in can "run the baseline pass"; the host refuses capture with the owner lock for a module without it
static SproutHostV1 host;
static int init(const SproutHostV1* hooks) {
  if(!hooks || hooks->version!=1 || hooks->size!=sizeof(*hooks) || !hooks->note)return -1;
  host=*hooks;host.note(host.context,(SproutBytes){"hosted",6});return 0;
}
static void say(SproutReply reply,void* context,int status,const char* body) {
  reply(context,status,NULL,0,(SproutBytes){body,strlen(body)});
}
static long append_file(void) {
  const char* dir=getenv("SB_DATA_DIR");char path[700];snprintf(path,sizeof(path),"%s/d1/main.sqlite",dir?dir:".");
  int fd=open(path,O_WRONLY|O_CREAT|O_APPEND|O_CLOEXEC,0600);if(fd<0)return -1;
  if(write(fd,"WORKER!!",8)!=8){close(fd);return -1;}
  struct stat st;long size=fstat(fd,&st)?-1:(long)st.st_size;close(fd);return size;
}
static int dispatch(const SproutRequest* request,SproutReply reply,void* context) {
  char path[512];size_t n=request->url.length<sizeof(path)-1?request->url.length:sizeof(path)-1;
  memcpy(path,request->url.data,n);path[n]=0;
  const char* p=strstr(path,"://");p=p?strchr(p+3,'/'):path;if(!p)p="/";
  char body[256];
  if(strstr(p,"/pid")){snprintf(body,sizeof(body),"pid %ld",(long)getpid());say(reply,context,200,body);return 0;}
  if(strstr(p,"/touch")){snprintf(body,sizeof(body),"t %ld",append_file());say(reply,context,200,body);return 0;}
  if(strstr(p,"/slow")){
    const char* q=strstr(p,"ms=");long ms=q?atol(q+3):1000;
    usleep((useconds_t)(ms*1000));
    snprintf(body,sizeof(body),"s %ld",append_file());say(reply,context,200,body);return 0;
  }
  if(strstr(p,"/write")){sb_commit_seq++;snprintf(body,sizeof(body),"w %llu",(unsigned long long)sb_commit_seq);say(reply,context,200,body);return 0;}
  if(strstr(p,"/read")){snprintf(body,sizeof(body),"r %llu %llu",(unsigned long long)sb_commit_seq,(unsigned long long)sb_commit_confirmed);say(reply,context,200,body);return 0;}
  if(strstr(p,"/state")){snprintf(body,sizeof(body),"seq=%llu confirmed=%llu",(unsigned long long)sb_commit_seq,(unsigned long long)sb_commit_confirmed);say(reply,context,200,body);return 0;}
  say(reply,context,200,"ok");return 0;
}
static void ws_event(uint32_t id,int kind,uint32_t code,SproutBytes data) {(void)id;(void)kind;(void)code;(void)data;}
static uint32_t features(void) { return 0; }
static void fire(uint32_t id) {(void)id;}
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
