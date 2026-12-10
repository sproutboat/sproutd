// FD-1 (design 135, G-a): when the host answers "not the owner" (503 + `sb-not-owner: <shard>`) instead of `app suspended` or the storage refusal.
// The decision (src/gate-client.h, not_owner_refuses) is fed what native-host.cpp feeds it: StoreGate::lapsed (store connected and the LeaseBoard state 0), the
// app's gate flag, and whether the request is internal. The lease side runs on the real LeaseBoard, so "told 0" and "an S 1 that aged out" are the board's own.
// Portable, no dependencies:
//   c++ -std=c++17 -Wall -Wextra -Werror -o /tmp/not-owner-test test/not-owner-test.cpp && /tmp/not-owner-test
#include "../src/gate-client.h"
#include <cstdio>
#include <string>

static int failures=0;
static void check(bool ok,const char* what){if(!ok){failures++;printf("FAIL %s\n",what);}}

// StoreGate, reduced: `up` is "the store said H 1 on a socket that is still open"; down() clears the board (every shard back to "not told").
struct Gate{
  long shards=24;bool up=false;LeaseBoard lease;
  Gate(){lease.assign((size_t)shards);}
  bool lapsed(size_t shard,double now)const{return shards>0 && up && lease.state(shard,now)==0;}
  bool blocked(size_t shard,double now)const{return shards>0 && (!up || !lease.served(shard,now));}
  void down(){up=false;lease.clear();}
};
// What App::submit answers first, in the order it checks (the rate limit and later checks are not reached by these cases).
static std::string first_answer(const Gate& g,size_t shard,double now,bool gated,bool suspended,bool internal){
  if(not_owner_refuses(internal,gated,[&]{return g.lapsed(shard,now);}))return "not-owner";
  if(suspended)return "suspended";
  if(storage_refuses(g.shards,gated,g.blocked(shard,now)))return "storage";
  return "run";
}

int main(){
  // the pure function: every input matters
  int asked=0;auto yes=[&]{asked++;return true;};auto no=[&]{asked++;return false;};
  check(not_owner_refuses(false,true,yes),"lapsed + gated + client request: not the owner");
  check(!not_owner_refuses(false,true,no),"not lapsed: no");
  asked=0;
  check(!not_owner_refuses(false,false,yes),"an app without the gate flag: no");
  check(!not_owner_refuses(true,true,yes),"an internal request: no");
  check(asked==0,"the lease is not even looked at for an internal request or an app without the gate flag (review 145, finding 3: the cheap checks first)");

  const size_t sh=5;const double t=100.0;
  {  // a follower: connected, told S 5 0. A suspended app (catalog sync suspends what this box does not lead) gets not-owner, not `app suspended`
    Gate g;g.up=true;g.lease.set(sh,false,t);
    check(first_answer(g,sh,t,true,true,false)=="not-owner","told S n 0, suspended gated app: not-owner before suspended");
    check(first_answer(g,sh,t,true,false,false)=="not-owner","told S n 0, active gated app: not-owner instead of the storage refusal");
    check(first_answer(g,sh,t,true,true,true)=="suspended","told S n 0, internal request of a suspended app: `app suspended` as before");
    check(first_answer(g,sh,t,true,false,true)=="storage","told S n 0, internal request of an active app: the storage refusal as before");
    check(first_answer(g,sh,t,false,false,false)=="run","told S n 0, an app without the gate flag runs as before");
    check(first_answer(g,sh,t,false,true,false)=="suspended","told S n 0, a suspended app without the gate flag: `app suspended` as before");
    check(first_answer(g,sh+1,t,true,true,false)=="suspended","another shard, never told: `app suspended` as before");
  }
  {  // the leader: S 5 1 heard just now. Nothing changes, a user-suspended app still says so
    Gate g;g.up=true;g.lease.set(sh,true,t,t+2.0);
    check(first_answer(g,sh,t+0.5,true,false,false)=="run","owned shard: the request runs");
    check(first_answer(g,sh,t+0.5,true,true,false)=="suspended","owned shard, suspended app: `app suspended` as before");
    // the S 1 ages out (deadline passed, nothing new heard): the lease is gone, so not-owner (a deposed leader, or a new one in its promotion hold)
    check(first_answer(g,sh,t+2.0,true,false,false)=="not-owner","an S n 1 that aged out (deadline): not-owner");
    check(first_answer(g,sh,t+2.0,true,true,false)=="not-owner","an S n 1 that aged out, suspended app: not-owner");
  }
  {  // protocol 1: an S 1 with no deadline is good for LeaseBoard::stale seconds
    Gate g;g.up=true;g.lease.set(sh,true,t);
    check(first_answer(g,sh,t+1.9,true,false,false)=="run","S n 1 with no deadline, 1.9 s old: runs");
    check(first_answer(g,sh,t+2.1,true,false,false)=="not-owner","S n 1 with no deadline, 2.1 s old: not-owner");
  }
  {  // the store is away (or never connected): fail closed as today, no not-owner (nothing is known about who owns the shard)
    Gate g;g.lease.set(sh,false,t);g.down();
    check(first_answer(g,sh,t,true,false,false)=="storage","disconnected, active gated app: the storage refusal as before");
    check(first_answer(g,sh,t,true,true,false)=="suspended","disconnected, suspended app: `app suspended` as before");
    Gate h;h.up=true;h.lease.set(sh,false,t);h.up=false;  // the socket dropped with the board still holding the old S 0 (down() clears it; `up` alone must also hold)
    check(first_answer(h,sh,t,true,false,false)=="storage","not up, an old S n 0 on the board: no not-owner");
  }
  {  // connected but not told yet (just after H 1): fail closed as today
    Gate g;g.up=true;
    check(first_answer(g,sh,t,true,false,false)=="storage","connected, lease not told: the storage refusal as before");
    check(first_answer(g,sh,t,true,true,false)=="suspended","connected, lease not told, suspended app: `app suspended` as before");
  }
  {  // a single box: no store-gate (store-shards 0 means no gate): nothing changes
    Gate g;g.shards=0;g.up=true;g.lease.set(sh,false,t);
    check(first_answer(g,sh,t,true,false,false)=="run","no store shards: runs");
    check(first_answer(g,sh,t,true,true,false)=="suspended","no store shards, suspended: `app suspended`");
  }
  if(failures){printf("%d failure(s)\n",failures);return 1;}
  printf("PASS not-owner: told 0, aged out (deadline and protocol 1), internal unchanged, gate flag required, disconnected and untold fail closed as before, single box unchanged\n");
  return 0;
}
