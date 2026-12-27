// Design 048 stage 1b: the policy of src/app-copies.h with injected time. No process, no cgroup.
//   c++ -std=c++17 -Wall -Wextra -Werror -o /tmp/app-copies-test test/app-copies-test.cpp && /tmp/app-copies-test
#include "../src/app-copies.h"
#include <cstdio>
using namespace appcopies;
static int failures=0;
#define CHECK(cond) do{if(!(cond)){printf("FAIL %s:%d %s\n",__FILE__,__LINE__,#cond);failures++;}}while(0)

static SpawnFacts ok_facts(){SpawnFacts f;f.app_max=4;f.host_max=3;f.eligible=true;return f;}

static void spawn_rules(){
  Tuning t;
  CHECK(may_spawn(ok_facts(),t)==Refusal::None);
  {auto f=ok_facts();f.app_max=1;CHECK(may_spawn(f,t)==Refusal::Off);}                    // the host knob at 1: nothing happens
  {auto f=ok_facts();f.eligible=false;CHECK(may_spawn(f,t)==Refusal::NotEligible);}      // no deploy flag: no copies (an absent flag means no)
  {auto f=ok_facts();f.owns_storage=true;CHECK(may_spawn(f,t)==Refusal::NotEligible);}   // capture, or Durable Objects reported
  {auto f=ok_facts();f.owner_lock=true;CHECK(may_spawn(f,t)==Refusal::NotEligible);}
  {auto f=ok_facts();f.canary=true;CHECK(may_spawn(f,t)==Refusal::NotEligible);}
  {auto f=ok_facts();f.split=true;CHECK(may_spawn(f,t)==Refusal::Split);}
  {auto f=ok_facts();f.suspended=true;CHECK(may_spawn(f,t)==Refusal::Suspended);}
  {auto f=ok_facts();f.swapping=true;CHECK(may_spawn(f,t)==Refusal::Swapping);}
  {auto f=ok_facts();f.draining=true;CHECK(may_spawn(f,t)==Refusal::Draining);}
  {auto f=ok_facts();f.crashing=true;CHECK(may_spawn(f,t)==Refusal::Crashing);}
  {auto f=ok_facts();f.live_extra=2;f.pending_extra=1;CHECK(may_spawn(f,t)==Refusal::Cap);}   // 4 copies = the primary and 3 extra
  {auto f=ok_facts();f.live_extra=2;f.pending_extra=0;CHECK(may_spawn(f,t)==Refusal::None);}
  {auto f=ok_facts();f.host_live=3;CHECK(may_spawn(f,t)==Refusal::Host);}
  {auto f=ok_facts();f.memory=0.9;CHECK(may_spawn(f,t)==Refusal::Memory);}
  {auto f=ok_facts();f.memory=0.85;CHECK(may_spawn(f,t)==Refusal::None);}
  {auto f=ok_facts();f.rate_ok=false;CHECK(may_spawn(f,t)==Refusal::Rate);}
  // The first refusal wins even when two facts refuse at once: stats report that reason.
  {auto f=ok_facts();f.app_max=1;f.eligible=false;CHECK(may_spawn(f,t)==Refusal::Off);}
  {auto f=ok_facts();f.eligible=false;f.split=true;CHECK(may_spawn(f,t)==Refusal::NotEligible);}
  {auto f=ok_facts();f.split=true;f.suspended=true;CHECK(may_spawn(f,t)==Refusal::Split);}
  {auto f=ok_facts();f.suspended=true;f.swapping=true;CHECK(may_spawn(f,t)==Refusal::Suspended);}
  {auto f=ok_facts();f.swapping=true;f.draining=true;CHECK(may_spawn(f,t)==Refusal::Swapping);}
  {auto f=ok_facts();f.draining=true;f.crashing=true;CHECK(may_spawn(f,t)==Refusal::Draining);}
  {auto f=ok_facts();f.crashing=true;f.live_extra=3;CHECK(may_spawn(f,t)==Refusal::Crashing);}
  {auto f=ok_facts();f.live_extra=3;f.host_live=3;CHECK(may_spawn(f,t)==Refusal::Cap);}
  {auto f=ok_facts();f.host_live=3;f.memory=0.9;CHECK(may_spawn(f,t)==Refusal::Host);}
  {auto f=ok_facts();f.memory=0.9;f.rate_ok=false;CHECK(may_spawn(f,t)==Refusal::Memory);}
  CHECK(auto_host_max(2)==1 && auto_host_max(16)==15 && auto_host_max(1)==1);
  CHECK(auto_app_max(2)==2 && auto_app_max(64)==16 && auto_app_max(0)==1);
}

