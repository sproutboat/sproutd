// The open default sandbox provider (`sandbox open` in the config, which `sproutd serve` writes): what sproutd gives its workers when nothing
// privileged is available and none is wanted. It implements the interface of src/sandbox-provider.h and stands beside the hardened provider
// (src/sandbox-hardened.h); the engine picks one at start and reaches either only through the SproutSandboxV1 table.
//
// What it does, per worker (a plain fork of the fork server; workers are never exec'd, as always):
//   * setrlimit, set in child_restrict, after the template is inherited and before the app module is loaded:
//       RLIMIT_DATA   the worker's private writable memory (brk and private writable mappings, counted when mapped, not when touched) may grow by
//                     the app's `memory-mb` limit plus a fixed allowance (96 MiB, `rlimit-data MB`) for thread stacks and allocator arenas, over what
//                     the worker already holds when the limit is set. The real runtime's heap growth is counted one for one (measured: a 10 MiB
//                     allocation moves VmData by 10 MiB), so memory-mb 32 means about 128 MiB in all. A runaway app gets ENOMEM (the runtime
//                     reports "out of memory") and dies alone; the daemon restarts it on the next request. Coarser than the hardened provider's
//                     cgroup, which caps resident memory: this caps what a worker may map.
//       RLIMIT_CPU    a backstop on the worker's total CPU time (default 6 hours, `rlimit-cpu SECONDS`, 0 for none). The per-request CPU and wall
//                     budgets are the real limit and run in the engine for every provider; this ends a worker that evades them.
//       RLIMIT_NOFILE 1024 descriptors, RLIMIT_CORE 0.
//   * Nothing else. NO Landlock, NO seccomp, NO per-app uid, NO cgroup, NO disk quota: every worker runs as the daemon's user and reaches what that user
//     reaches, as every Worker does under workerd. The isolation report says so (`shared-uid missing=uid-per-app,landlock-abi-4,seccomp,cgroup,
//     disk-quota`), and `isolation full` refuses to start with this provider. Run apps you trust, or the Cloud's hardened provider for anything else.
//
// What it refuses to start with (the engine would otherwise ignore them without a word): `uids`, `cgroup on`, `disk-quota`, `ship-group`,
// `assets-views`, and the data helper (admin `data-exec`): each is what only the hardened provider gives.
//
// The notice at the start (the open provider's rlimits-only line) is printed unless `startup_quiet` is set, which src/native-host.cpp declares before it
// includes this header: `sproutd serve` is quiet unless it was run with --verbose. Refusals are always printed.
//
// Header-only and included once, by src/native-host.cpp, like src/sandbox-hardened.h.
#pragma once
#include "sandbox-provider.h"
#include <cerrno>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <fcntl.h>
#include <ftw.h>
#include <string>
#include <sys/resource.h>
#include <sys/stat.h>
#include <unistd.h>

