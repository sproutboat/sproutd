// Design 048, stage 1b: process copies of a busy app on one host. This header is the policy and nothing else: no process, socket, clock or cgroup is
// touched here, every time is passed in, so test/app-copies-test.cpp runs all of it on any machine. The host (native-host.cpp) feeds it what it
// sees (each copy's requests in flight, its CPU, the queue, the host's memory) and does what it answers.
//
// The shape: an app has one primary (copy 0, what has always run) and up to `app_max - 1` extra copies, each a worker process of the same
// version in its own cgroup leaf. Requests wait in the app's queue and go to the copy with the fewest in flight. An extra copy exists only
// while the app is busy on CPU: it is added when a copy's JS thread has been saturated for two polls with work waiting, and retires after
// it has been idle for `idle` seconds (never before it is `min_life` seconds old). `app_max` 1 is off: nothing in this file is reached.
#ifndef SPROUTD_APP_COPIES_H
#define SPROUTD_APP_COPIES_H
#include <algorithm>
#include <cmath>
#include <cstddef>
#include <cstdint>
#include <string>
#include <vector>

namespace appcopies {

// Why no copy was added (the counters of `stats`, and the tests).
enum class Refusal : uint8_t {None=0,Off,NotEligible,Split,Suspended,Swapping,Draining,Cap,Host,Memory,Crashing,Rate};

struct Tuning {
  long app_max=1;            // copies per app, the primary included; 1 is off
  long host_max=0;           // extra copies on the whole host at once
  double min_life=30;        // seconds an extra copy lives at least (hysteresis)
  double idle=10;            // seconds with nothing to do before an extra copy retires
  double hot_fraction=0.8;   // a copy is saturated in a poll when its JS thread used this share of the poll's wall time
  int hot_polls=2;           // ... in this many polls in a row
  double backlog_wait=0.02;  // the oldest waiting request has waited this long (seconds)
  unsigned crash_limit=3;    // extra-copy crashes in a row after which the app gets no new copies for a while
  double spawn_rate=50;      // extra copies a second the host starts at most
  double memory_spawn=0.85;  // no new copy while the host's memory use is above this share
  double memory_shed=0.92;   // above this the host retires extra copies, before any app's primary is put to sleep
};

// Hardware threads minus one on the host, at least 1: what `host-copies-max auto` means (1 on a 2-vCPU host, 15 on an AX42).
inline long auto_host_max(long hardware_threads){return std::max(1L,hardware_threads-1);}
// What `app-copies-max auto` means: one copy per hardware thread up to 16.
inline long auto_app_max(long hardware_threads){return std::min(16L,std::max(1L,hardware_threads));}

// What the host knows when it asks whether to add a copy.
struct SpawnFacts {
  long app_max=1,host_max=0;
  long live_extra=0,pending_extra=0,host_live=0;  // this app's running and starting extra copies, the host's total (starting included)
  bool eligible=false;                            // the running version's deploy said so (`deploy ... copies=1`; there is no host default) ...
  bool owns_storage=false;                        // ... and the app has no capture and has not reported Durable Objects (checked at every spawn)
  bool owner_lock=false;                          // `owner-lock on`: every worker takes the app's lock; a copy would wait for it or be denied
  bool split=false,suspended=false,swapping=false,draining=false,canary=false;
  bool crashing=false;                            // the crash back-off of the app is running
  double memory=0;                                // the host's memory use, 0..1
  bool rate_ok=true;                              // the host's spawn rate allows one more now
};
inline Refusal may_spawn(const SpawnFacts& f,const Tuning& t){
  if(f.app_max<=1)return Refusal::Off;
  if(!f.eligible || f.owns_storage || f.owner_lock || f.canary)return Refusal::NotEligible;
  if(f.split)return Refusal::Split;
  if(f.suspended)return Refusal::Suspended;
  if(f.swapping)return Refusal::Swapping;
  if(f.draining)return Refusal::Draining;
  if(f.crashing)return Refusal::Crashing;
  if(f.live_extra+f.pending_extra>=f.app_max-1)return Refusal::Cap;
  if(f.host_live>=f.host_max)return Refusal::Host;
  if(f.memory>t.memory_spawn)return Refusal::Memory;
  if(!f.rate_ok)return Refusal::Rate;
  return Refusal::None;
}

// ---- the scale-up trigger ---------------------------------------------------------------------------------------------------------------------
// One reading per copy per poll, taken only while the copy has a request in flight.
struct Heat {
  double cpu=0,at=0;int polls=0;  // the JS thread's CPU clock and the time at the last reading; saturated polls in a row
  // CPU: used SECONDS of CPU in the DT seconds since the last reading. A reading with no earlier one (at 0) only starts the count. ALLOWANCE: the share of a core
  // the worker is held to (cpu.max, `app-cpu-max`; 1 for none): a worker held to half a core is saturated when it uses 80 % of that half.
  void read(double cpu_now,double now,const Tuning& t,double allowance=1.0){
    if(at>0 && now>at && cpu_now>=cpu && cpu_now-cpu>=t.hot_fraction*allowance*(now-at))polls++;else polls=0;
    cpu=cpu_now;at=now;
  }
  void idle(){polls=0;at=0;}
  bool hot(const Tuning& t)const{return polls>=t.hot_polls;}
};
// How many copies to add now. HOT: some copy's JS thread has been saturated for hot_polls polls. BACKLOG: requests that no copy can start
// (queued ones, plus those beyond the first on a saturated copy); OLDEST: how long the oldest of them has waited. A wave starts only when no
// copy is still starting (a slow init holds the host's fork lane), and it is as large as half the backlog, within the room the caps leave.
inline long spawn_count(bool hot,size_t backlog,double oldest,long pending,long room,const Tuning& t){
  if(!hot || backlog==0 || oldest<t.backlog_wait || pending>0 || room<=0)return 0;
  return std::min<long>(room,(long)((backlog+1)/2));
}

// ---- dispatch ----------------------------------------------------------------------------------------------------------------------------------
// Requests one copy takes at once. B18's 8, but a saturated copy gets 2 while the app can still grow: a request in a saturated copy cannot move
// to another one, so the backlog stays in the app's queue, where whichever copy frees first takes it. At the cap (or the host's budget) the
// clamp is off, so being at the cap never makes more refusals than a single worker would.
constexpr size_t MAX_INFLIGHT=8,CLAMPED_INFLIGHT=2;
inline size_t inflight_limit(bool hot,bool can_grow){return hot && can_grow?CLAMPED_INFLIGHT:MAX_INFLIGHT;}

struct View {
  bool usable=false;      // running, not draining, not waiting for a swap
  size_t inflight=0,limit=MAX_INFLIGHT;
  bool primary=false,primary_busy=false;  // the primary also runs triggers and WebSockets: ties favour an extra copy while it has such work
  int index=0;
};
// The copy that takes the next request, or -1: the least in flight among those with room; ties go to an extra copy before the primary while the
// primary has trigger or socket work, and otherwise to the lowest index, so that extra copies drain and retire. PRIMARY_ONLY: a trigger or a
// WebSocket upgrade, which only the primary runs.
inline int pick(const std::vector<View>& copies,bool primary_only){
  int best=-1;
  for(size_t i=0;i<copies.size();i++){
    const View& c=copies[i];
    if(!c.usable || c.inflight>=c.limit)continue;
    if(primary_only && !c.primary)continue;
    if(best<0){best=(int)i;continue;}
    const View& b=copies[(size_t)best];
    if(c.inflight!=b.inflight){if(c.inflight<b.inflight)best=(int)i;continue;}
    // a tie
    const bool prefer_extra=(b.primary && b.primary_busy && !c.primary) || (c.primary && c.primary_busy && !b.primary);
    if(prefer_extra){if(!c.primary)best=(int)i;continue;}
    if(c.index<b.index)best=(int)i;
  }
  return best;
}

// ---- retirement ---------------------------------------------------------------------------------------------------------------------------------
struct Life {
  double age=0,idle_for=0;
  bool busy=false;          // a request in flight, a stream, waitUntil work or an open socket
  bool forced=false;        // the app is suspended, swapping, draining or no longer eligible, or the host is short of memory: no hysteresis
};
inline bool retire_due(const Life& l,const Tuning& t){
  if(l.busy)return false;
  if(l.forced)return true;
  return l.age>=t.min_life && l.idle_for>=t.idle;
}

// ---- crashes ------------------------------------------------------------------------------------------------------------------------------------
// After crash_limit extra-copy crashes with no good reply between, the app gets no new copies for a back-off that doubles from 0.5 s to 30 s.
inline double crash_backoff(unsigned crashes,const Tuning& t){
  if(crashes<t.crash_limit)return 0;
  return std::min(30.0,0.5*(double)(1u<<std::min(crashes-t.crash_limit,6u)));
}
// A request that was in flight on a copy that crashed is run again, once, only if running it twice is harmless: GET or HEAD with no body, not
// a WebSocket upgrade, not a trigger, and not one that has been retried. A request that hit its own deadline is never retried.
inline bool retriable(const std::string& method,bool has_body){return !has_body && (method=="GET" || method=="HEAD");}

// ---- the host ---------------------------------------------------------------------------------------------------------------------------------
// Memory use as a share of the daemon's slice: against memory.high when it is a number, else memory.max, else (neither is set: a bench box) the
// machine's, from /proc/meminfo's total and available. Anything unreadable is 0 (no pressure known).
inline double memory_fraction(double current,double high,double max,double total,double available){
  const double limit=high>0?high:max>0?max:0;
  if(limit>0 && current>=0)return std::min(1.0,current/limit);
  if(total>0 && available>=0)return std::min(1.0,std::max(0.0,(total-available)/total));
  return 0;
}
// A token bucket for the host's spawn rate (extra copies a second).
struct Rate {
  double tokens=-1,at=0;
  bool take(double now,double per_second){
    const double cap=std::max(1.0,per_second/5);  // a fifth of a second's worth at once
    tokens=tokens<0?cap:std::min(cap,tokens+(now-at)*per_second);at=now;
    if(tokens<1)return false;
    tokens-=1;
    return true;
  }
  bool peek(double now,double per_second)const{Rate r=*this;return r.take(now,per_second);}
};

}  // namespace appcopies
#endif