static void trigger(){
  Tuning t;Heat h;
  // The first reading only starts the count.
  h.read(0.0,1.0,t);CHECK(h.polls==0 && !h.hot(t));
  // 85 ms of CPU in a 100 ms poll: saturated once, not yet hot.
  h.read(0.085,1.1,t);CHECK(h.polls==1 && !h.hot(t));
  h.read(0.170,1.2,t);CHECK(h.polls==2 && h.hot(t));
  // A poll with less than 80 % resets the count (a GC pause or a JSON burst in an I/O-bound app).
  h.read(0.200,1.3,t);CHECK(h.polls==0 && !h.hot(t));
  // The poll length counts: 70 ms in a 100 ms poll is not saturated, 70 ms in an 80 ms one is.
  h=Heat{};h.read(0,1.0,t);h.read(0.070,1.08,t);CHECK(h.polls==1);
  h=Heat{};h.read(0,1.0,t);h.read(0.070,1.1,t);CHECK(h.polls==0);
  // A worker held to half a core (app-cpu-max 50) is saturated at 80 % of that half: 41 ms in a 100 ms poll.
  h=Heat{};h.read(0,1.0,t,0.5);h.read(0.041,1.1,t,0.5);h.read(0.082,1.2,t,0.5);CHECK(h.hot(t));
  h=Heat{};h.read(0,1.0,t,0.5);h.read(0.030,1.1,t,0.5);CHECK(h.polls==0);
  // A copy with nothing in flight forgets its count.
  h.idle();CHECK(h.polls==0 && h.at==0);
  // A clock that went backwards (a restarted worker) is not hot.
  h=Heat{};h.read(5,1.0,t);h.read(1,1.1,t);CHECK(h.polls==0);
  // CPU time advanced, but there is no positive wall interval for a saturated poll.
  h=Heat{};h.read(0,1.0,t);h.read(1,2.0,t);h.read(2,3.0,t);CHECK(h.hot(t));
  h.read(3,3.0,t);CHECK(h.polls==0 && !h.hot(t));
  h.read(4,4.0,t);h.read(5,5.0,t);CHECK(h.hot(t));
  h.read(6,4.0,t);CHECK(h.polls==0 && !h.hot(t));

  // Spawn count: a wave of half the backlog, within the room; none without a backlog, a wait of 20 ms, heat, or while one is starting.
  CHECK(spawn_count(true,8,0.05,0,3,t)==3);   // half of 8 is 4, room is 3
  CHECK(spawn_count(true,3,0.05,0,3,t)==2);
  CHECK(spawn_count(true,1,0.05,0,3,t)==1);
  CHECK(spawn_count(false,8,0.05,0,3,t)==0);  // not hot: waiting on I/O is B18's job
  CHECK(spawn_count(true,0,0.05,0,3,t)==0);
  CHECK(spawn_count(true,8,0.01,0,3,t)==0);   // the oldest has waited under 20 ms
  CHECK(spawn_count(true,8,t.backlog_wait,0,3,t)==3);  // exactly at the wait threshold
  CHECK(spawn_count(true,8,0.05,1,3,t)==0);   // a copy is still starting
  CHECK(spawn_count(true,8,0.05,0,0,t)==0);   // no room
}

static void dispatch(){
  CHECK(inflight_limit(false,true)==8 && inflight_limit(true,true)==2 && inflight_limit(true,false)==8 && inflight_limit(false,false)==8);
  auto view=[](int index,size_t inflight,bool primary,bool busy=false,bool usable=true,size_t limit=8){View v;v.index=index;v.inflight=inflight;v.primary=primary;v.primary_busy=busy;v.usable=usable;v.limit=limit;return v;};
  // Least in flight.
  CHECK(pick({view(0,3,true),view(1,1,false),view(2,2,false)},false)==1);
  // A tie goes to the lowest index, so extra copies drain and retire.
  CHECK(pick({view(0,1,true),view(1,1,false)},false)==0);
  CHECK(pick({view(1,1,false),view(0,1,true)},false)==1);
  // ... unless the primary has trigger or socket work: then an extra copy first.
  CHECK(pick({view(0,1,true,true),view(1,1,false)},false)==1);
  CHECK(pick({view(1,1,false),view(0,1,true,true)},false)==0);
  // A copy that is full, draining or gone is skipped.
  CHECK(pick({view(0,8,true),view(1,5,false)},false)==1);
  CHECK(pick({view(0,0,true),view(1,0,false,false,false)},false)==0);
  CHECK(pick({view(0,2,true,false,true,2),view(1,2,false,false,true,2)},false)==-1);  // both clamped and full: the request waits in the queue
  // Triggers and upgrades only go to the primary.
  CHECK(pick({view(0,5,true),view(1,0,false)},true)==0);
  CHECK(pick({view(0,8,true),view(1,0,false)},true)==-1);
  CHECK(pick({},false)==-1);
}