namespace sandbox_open {

// The headroom: a worker may map its `memory-mb` of private writable memory over its baseline, plus this many extra MiB (thread stacks: up to 8 outbound
// threads of 8 MiB, and allocator arenas). Measured against the real runtime in docs/operations.md, "Open mode".
static constexpr long DATA_FACTOR_PERCENT=100;
static constexpr long DATA_ALLOWANCE_MB=96;
static constexpr long DEFAULT_CPU_SECONDS=6*3600;
static constexpr long WORKER_NOFILE=1024;

struct State {
  long cpu_seconds=DEFAULT_CPU_SECONDS;
  long allowance_mb=DATA_ALLOWANCE_MB;
  long memory=0;  // the memory limit (bytes) of the spawn in flight: set by spawn_fork, read by the child it forked
};
static State* const S=new State;

// The worker's private writable memory now, in bytes (VmData of /proc/self/status), or -1.
static long data_now(){
  FILE* f=fopen("/proc/self/status","r");if(!f)return -1;
  char line[256];long kb=-1;
  while(fgets(line,sizeof(line),f))if(!strncmp(line,"VmData:",7)){kb=strtol(line+7,nullptr,10);break;}
  fclose(f);return kb<0?-1:kb*1024;
}

static bool set_limit(int resource,rlim_t soft,rlim_t hard){const rlimit limit{soft,hard};return !setrlimit(resource,&limit);}

// 1. Both passes. Refuse what this provider cannot give.
static int host_check(const SproutSandboxConfig* c){
  auto refuse=[&](const char* word){fprintf(stderr,"sandbox: `%s` needs the hardened provider; the open provider gives rlimits only (docs/operations.md, Open mode)\n",word);return 2;};
  if(c->uid_base>=0)return refuse("uids");
  if(c->want_cgroup)return refuse("cgroup on");
  if(c->serve && c->disk_quota)return refuse("disk-quota");
  if(c->ship_gid>=0)return refuse("ship-group");
  if(c->assets_views && *c->assets_views)return refuse("assets-views");
  if(c->final_pass && !startup_quiet)fprintf(stderr,"sandbox: open provider: per-worker rlimits only; no Landlock, seccomp, per-app uid or cgroup: apps run as this user and reach what this user reaches\n");
  return 0;
}

// 2. Nothing to make: the facts are what is true, and `unconfined` says that nothing confines a worker but its limits.
static int host_start(const SproutSandboxConfig* c,SproutSandboxFacts* facts){
  if(c->rlimit_cpu_s>=0)S->cpu_seconds=c->rlimit_cpu_s;
  if(c->rlimit_data_mb>=0)S->allowance_mb=c->rlimit_data_mb;
  facts->uid=0;facts->landlock_abi=0;facts->seccomp=0;facts->cgroup=0;facts->quota=0;facts->unconfined=1;
  return 0;
}

// 3. A plain fork. The memory limit of this spawn goes to where the child will read it (the child is a copy of this process).
static pid_t spawn_fork(const SproutSandboxSpawn* s){
  if(s->kind==SPROUT_SANDBOX_DATA_SUPERVISOR){fprintf(stderr,"sandbox: the data helper needs the hardened provider\n");return -1;}
  S->memory=s->memory;
  return fork();
}

// 4-6. No assets view, a spool made by the worker's own user, no identity to take.
static int child_prepare(SproutSandboxChild* c){c->assets_view=-1;c->assets_dir[0]=0;return 0;}
static int child_spool(SproutSandboxChild* c){
  if(mkdir(c->spool,0700) && errno!=EEXIST){fprintf(stderr,"app %ld: cannot prepare its spool\n",c->index);return -1;}
  struct stat st;
  if(lstat(c->spool,&st) || !S_ISDIR(st.st_mode) || st.st_uid!=geteuid()){fprintf(stderr,"app %ld: its spool is not a directory of this user\n",c->index);return -1;}
  return 0;
}
static int child_identity(SproutSandboxChild*){return 0;}

// 7. The limits. A failure to set one ends this worker: an app never runs without the limits it was given.
static int child_restrict(SproutSandboxChild* c){
  if(c->kind!=SPROUT_SANDBOX_WORKER)return -1;
  const long now=data_now();
  if(now<0){fprintf(stderr,"app %ld: cannot read its memory use\n",c->index);return -1;}
  const long budget=S->memory*DATA_FACTOR_PERCENT/100+S->allowance_mb*(1l<<20);
  if(!set_limit(RLIMIT_DATA,(rlim_t)(now+budget),(rlim_t)(now+budget))){fprintf(stderr,"app %ld: cannot set its memory limit\n",c->index);return -1;}
  if(S->cpu_seconds>0 && !set_limit(RLIMIT_CPU,(rlim_t)S->cpu_seconds,(rlim_t)S->cpu_seconds+5)){fprintf(stderr,"app %ld: cannot set its CPU limit\n",c->index);return -1;}
  if(!set_limit(RLIMIT_NOFILE,WORKER_NOFILE,WORKER_NOFILE) || !set_limit(RLIMIT_CORE,0,0)){fprintf(stderr,"app %ld: cannot set its descriptor limit\n",c->index);return -1;}
  return 0;
}

// 8-9. The engine kills by pid; nothing was made for a worker, so nothing is dropped when it is reaped.
static int worker_kill(pid_t){return 0;}
static void worker_reaped(int,pid_t){}

// 10. Delete STATE/ID, its spool, its logs and its stored versions; all of it is this user's. The engine has checked PATH is STATE/ID of a valid id.
static int remove_tree(const std::string& path){
  struct stat st;
  if(lstat(path.c_str(),&st)){return errno==ENOENT?0:-1;}
  if(!S_ISDIR(st.st_mode))return unlink(path.c_str());  // a link or a file is removed as itself, never followed
  const int rc=nftw(path.c_str(),[](const char* p,const struct stat*,int type,FTW*){return type==FTW_DNR || type==FTW_NS?-1:remove(p);},16,FTW_PHYS|FTW_DEPTH);
  return rc;
}
static int purge(const char* path){
  const std::string state=path;
  if(remove_tree(state))return -1;
  for(const char* suffix:{".ltx",".versions",".log",".log.1"})if(remove_tree(state+suffix))return -1;
  return 0;
}

// 11-13. No cgroup to read: the engine has no verdict on a worker's group, and reads the machine's own memory for the copies policy.
static int worker_group(pid_t,long,SproutSandboxGroup*){return -1;}
static int sample(const char*,SproutSandboxSample*){return -1;}
static void host_memory(SproutSandboxHostMemory* out){out->used=-1;out->high=0;out->max=0;}

}  // namespace sandbox_open

static const SproutSandboxV1* sandbox_open_v1(){
  using namespace sandbox_open;
  static const SproutSandboxV1 table={SPROUT_SANDBOX_VERSION,sizeof(SproutSandboxV1),"open",
    host_check,host_start,spawn_fork,child_prepare,child_spool,child_identity,child_restrict,worker_kill,worker_reaped,purge,worker_group,sample,host_memory};
  return &table;
}
