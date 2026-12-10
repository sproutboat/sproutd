#include "native-host-abi.h"
#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>
// Trusted fixture for test/assets-views-smoke.ts (config `assets-views`): a stand-in runtime (module-a.so) that shows what the host gave a
// worker for its assets view and what the sandbox lets it reach. It plays the tenant: it opens whatever path the request names, so the
// smoke can aim it at its own view, at another app's view, at the store and at links. No Porffor.
//   /env          SB_ASSETS_DIR and SB_DATA_DIR, one NAME=VALUE per line (unset prints NAME=-)
//   /read?p=PATH  open PATH read-only: "open=ok bytes=N" (reads at most 1 KiB) or "open=errno:N"
//   /list?p=PATH  opendir PATH: "list=ok entries=N" (. and .. not counted) or "list=errno:N"
//   /write?p=PATH create PATH for writing: "write=ok" or "write=errno:N" (the file is removed again)
//   anything else "ok"
static SproutHostV1 host;
static int init(const SproutHostV1* hooks) {
  if(!hooks || hooks->version!=1 || hooks->size!=sizeof(*hooks) || !hooks->note)return -1;
  host=*hooks;
  host.note(host.context,(SproutBytes){"hosted",6});
  return 0;
}
static void say(SproutReply reply,void* context,int status,const char* body) {
  reply(context,status,NULL,0,(SproutBytes){body,strlen(body)});
}
// The value of ?p= in the url: up to the next '&', no decoding (the smoke sends plain absolute paths).
static int target(const char* url,char* out,size_t size) {
  const char* q=strstr(url,"?p=");if(!q)return 0;q+=3;
  size_t n=strcspn(q,"&");if(n==0 || n>=size)return 0;
  memcpy(out,q,n);out[n]=0;return 1;
}
static int dispatch(const SproutRequest* request,SproutReply reply,void* context) {
  char url[1024];size_t n=request->url.length<sizeof(url)-1?request->url.length:sizeof(url)-1;
  memcpy(url,request->url.data,n);url[n]=0;
  const char* p=strstr(url,"://");p=p?strchr(p+3,'/'):url;if(!p)p="/";
  char body[512],path[800];
  if(!strncmp(p,"/env",4) || strstr(p,"/env")){
    const char* names[]={"SB_ASSETS_DIR","SB_DATA_DIR"};
    int len=0;for(size_t i=0;i<sizeof(names)/sizeof(*names);i++){const char* v=getenv(names[i]);len+=snprintf(body+len,sizeof(body)-(size_t)len,"%s=%s\n",names[i],v?v:"-");}
    say(reply,context,200,body);return 0;
  }
  if(strstr(p,"/read") && target(p,path,sizeof(path))){
    int fd=open(path,O_RDONLY|O_CLOEXEC);
    if(fd<0)snprintf(body,sizeof(body),"open=errno:%d\n",errno);
    else{char buf[1024];ssize_t got=read(fd,buf,sizeof(buf));close(fd);snprintf(body,sizeof(body),"open=ok bytes=%ld\n",(long)got);}
    say(reply,context,200,body);return 0;
  }
  if(strstr(p,"/list") && target(p,path,sizeof(path))){
    DIR* d=opendir(path);
    if(!d)snprintf(body,sizeof(body),"list=errno:%d\n",errno);
    else{int count=0;struct dirent* e;while((e=readdir(d)))if(strcmp(e->d_name,".") && strcmp(e->d_name,".."))count++;closedir(d);snprintf(body,sizeof(body),"list=ok entries=%d\n",count);}
    say(reply,context,200,body);return 0;
  }
  if(strstr(p,"/write") && target(p,path,sizeof(path))){
    int fd=open(path,O_WRONLY|O_CREAT|O_EXCL|O_CLOEXEC,0600);
    if(fd<0)snprintf(body,sizeof(body),"write=errno:%d\n",errno);
    else{close(fd);unlink(path);snprintf(body,sizeof(body),"write=ok\n");}
    say(reply,context,200,body);return 0;
  }
  say(reply,context,200,"ok");return 0;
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
