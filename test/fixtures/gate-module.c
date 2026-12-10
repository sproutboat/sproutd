#include "native-host-abi.h"
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <errno.h>
#include <poll.h>
#include <sys/socket.h>
#include <unistd.h>
#include <time.h>
// Trusted fixture for test/storage-s3-smoke.ts (design 029 stage S3): a stand-in runtime with the two words the real runtime exports
// (sb_commit_seq: commits made; sb_commit_confirmed: what the host has had confirmed), so the host's acknowledgement gate can be driven
// without Porffor or a store. It makes no real commits: /write only counts one.
//   /write              one more commit; the reply says the position ("w N")
//   /write-unconfirmed  a commit made under allowUnconfirmed: the counter does not move ("u N")
//   /read               no commit ("r SEQ CONFIRMED")
//   /state              "seq=N confirmed=M"
//   /commit-later       replies at once, and 100 ms later makes a commit and asks for its confirmation by a note (no frame carries it)
//   /ask                the runtime's own request for a confirmation (the note "gate N"), as before an outgoing call or in sync()
// What a hostile worker could do to the gate (test/storage-s3-smoke.ts, G1 to G3): raw frames on the frame socket (fd 3), stamped as it pleases.
//   /gate-flood?n=N&kb=K&pos=P&step=S&first=F   (F > 0: one frame stamped F first) then N stream frames of K KiB, the i-th stamped P + i*S, and the reply "flooded"
//   /gate-short         a raw frame for the request's own id that stops after its status and header count (12 bytes: the position it is read as is 200)
//   /gate-ghost?pos=P   a raw reply frame for a request id the host never sent, stamped P (valid in shape: it is refused only when it is released)
//   /bad-header         a commit, and a reply whose header value holds a CR LF
//   /ws                 a WebSocket; a text message "w" counts a commit and is echoed, any other is echoed as it is
// FD-1 (test/not-owner-smoke.ts):
//   /sb-spoof           a 503 carrying the host's and the edge's own headers (sb-not-owner, sb-draining, sb-hops, Sb-Forwarded, sb-edge-refused) and x-kept: the host drops the sb- ones
//   /arm-due?ms=N       the note "due T" (T = now + N ms, epoch milliseconds): the host delivers the internal `due` trigger then
//   /dues               how many `due` triggers this worker ran ("dues N"); the trigger itself is /cdn-cgi/handler/due
uint64_t sb_commit_seq, sb_commit_confirmed;
// Storage S12: the real runtime exports this when it can run the baseline pass; the host refuses capture (owner lock on) for a module without it.
// test/fixtures/gate-module-nobase.c builds this file without it.
#ifndef NO_BASELINE
int sb_baseline_v1=1;
#endif
//   /baseline           one more commit (the baselines the pass counted) and the note "baseline N": the worker waits for N to be confirmed, then writes the marker
//   /baseline0          the note "baseline 0": nothing to confirm, the marker at once
static SproutHostV1 host;
static unsigned dues;
static void put32(unsigned char* p,uint32_t v){memcpy(p,&v,4);}
static void send_all(const unsigned char* p,size_t n){
  while(n){
    ssize_t w=send(3,p,n,MSG_NOSIGNAL);
    if(w<0 && errno==EINTR)continue;
    if(w<0 && (errno==EAGAIN || errno==EWOULDBLOCK)){struct pollfd f={3,POLLOUT,0};poll(&f,1,100);continue;}
    if(w<=0)_exit(3);
    p+=w;n-=(size_t)w;
  }
}
static unsigned long long arg(const char* p,const char* key,unsigned long long dflt){
  const char* q=strchr(p,'?');size_t kl=strlen(key);if(!q)return dflt;
  for(q++;*q;){
    if(!strncmp(q,key,kl) && q[kl]=='=')return strtoull(q+kl+1,NULL,10);
    q+=strcspn(q,"&");if(*q=='&')q++;
  }
  return dflt;
}
// one stream frame (STREAM_FRAME, stream 1, kind 0 = data) of `data` bytes, the position `pos` at its end
static void stream_frame(unsigned char* f,size_t data,uint64_t pos){
  const size_t payload=4+4+4+4+data+8;
  put32(f,(uint32_t)payload);put32(f+4,0xFFFFFFFFu);put32(f+8,1);put32(f+12,0);put32(f+16,(uint32_t)data);
  put32(f+20+data,(uint32_t)pos);put32(f+24+data,(uint32_t)(pos>>32));
  send_all(f,4+payload);
}
static uint32_t next_socket=1;
static int init(const SproutHostV1* hooks) {
  if(!hooks || hooks->version!=1 || hooks->size!=sizeof(*hooks) || !hooks->note)return -1;
  host=*hooks;host.note(host.context,(SproutBytes){"hosted",6});return 0;
}
static void say(SproutReply reply,void* context,int status,const char* body) {
  reply(context,status,NULL,0,(SproutBytes){body,strlen(body)});
}
static int dispatch(const SproutRequest* request,SproutReply reply,void* context) {
  char path[512];size_t n=request->url.length<sizeof(path)-1?request->url.length:sizeof(path)-1;
  memcpy(path,request->url.data,n);path[n]=0;
  const char* p=strstr(path,"://");p=p?strchr(p+3,'/'):path;if(!p)p="/";
  char body[256];
  if(strstr(p,"/cdn-cgi/handler/due")){dues++;say(reply,context,200,"due ran");return 0;}
  if(strstr(p,"/dues")){snprintf(body,sizeof(body),"dues %u",dues);say(reply,context,200,body);return 0;}
  if(strstr(p,"/arm-due")){
    struct timespec ts;clock_gettime(CLOCK_REALTIME,&ts);
    const unsigned long long at=(unsigned long long)ts.tv_sec*1000ull+(unsigned long long)(ts.tv_nsec/1000000)+arg(p,"ms",300);
    snprintf(body,sizeof(body),"due %llu",at);host.note(host.context,(SproutBytes){body,strlen(body)});say(reply,context,200,"armed");return 0;
  }
  if(strstr(p,"/sb-spoof")){
    SproutHeader h[6]={{{"sb-not-owner",12},{"0",1}},{{"sb-draining",11},{"1",1}},{{"sb-hops",7},{"3",1}},{{"Sb-Forwarded",12},{"box-one",7}},{{"sb-edge-refused",15},{"no-leader",9}},{{"x-kept",6},{"1",1}}};
    reply(context,503,h,6,(SproutBytes){"spoof",5});return 0;
  }
  if(strstr(p,"/gate-flood")){
    const unsigned long long n=arg(p,"n",1),kb=arg(p,"kb",256),pos=arg(p,"pos",1),step=arg(p,"step",1),first=arg(p,"first",0);
    const size_t data=(size_t)kb*1024;unsigned char* f=malloc(4+24+data);if(!f)return -1;memset(f,'a',4+24+data);
    if(first)stream_frame(f,data,first);
    unsigned long long last=first;
    for(unsigned long long i=0;i<n;i++){last=pos+i*step;stream_frame(f,data,last);}
    free(f);sb_commit_seq=last;say(reply,context,200,"flooded");return 0;  // the reply carries the last stamp, as a runtime's would
  }
  if(strstr(p,"/gate-short")){
    unsigned char f[4+3*4];memset(f,0,sizeof(f));uint32_t id;memcpy(&id,(const char*)context+sizeof(void*),4);  // the host's Call: {worker, id}
    put32(f,12);put32(f+4,id);put32(f+8,200);send_all(f,sizeof(f));return 0;
  }
  if(strstr(p,"/gate-ghost")){
    unsigned char f[4+8*4];memset(f,0,sizeof(f));const uint64_t pos=arg(p,"pos",1);
    put32(f,32);put32(f+4,999999);put32(f+8,200);put32(f+28,(uint32_t)pos);put32(f+32,(uint32_t)(pos>>32));  // id, status, 0 headers, empty body, stream 0, socket 0, position
    send_all(f,sizeof(f));sb_commit_seq=pos;say(reply,context,200,"ghosted");return 0;  // the reply behind it carries a stamp that does not go back
  }
  if(strstr(p,"/bad-header")){
    sb_commit_seq++;
    SproutHeader h[1]={{{"x",1},{"a\r\nb",4}}};
    reply(context,200,h,1,(SproutBytes){"bad",3});return 0;
  }
  if(strstr(p,"/baseline0")){host.note(host.context,(SproutBytes){"baseline 0",10});say(reply,context,200,"b0");return 0;}
  if(strstr(p,"/baseline")){sb_commit_seq++;snprintf(body,sizeof(body),"baseline %llu",(unsigned long long)sb_commit_seq);host.note(host.context,(SproutBytes){body,strlen(body)});snprintf(body,sizeof(body),"b %llu",(unsigned long long)sb_commit_seq);say(reply,context,200,body);return 0;}
  if(strstr(p,"/write-unconfirmed")){snprintf(body,sizeof(body),"u %llu",(unsigned long long)sb_commit_seq);say(reply,context,200,body);return 0;}
  if(strstr(p,"/write")){sb_commit_seq++;snprintf(body,sizeof(body),"w %llu",(unsigned long long)sb_commit_seq);say(reply,context,200,body);return 0;}
  if(strstr(p,"/read")){snprintf(body,sizeof(body),"r %llu %llu",(unsigned long long)sb_commit_seq,(unsigned long long)sb_commit_confirmed);say(reply,context,200,body);return 0;}
  if(strstr(p,"/state")){snprintf(body,sizeof(body),"seq=%llu confirmed=%llu",(unsigned long long)sb_commit_seq,(unsigned long long)sb_commit_confirmed);say(reply,context,200,body);return 0;}
  if(strstr(p,"/commit-later")){host.timer_start(host.context,77,100,0);say(reply,context,200,"later");return 0;}
  if(strstr(p,"/ask")){snprintf(body,sizeof(body),"gate %llu",(unsigned long long)sb_commit_seq);host.note(host.context,(SproutBytes){body,strlen(body)});say(reply,context,200,"asked");return 0;}
  if(strstr(p,"/ws")){
    char id[16];snprintf(id,sizeof(id),"%u",next_socket++);
    SproutHeader h[1]={{{"x-sb-websocket",14},{id,strlen(id)}}};
    reply(context,101,h,1,(SproutBytes){NULL,0});return 0;
  }
  say(reply,context,200,"ok");return 0;
}
static void ws_event(uint32_t id,int kind,uint32_t code,SproutBytes data) {
  (void)code;
  if(kind==0 && data.length==1 && data.data[0]=='w')sb_commit_seq++;
  if(kind==0 || kind==1){host.ws_send(host.context,id,kind,0,data);host.ws_ack(host.context,id,data.length);}
}
static uint32_t features(void) { return SPROUT_FEATURE_WEBSOCKETS; }
static void fire(uint32_t id) {
  if(id!=77)return;
  sb_commit_seq++;char body[64];snprintf(body,sizeof(body),"gate %llu",(unsigned long long)sb_commit_seq);
  host.note(host.context,(SproutBytes){body,strlen(body)});
}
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
