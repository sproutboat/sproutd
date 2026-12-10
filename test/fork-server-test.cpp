// A hostile frontend against the real fork server (src/native-host.cpp, dynamic_fork_server): it is run as a child on a socketpair, as the
// daemon runs it, and sent purge, spawn and data-helper requests that name paths outside STATE. Each must be refused, and nothing
// outside STATE may change. Linux, no root. Built and run by test/fork-server-test.ts against a build of the host (it needs the host's
// uWebSockets and generated headers):
//   bun test/fork-server-test.ts OUT/native-host
#define main host_main
#include "../src/native-host.cpp"
#undef main
#include <sys/types.h>

static int failures=0;
static void check(bool ok,const std::string& what){if(!ok){failures++;printf("FAIL %s\n",what.c_str());}else printf("pass %s\n",what.c_str());}
static void touch(const std::string& path){FILE* f=fopen(path.c_str(),"w");if(f){fputs("x",f);fclose(f);}}
static bool exists(const std::string& path){struct stat st;return !lstat(path.c_str(),&st);}
static long names(const std::string& dir){long n=0;if(DIR* d=opendir(dir.c_str())){while(auto* e=readdir(d))if(strcmp(e->d_name,".") && strcmp(e->d_name,".."))n++;closedir(d);}return n;}

static int control=-1;
// One request, one reply (a pid_t, as for purge, data-exec and a refused spawn).
static pid_t ask(long value,int socket,int egress,const std::string& spec){
  if(!send_control(control,value,socket,egress,spec)){printf("FAIL send\n");failures++;return -99;}
  pid_t reply=-99;ssize_t n;do{n=recv(control,&reply,sizeof(reply),0);}while(n<0 && errno==EINTR);
  return n==(ssize_t)sizeof(reply)?reply:-98;
}
static pid_t purge(const std::string& path){return ask(PURGE_REQUEST,-1,-1,path);}
static std::string spawn_spec(const std::string& module,const std::string& state,const std::string& secrets=""){
  AppSpec spec{"",module,state,secrets};spec.memory=LIMIT_MEMORY_MIN;spec.tenant=-1;spec.do_idle=-1;return encode(spec,0);
}
static pid_t spawn(long index,const std::string& spec){
  int s[2],e[2];if(socketpair(AF_UNIX,SOCK_STREAM,0,s) || socketpair(AF_UNIX,SOCK_STREAM,0,e))return -97;
  pid_t r=ask(index,s[0],e[0],spec);close(s[0]);close(s[1]);close(e[0]);close(e[1]);return r;
}
// A12: the spawn with this app's trigger and edge tokens (the fifth and fourth from last; encode() leaves them empty when tokens are off, the layout and the S12 baseline field empty, and ends with the cpu-ms field, kept).
static std::string with_tokens(std::string spec,const std::string& trigger,const std::string& edge){
  const size_t cpu=spec.rfind('\0',spec.size()-2)+1;const std::string tail=spec.substr(cpu);spec.resize(cpu);
  spec.resize(spec.size()-4);spec+=trigger;spec+='\0';spec+=edge;spec+='\0';spec+='\0';spec+='\0';spec+=tail;return spec;
}
// How many times NEEDLE is in the writable memory of process PID (-1: it cannot be read).
static long count_in_memory(pid_t pid,const std::string& needle){
  FILE* maps=fopen(("/proc/"+std::to_string(pid)+"/maps").c_str(),"r");int mem=open(("/proc/"+std::to_string(pid)+"/mem").c_str(),O_RDONLY);
  if(!maps || mem<0){if(maps)fclose(maps);if(mem>=0)close(mem);return -1;}
  long hits=0;char line[512];
  while(fgets(line,sizeof(line),maps)){
    unsigned long lo=0,hi=0;char perms[8]={};
    if(sscanf(line,"%lx-%lx %7s",&lo,&hi,perms)!=3 || perms[0]!='r' || perms[1]!='w' || hi-lo>(1ul<<30))continue;
    std::string data(hi-lo,'\0');
    ssize_t got=pread(mem,&data[0],data.size(),(off_t)lo);if(got<=0)continue;data.resize((size_t)got);
    for(size_t at=data.find(needle);at!=std::string::npos;at=data.find(needle,at+1))hits++;
  }
  fclose(maps);close(mem);return hits;
}
static pid_t data(const std::vector<std::string>& f){
  std::string spec;for(auto& x:f){spec+=x;spec+='\0';}
  int s[2];if(socketpair(AF_UNIX,SOCK_STREAM,0,s))return -97;
  pid_t r=ask(DATA_REQUEST,s[0],-1,spec);close(s[0]);close(s[1]);return r;
}