static void retirement(){
  Tuning t;
  Life l;l.age=100;l.idle_for=11;CHECK(retire_due(l,t));
  l.idle_for=9;CHECK(!retire_due(l,t));              // not idle long enough
  l.idle_for=11;l.age=20;CHECK(!retire_due(l,t));    // under its minimum life
  l.age=t.min_life;CHECK(retire_due(l,t));
  l.age=100;l.idle_for=t.idle;CHECK(retire_due(l,t));
  l.age=t.min_life;CHECK(retire_due(l,t));            // both limits are inclusive
  l.busy=true;l.age=100;CHECK(!retire_due(l,t));     // a request, stream, socket or waitUntil keeps it
  l.busy=true;l.forced=true;CHECK(!retire_due(l,t)); // even then: forced copies drain first
  l.busy=false;l.age=1;l.idle_for=0;CHECK(retire_due(l,t));  // forced (swap, suspend, memory): at once once idle
}

static void crashes(){
  Tuning t;
  CHECK(crash_backoff(0,t)==0 && crash_backoff(2,t)==0);
  CHECK(crash_backoff(3,t)==0.5 && crash_backoff(4,t)==1 && crash_backoff(5,t)==2);
  CHECK(crash_backoff(6,t)==4 && crash_backoff(7,t)==8 && crash_backoff(8,t)==16);
  CHECK(crash_backoff(9,t)==30 && crash_backoff(10,t)==30);
  CHECK(crash_backoff(30,t)==30);
  t.crash_limit=5;
  CHECK(crash_backoff(4,t)==0 && crash_backoff(5,t)==0.5 && crash_backoff(6,t)==1);
  CHECK(crash_backoff(11,t)==30);
  CHECK(retriable("GET",false) && retriable("HEAD",false));
  CHECK(!retriable("GET",true) && !retriable("HEAD",true) && !retriable("POST",false) && !retriable("PUT",false) && !retriable("DELETE",false));
}

static void host(){
  CHECK(memory_fraction(50,100,0,0,0)==0.5);              // memory.high
  CHECK(memory_fraction(50,0,200,0,0)==0.25);             // memory.max when high is `max`
  CHECK(memory_fraction(300,100,0,0,0)==1);               // clamped
  CHECK(memory_fraction(-1,0,0,1000,250)==0.75);          // the machine's own
  CHECK(memory_fraction(-1,0,0,0,0)==0);                  // nothing readable: no pressure known
  CHECK(memory_fraction(-1,100,0,0,0)==0);                // limit known, current unreadable
  CHECK(memory_fraction(-1,100,0,1000,250)==0.75);        // fall back to machine memory
  CHECK(memory_fraction(-1,0,0,1000,1200)==0);            // available larger than total, clamped
  Rate r;
  int taken=0;for(int i=0;i<100;i++)if(r.take(1.0,50))taken++;
  CHECK(taken==10);                                        // a fifth of a second's worth at once
  CHECK(!r.take(1.0,50));
  CHECK(r.take(1.1,50));                                   // 0.1 s later: five more tokens
  Rate p;CHECK(p.peek(0,50) && p.peek(0,50));              // peek does not spend
  Rate low;
  CHECK(low.take(1,2));                                  // a low rate still has a one-token bucket
  CHECK(!low.take(1,2));
  CHECK(!low.take(1.25,2));                               // half a token is not enough
  CHECK(low.take(1.5,2));                                // the halves accumulate to one token
  CHECK(low.take(100,2));                                // long idle refills only to the cap
  CHECK(!low.take(100,2));
}

int main(){
  spawn_rules();trigger();dispatch();retirement();crashes();host();
  if(failures){printf("%d failed\n",failures);return 1;}
  printf("ok\n");return 0;
}
