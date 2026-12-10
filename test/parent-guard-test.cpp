// "Has my parent died?" (src/parent-guard.h). The old test was getppid()==1, which is wrong when the parent is itself PID 1 (a daemon that is
// a container's entrypoint): the fork server's live parent is pid 1 and it exited with 125 before spawning anything. The kernel half of this
// (a real daemon as PID 1 of a pid namespace) is test/pid1-smoke.ts. Portable C++:
//   c++ -std=c++17 -Wall -Wextra -Werror -o /tmp/parent-guard-test test/parent-guard-test.cpp && /tmp/parent-guard-test
#include "../src/parent-guard.h"
#include <cstdio>
#include <string>
#include <sys/wait.h>

static int failures=0;
static void check(bool ok,const char* what,const std::string& detail=""){
  if(!ok){failures++;printf("FAIL %s %s\n",what,detail.c_str());}
}

int main(){
  using parent_guard::gone;
  // The parent is known (the normal case: the pid was taken before the fork).
  check(!gone(4242,4242),"a live parent is its own pid");
  check(gone(4242,1),"reparented to init: gone");
  check(gone(4242,7),"reparented to a subreaper: gone (the old test missed this)");
  // The daemon is PID 1 of its container: the fork server's live parent is pid 1.
  check(!gone(1,1),"a live parent that IS pid 1 is not gone (the old test read it as dead)");
  check(gone(1,0),"a parent outside this pid namespace (getppid 0): gone");
  // A worker exec'd as `--worker` cannot know its parent: the old rule.
  check(gone(0,1),"an unknown parent, reparented to init: gone");
  check(!gone(0,4242),"an unknown parent, a real pid: alive");

  // The real thing, without a namespace: a child sees the parent it was forked from.
  const pid_t before=getpid();
  pid_t child=fork();
  if(child==0)_exit(gone(before,getppid())?1:0);
  int status=0;waitpid(child,&status,0);
  check(WIFEXITED(status) && WEXITSTATUS(status)==0,"a forked child compares its parent with the pid taken before the fork");

  if(failures){printf("%d failed\n",failures);return 1;}
  printf("parent-guard: all passed\n");return 0;
}