int main(){
  char templ[]="/tmp/fork-server-test-XXXXXX";
  if(!mkdtemp(templ)){perror("mkdtemp");return 2;}
  const std::string base=templ,root=base+"/state",out=base+"/outside",module=base+"/module.so";
  mkdir(root.c_str(),0755);mkdir(out.c_str(),0755);mkdir((out+"/app1").c_str(),0755);mkdir((out+"/sub").c_str(),0755);touch(module);
  for(const char* f:{"/precious","/app1/data","/sub/deep"})touch(out+f);
  touch(out+"/precious.log");mkdir((out+".versions").c_str(),0755);touch(out+".versions/v1.so");
  // STATE: app1 with a nested file, its log and versions; app2 whose directory and versions are links out; link -> outside.
  mkdir((root+"/app1").c_str(),0700);mkdir((root+"/app1/sub").c_str(),0700);touch(root+"/app1/sub/data");touch(root+"/app1.log");touch(root+"/app1.log.1");
  mkdir((root+"/app1.versions").c_str(),0755);touch(root+"/app1.versions/index");touch(root+"/app1.versions/v1.so");
  symlink(out.c_str(),(root+"/link").c_str());
  symlink((out+"/app1").c_str(),(root+"/app2").c_str());
  mkdir((root+"/app3").c_str(),0700);symlink((out+".versions").c_str(),(root+"/app3.versions").c_str());
  mkdir((root+"/.sproutd").c_str(),0700);touch(root+"/.sproutd/apps");
  const long before=names(out);
  auto untouched=[&](const std::string& what){
    check(exists(out+"/precious") && exists(out+"/app1/data") && exists(out+"/sub/deep") && exists(out+"/precious.log") && exists(out+".versions/v1.so") && names(out)==before,"outside untouched after "+what);
  };

  state_root=root;uid_base=-1;
  // The provider is started as main() starts it (host_start, before the fork server is forked): own_tree below asks its host service for the text rule.
  {
    SproutSandboxConfig config{};config.version=SPROUT_SANDBOX_VERSION;config.size=sizeof(config);config.host=sandbox_host();config.dynamic_template=1;
    config.uid_base=-1;config.ship_gid=-1;config.max_apps=MAX_APPS;config.state_root=root.c_str();config.assets_views="";
    SproutSandboxFacts facts{};
    check(sandbox()->host_start(&config,&facts)==0 && !facts.cgroup && !facts.uid,"the provider starts with no cgroup and no uid");
  }
  // A12, before the fork server exists, as main() does it for a dynamic-template daemon: the randomness check must make no slot's token (the fork
  // server and every worker it forks are forks of this process). Tokens are on only for this call; the spawns below are built with them off.
  slot_tokens_on=true;
  check(randomness_works(),"A12: the boot randomness check passes");
  check(slot_token_table.empty(),"A12: the boot randomness check made no slot's tokens");
  slot_tokens_on=false;
  int pair[2];if(socketpair(AF_UNIX,SOCK_SEQPACKET|SOCK_CLOEXEC,0,pair)){perror("socketpair");return 2;}
  const pid_t frontend=getpid();  // the fork server compares its parent with this (src/parent-guard.h)
  pid_t fork_server=fork();
  if(fork_server<0)return 2;
  if(!fork_server){close(pair[0]);dynamic_fork_server(pair[1],"",frontend);_exit(125);}
  close(pair[1]);control=pair[0];

  // Purge: every one of these names something outside STATE (or no app at all) and must come back -1.
  const std::string hostile_purge[]={out,out+"/app1",root+"/../outside",root+"/../outside/app1",root+"/app1/..",root+"/app1/sub",root+"/link",root+"/link/app1",
    root+"/app2",root+"/",root,root+"/.sproutd",root+"/"+std::string(65,'a'),root+"/"+std::string(5000,'a'),"/etc","/","relative/app1","",root+"//app1",root+"/./app1",root+"/app1.log",root+"/app1.versions",root+"/a b",root+"/a;b"};
  for(auto& p:hostile_purge)check(purge(p)==-1,"purge refused: "+(p.size()>70?p.substr(0,70)+"...":p));
  untouched("hostile purges");
  check(exists(root+"/app1/sub/data") && exists(root+"/app1.log") && exists(root+"/app1.versions/v1.so") && exists(root+"/.sproutd/apps"),"STATE's own entries untouched after hostile purges");
  // Spawn: a state outside STATE, a link, ".." and overlong ids, a slot out of range (its uid would be BASE+index), a module that is a directory.
  const std::string hostile_state[]={out,out+"/app1",root+"/../outside",root+"/link",root+"/app2",root,root+"/.sproutd",root+"/"+std::string(65,'a'),"/etc",root+"/app1/sub",root+"/"};
  for(auto& s:hostile_state)check(spawn(0,spawn_spec(module,s))==-1,"spawn refused: state "+(s.size()>70?s.substr(0,70)+"...":s));
  check(spawn(MAX_APPS,spawn_spec(module,root+"/app1"))==-1,"spawn refused: slot MAX_APPS");
  check(spawn((1l<<32),spawn_spec(module,root+"/app1"))==-1,"spawn refused: slot 2^32 (a uid that wraps)");
  check(spawn(0,spawn_spec(base,root+"/app1"))==-1,"spawn refused: module is a directory");
  check(spawn(0,spawn_spec("/",root+"/app1"))==-1,"spawn refused: module is /");
  check(spawn(0,spawn_spec(module,root+"/app1",base))==-1,"spawn refused: secrets is a directory");
  untouched("hostile spawns");
  check(!exists(out+".log") && !exists(root+"/link.log") && !exists(root+"/app2.log") && !exists("/etc.log") && !exists(root+".log"),"no log was created beside a refused state");
  // A12: the tokens of one spawn must not stay in the fork server (every worker it forks next inherits its memory): not after a refused spawn,
  // not after one that forks a worker. The markers are made now, so the fork server never had them but through the message. First the control:
  // the same scan finds them in this process, which holds them. The scans below run on the fork server's reply, with no wait: it wipes the tokens
  // before it replies (a wipe after the reply raced the scan, and failed about a third of the runs on a loaded host).
  {
    const std::string t1=random_hex(16),e1=random_hex(16),t2=random_hex(16),e2=random_hex(16);
    check(t1.size()==32 && e1.size()==32 && t2.size()==32 && e2.size()==32 && t1!=t2,"A12: four random markers");
    check(count_in_memory(getpid(),t1)>=1 && count_in_memory(getpid(),e2)>=1,"A12: the scan finds a marker in a process that holds it");
    check(count_in_memory(fork_server,t1)==0,"A12: the fork server does not hold the markers before a spawn");
    check(spawn(0,with_tokens(spawn_spec(module,out),t1,e1))==-1,"A12: a spawn that carries tokens and names a state outside STATE is refused");
    check(count_in_memory(fork_server,t1)==0 && count_in_memory(fork_server,e1)==0,"A12: no token of the refused spawn is left in the fork server");
    mkdir((root+"/tokapp").c_str(),0700);
    pid_t worker=spawn(0,with_tokens(spawn_spec(module,root+"/tokapp"),t2,e2));
    check(worker!=-99 && worker!=-98 && worker!=-97,"A12: a valid spawn with tokens was answered (pid "+std::to_string(worker)+")");
    check(count_in_memory(fork_server,t2)==0 && count_in_memory(fork_server,e2)==0,"A12: no token of the spawn that forked a worker is left in the fork server");
    check(count_in_memory(fork_server,t1)==0 && count_in_memory(fork_server,e1)==0,"A12: nor of the earlier one");
    if(worker>0)waitpid(worker,nullptr,WNOHANG);
  }
  // A12, slot 0's pair: made in the frontend after the fork server exists (as at the first use of slot 0), it must not be in the fork server or in a
  // worker forked for slot 1 (a worker holds only its own app's pair). The control: this process holds it.
  {
    slot_tokens_on=true;const std::string t0=slot_tokens(0).trigger,e0=slot_tokens(0).edge;slot_tokens_on=false;
    check(t0.size()==32 && e0.size()==32,"A12: slot 0's pair exists in the frontend");
    check(count_in_memory(getpid(),t0)>=1 && count_in_memory(getpid(),e0)>=1,"A12: the frontend holds slot 0's pair");
    const std::string t1=random_hex(16),e1=random_hex(16);
    mkdir((root+"/tokapp1").c_str(),0700);
    pid_t worker=spawn(1,with_tokens(spawn_spec(module,root+"/tokapp1"),t1,e1));
    // The stand-in module is not a runtime, so the worker dies in its init and the reply is -1; it is still a fork of the fork server, which is what is
    // scanned: a worker inherits exactly that process's memory, so what the fork server does not hold no worker holds.
    check(worker!=-99 && worker!=-98 && worker!=-97,"A12: a spawn for slot 1 was answered (pid "+std::to_string(worker)+")");
    check(count_in_memory(fork_server,t0)==0 && count_in_memory(fork_server,e0)==0,"A12: slot 0's pair is not in the fork server");
    // Where the worker is still there to read, it too (-1: a process that cannot be read, not a hit).
    const long in_worker=worker>0?std::max(count_in_memory(worker,t0),count_in_memory(worker,e0)):-1;
    check(in_worker<=0,"A12: slot 0's pair is not in the worker forked for slot 1 (hits "+std::to_string(in_worker)+", -1 = gone)");
    if(worker>0)waitpid(worker,nullptr,WNOHANG);
  }
  // Data helper (data-exec): fields helper, root, id, tenant, deadline, capture, storage, memory, slot.
  const std::string helper=module;
  auto fields=[&](std::string r,std::string id,std::string tenant,std::string slot){return std::vector<std::string>{helper,r,id,tenant,"1000","","0","33554432",slot};};
  check(data(fields(out,"app1","1","1"))==-1,"data helper refused: root outside STATE");
  check(data(fields("/","etc","1","1"))==-1,"data helper refused: root /");
  check(data(fields(root,"..","1","1"))==-1,"data helper refused: id ..");
  check(data(fields(root,"link","1","1"))==-1,"data helper refused: id is a link out");
  check(data(fields(root,"app2","1","1"))==-1,"data helper refused: id is a link out (file link)");
  check(data(fields(root,std::string(65,'a'),"1","1"))==-1,"data helper refused: overlong id");
  check(data(fields(root,"","1","1"))==-1,"data helper refused: empty id");
  check(data(fields(root,"app1","-1","1"))==-1,"data helper refused: tenant -1");
  check(data(fields(root,"app1","4294967296","1"))==-1,"data helper refused: tenant 2^32");
  check(data(fields(root,"app1","1","4096"))==-1,"data helper refused: slot out of range");
  check(data(fields(root,"app1","x","1"))==-1,"data helper refused: tenant not a number");
  untouched("hostile data requests");

  // A worker or data supervisor chowns its tree (own_tree) after close_worker_fds has closed every descriptor, the root's among them: a valid
  // state must still pass there (data-helper-smoke caught this once), a hostile one still not. With uid == the tree's owner and group nothing is
  // changed (no capability needed); without that match the valid case is skipped. own_tree is the closed provider's, so the open build has nothing
  // to check here.
#ifdef SPROUTD_CLOSED_PROVIDER
  {
    struct stat st;const bool same=!stat((root+"/app1").c_str(),&st) && st.st_uid==st.st_gid;
    pid_t child=fork();
    if(!child){
      fork_root.path=root;  // this process is not the fork server (it opened the root in its own copy); a worker keeps the text, loses the descriptor
      if(!close_worker_fds(4))_exit(3);
      const uid_t uid=st.st_uid;
      if(sandbox_hardened::own_tree(out+"/app1",uid) || sandbox_hardened::own_tree(root+"/link",uid) || sandbox_hardened::own_tree(root+"/app2",uid) || sandbox_hardened::own_tree(root+"/../outside",uid) || sandbox_hardened::own_tree(root,uid))_exit(2);
      _exit(same && !sandbox_hardened::own_tree(root+"/app1",uid)?1:0);
    }
    int status=0;waitpid(child,&status,0);
    check(WIFEXITED(status) && WEXITSTATUS(status)==0,std::string("own_tree after close_worker_fds: hostile refused")+(same?", valid accepted":" (valid case skipped: owner and group differ)")+" status "+std::to_string(status));
  }
#else
  printf("skip own_tree after close_worker_fds: the open provider has no tree owner to take\n");
#endif
  // A purge of a link as the versions name removes the link and leaves the target.
  check(purge(root+"/app3")==0 && !exists(root+"/app3") && !exists(root+"/app3.versions"),"purge of app3 whose .versions is a link: both gone");
  check(exists(out+".versions/v1.so"),"the link's target kept its files");
  // A normal purge still works: the tree, the logs and the stored versions go; unknown ids and the rest stay.
  touch(root+"/app4.log");
  check(purge(root+"/nosuchapp")==0,"purge of an unknown id is a no-op");
  check(purge(root+"/app1")==0,"normal purge");
  check(!exists(root+"/app1") && !exists(root+"/app1.log") && !exists(root+"/app1.log.1") && !exists(root+"/app1.versions"),"normal purge removed the state, both logs and the versions");
  check(exists(root+"/app4.log") && exists(root+"/.sproutd/apps") && exists(root+"/link") && exists(root+"/app2"),"normal purge left the neighbours");
  untouched("a normal purge");
  check(purge(root+"/app1")==0,"purging again is a no-op");
  // The fork server survived all of it.
  check(waitpid(fork_server,nullptr,WNOHANG)==0,"fork server still running");

  kill(fork_server,SIGTERM);waitpid(fork_server,nullptr,0);close(control);
  std::string cmd="rm -rf '"+base+"'";if(system(cmd.c_str())){}
  if(failures){printf("%d failed\n",failures);return 1;}
  printf("ok\n");return 0;
}
