#include "native-host-abi.h"
#include <errno.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <unistd.h>
// Trusted fixture for test/egress-limits-smoke.ts (A3): a stand-in runtime (module-a.so) that speaks the worker's side of the egress
// protocol the way the prelude does (SB_EGRESS_FD, "HOST PORT\n", an answer line and, on "ok", the connected socket), without
// Porffor. Requests:
//   /ask?host=H&port=P            one question; answers "ok" or "no MESSAGE" (the socket it was handed is closed)
//   /burst?host=H&port=P&n=N      N questions in a row; answers "ok=A rate=B busy=C other=D"
static SproutHostV1 host;
static int init(const SproutHostV1* hooks) {
  if(!hooks || hooks->version!=1 || hooks->size!=sizeof(*hooks) || !hooks->note)return -1;
  host=*hooks;
  const char* hello="hosted";host.note(host.context,(SproutBytes){hello,strlen(hello)});
  return 0;
}
// 1: connected, 0: refused (message in out)
static int ask(const char* name,int port,char* out,size_t out_len) {
  const char* via=getenv("SB_EGRESS_FD");if(!via){snprintf(out,out_len,"no SB_EGRESS_FD");return 0;}
  int fd=atoi(via);char line[512];int n=snprintf(line,sizeof(line),"%s %d\n",name,port);
  if(send(fd,line,(size_t)n,0)!=n){snprintf(out,out_len,"send failed");return 0;}
  char answer[512];union{struct cmsghdr align;char space[CMSG_SPACE(sizeof(int))];} control;
  struct iovec io={answer,sizeof(answer)-1};struct msghdr msg;memset(&msg,0,sizeof(msg));
  msg.msg_iov=&io;msg.msg_iovlen=1;msg.msg_control=control.space;msg.msg_controllen=sizeof(control.space);
  ssize_t got;do{got=recvmsg(fd,&msg,0);}while(got<0 && errno==EINTR);
  if(got<=0){snprintf(out,out_len,"no answer");return 0;}
  int passed=-1;struct cmsghdr* c=CMSG_FIRSTHDR(&msg);
  if(c && c->cmsg_level==SOL_SOCKET && c->cmsg_type==SCM_RIGHTS)memcpy(&passed,CMSG_DATA(c),sizeof(passed));
  answer[got>0?got-1:0]=0;
  if(passed>=0)close(passed);
  if(!strncmp(answer,"ok",2)){snprintf(out,out_len,"ok");return 1;}
  snprintf(out,out_len,"%s",answer);return 0;
}
static const char* param(const char* query,const char* key,char* out,size_t out_len) {
  size_t k=strlen(key);out[0]=0;
  for(const char* p=query;p && *p;){
    if(!strncmp(p,key,k) && p[k]=='='){const char* v=p+k+1;size_t n=strcspn(v,"&");if(n>=out_len)n=out_len-1;memcpy(out,v,n);out[n]=0;return out;}
    p=strchr(p,'&');if(p)p++;
  }
  return out;
}
static void answer_text(SproutReply reply,void* context,int status,const char* body) { reply(context,status,NULL,0,(SproutBytes){body,strlen(body)}); }
static int dispatch(const SproutRequest* request,SproutReply reply,void* context) {
  char path[512];size_t n=request->url.length<sizeof(path)-1?request->url.length:sizeof(path)-1;
  memcpy(path,request->url.data,n);path[n]=0;
  const char* p=strstr(path,"://");p=p?strchr(p+3,'/'):path;if(!p)p="/";
  const char* query=strchr(p,'?');query=query?query+1:"";
  char name[256],port[16],count[16],out[600];
  param(query,"host",name,sizeof(name));param(query,"port",port,sizeof(port));param(query,"n",count,sizeof(count));
  if(!strncmp(p,"/ask",4)){
    if(ask(name,atoi(port),out,sizeof(out))){answer_text(reply,context,200,"ok");}
    else{char text[700];snprintf(text,sizeof(text),"%s",out);answer_text(reply,context,200,text);}
    return 0;
  }
  if(!strncmp(p,"/burst",6)){
    int ok=0,rate=0,busy=0,other=0,total=atoi(count);
    for(int i=0;i<total;i++){
      if(ask(name,atoi(port),out,sizeof(out)))ok++;
      else if(strstr(out,"too fast"))rate++;
      else if(strstr(out,"set up at once"))busy++;
      else other++;
    }
    char text[128];snprintf(text,sizeof(text),"ok=%d rate=%d busy=%d other=%d",ok,rate,busy,other);answer_text(reply,context,200,text);return 0;
  }
  answer_text(reply,context,200,"egress fixture");return 0;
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
