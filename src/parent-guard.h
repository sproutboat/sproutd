// "Has my parent died?", asked by the fork server and by each worker right after PR_SET_PDEATHSIG (src/native-host.cpp). The signal is only sent
// for a death after the prctl, so a parent that died before it has to be noticed by looking: the child's parent is no longer the process that
// forked it. The pid is taken by the parent before the fork and handed to the child, and the child compares with that.
//
// This replaces `getppid()==1`, which means "reparented to init" only on a host: when the daemon is itself PID 1 (the entrypoint of a
// container, `unshare --pid --fork`), the fork server's live parent IS pid 1, the old test read that as death, and the fork server exited
// with 125 before it spawned anything. Header-only so test/parent-guard-test.cpp can compile it alone.
#pragma once
#include <sys/types.h>
#include <unistd.h>

namespace parent_guard {

// `parent`: the pid the parent had before the fork, 0 when the caller was not forked by this program (a worker exec'd as `--worker`, which
// cannot know it: it falls back to the old rule, reparented to pid 1). `current`: getppid() now.
inline bool gone(pid_t parent,pid_t current){return parent>0?current!=parent:current==1;}

}  // namespace parent_guard
