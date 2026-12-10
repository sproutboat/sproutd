#include "native-host-abi.h"
#include <errno.h>
#include <fcntl.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/file.h>
#include <sys/stat.h>
#include <unistd.h>
// Trusted fixture for test/storage-s1-smoke.ts (design 029 stage S1): a stand-in runtime (module-a.so) that shows what the host
// gave a worker for storage: the environment it sets, the spool directory it prepared and what the sandbox lets the worker do
// in it, and the app-wide owner lock taken the way the real runtime takes it (flock on DATA/.owner.lock). It speaks the host
// side of the prelude's protocols without Porffor.
//   /env     the storage environment, one NAME=VALUE per line (unset names print NAME=-)
//   /spool   the spool directory SB_LTX_ROOT: its mode, owner and group, whether the worker can make a directory and a file in it,
//            and whether the sandbox refuses a file beside the state directory
//   /own     take the owner lock (SB_OWNER_LOCK 1 waits SB_OWNER_WAIT_MS, deny fails at once, unset is off): "owned", "busy" or "denied"
//   /do      note "do objects_awake=1 objects_pinned=0": the app owns storage, as one with a Durable Object does
//   anything else  "ok"
int sb_baseline_v1=1;  // storage S12: this stand-in can "run the baseline pass"; the host refuses capture with the owner lock for a module without it
static SproutHostV1 host;
static int owner_fd=-1;
static int init(const SproutHostV1* hooks) {
  if(!hooks || hooks->version!=1 || hooks->size!=sizeof(*hooks) || !hooks->note)return -1;
  host=*hooks;
  host.note(host.context,(SproutBytes){"hosted",6});
  return 0;
}
static void say(SproutReply reply,void* context,int status,const char* body) {
  reply(context,status,NULL,0,(SproutBytes){body,strlen(body)});
}
static const char* own(void) {
  const char* mode=getenv("SB_OWNER_LOCK");
  if(!mode || !*mode || !strcmp(mode,"0"))return "off";
  if(!strcmp(mode,"deny"))return "denied";
  if(owner_fd>=0)return "owned";
  const char* dir=getenv("SB_DATA_DIR");char path[600];snprintf(path,sizeof(path),"%s/.owner.lock",dir?dir:".");
  int fd=open(path,O_RDWR|O_CREAT|O_CLOEXEC,0600);if(fd<0)return "busy";
  const char* w=getenv("SB_OWNER_WAIT_MS");int limit=w?atoi(w):5000;
  for(int waited=0;;waited+=20){
    if(!flock(fd,LOCK_EX|LOCK_NB)){owner_fd=fd;return "owned";}
    if(errno!=EWOULDBLOCK || waited>=limit){close(fd);return "busy";}
    usleep(20000);
  }
}
static int dispatch(const SproutRequest* request,SproutReply reply,void* context) {
  char path[512];size_t n=request->url.length<sizeof(path)-1?request->url.length:sizeof(path)-1;
  memcpy(path,request->url.data,n);path[n]=0;
  const char* p=strstr(path,"://");p=p?strchr(p+3,'/'):path;if(!p)p="/";
  char body[2048];
  if(strstr(p,"/env")){
    const char* names[]={"SB_OWNER_LOCK","SB_OWNER_WAIT_MS","SB_LTX_ENABLE","SB_LTX_SCOPE","SB_LTX_DATABASE","SB_LTX_ROOT","SB_DATA_DIR","SB_LTX_GROUP","SB_LTX_BASELINE"};
    int len=0;for(size_t i=0;i<sizeof(names)/sizeof(*names);i++){const char* v=getenv(names[i]);len+=snprintf(body+len,sizeof(body)-(size_t)len,"%s=%s\n",names[i],v?v:"-");}
    say(reply,context,200,body);return 0;
  }
  if(strstr(p,"/spool")){
    const char* root=getenv("SB_LTX_ROOT");const char* data=getenv("SB_DATA_DIR");
    if(!root){say(reply,context,200,"no-spool\n");return 0;}
    struct stat st;int len=0;
    if(stat(root,&st))len+=snprintf(body+len,sizeof(body)-(size_t)len,"stat=failed errno=%d\n",errno);
    else len+=snprintf(body+len,sizeof(body)-(size_t)len,"mode=%o uid=%u gid=%u\n",(unsigned)(st.st_mode&07777),(unsigned)st.st_uid,(unsigned)st.st_gid);
    char sub[700],file[800];snprintf(sub,sizeof(sub),"%s/d1",root);snprintf(file,sizeof(file),"%s/d1/position",root);
    int made=(!mkdir(sub,0770) || errno==EEXIST);
    int fd=made?open(file,O_WRONLY|O_CREAT|O_TRUNC|O_CLOEXEC,0660):-1;
    int wrote=fd>=0 && write(fd,"x",1)==1;if(fd>=0)close(fd);
    len+=snprintf(body+len,sizeof(body)-(size_t)len,"write=%d\n",made && wrote);
    struct stat fs;if(!stat(file,&fs))len+=snprintf(body+len,sizeof(body)-(size_t)len,"file_mode=%o file_gid=%u\n",(unsigned)(fs.st_mode&07777),(unsigned)fs.st_gid);
    // beside the state directory (STATE/ID.stray): the sandbox must refuse it
    char stray[700];snprintf(stray,sizeof(stray),"%s.stray",data?data:"/nonexistent");
    int sfd=open(stray,O_WRONLY|O_CREAT|O_CLOEXEC,0600);
    len+=snprintf(body+len,sizeof(body)-(size_t)len,"stray=%s\n",sfd>=0?"allowed":"refused");if(sfd>=0){close(sfd);unlink(stray);}
    say(reply,context,200,body);return 0;
  }
  if(strstr(p,"/own")){say(reply,context,200,own());return 0;}
  if(strstr(p,"/do")){host.note(host.context,(SproutBytes){"do objects_awake=1 objects_pinned=0",36});say(reply,context,200,"noted");return 0;}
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
