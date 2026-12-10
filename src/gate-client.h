// The host's side of the store's acknowledgement gate (design 029 section 3.2), as plain state: no sockets, no clock of its own (the caller passes
// `now` in seconds), so test/gate-client-test.cpp can compile it alone. native-host.cpp holds one GateClient per app and one LeaseBoard for the
// store connection.
//
// Three rules from the independent review of 2026-11-17 live here:
//  B2  A worker's commit counter restarts at 0 in every worker process, and the store answers `D app position` for the number it was asked. A late
//      answer for a worker that is gone must not release the next worker's frames. The host therefore numbers positions itself, for ever upward:
//      the position on the wire is `base + the worker's own`, and `base` moves to the highest number ever asked or seen when a worker is replaced
//      (`new_worker`). Nothing about the store protocol changes. (The review suggested a generation nonce in B/D/F; this needs no change in the store
//      and an old store keeps working.)
//  M7  After an `F` the host asks again: the next frame that is held (or the retry timer, with a short backoff) sends a new `B`. It used to leave
//      `asked` above `confirmed`, so a read-mostly app held every later frame for 30 s without asking anything.
//  M3  The store says `S shard 1` every second; the host counts the lease from the moment it heard it and treats an `S 1` older than `stale` seconds
//      as 0, so a store that stops talking while its socket stays open (a hung fsync, a stopped process) no longer leaves the host serving on a lease
//      that ran out.
//  S5  Gate protocol 2 (design 059 S5): the host says `V 2` as its first line, and the store then tells it `S shard 1 <deadline_ms>`: the moment the lease ends,
//      in milliseconds on CLOCK_MONOTONIC. The store and the host are two processes of one box (the gate is a unix socket, no container or VM between them
//      has its own monotonic clock), so the two read the same clock. The host serves until that moment and never more than `cap` (2 s) after it read the
//      line: a pause between the store's send and the host's read (a stalled loop, a VM paused for a while) eats into the lease instead of stretching it,
//      which a "ms left" would have done. A deadline that is already past is `S 0`; one that is further away than `cap` is counted as `cap` (a clock
//      that is not the store's: fail short, never long). A store of protocol 1 says `S shard 1` and the host counts `stale`, as before. The store refuses a host that says no `V 2`: it tells it `S shard 0` for ever, so an old
//      host serves nothing instead of dropping the fourth word and serving on a lease it never learned (the one-way step: see design 059 7.2).
//  S11 N1  A reply of a gated app leaves at once only while the lease is *served*: the store is connected and said `S shard 1` recently. It used to leave
//      unless the lease was known to be gone (`!lapsed`), and a store connection that was down knows nothing: replies went out on a lost lease. Now a frame
//      is held when the lease is not served, and it leaves when the lease comes back (or fails after store_gate_fail seconds).
//  S11 admission  Cron, alarm and queue deliveries (internal requests) are refused without the lease at admission, like a client's request (user decision
//      2026-11-17): they used to skip the check, and ran a gated app's storage with no lease.
#pragma once
#include <algorithm>
#include <cstdint>
#include <cstdlib>
#include <string>
#include <vector>

struct GateClient{
  uint64_t base=0;       // added to the worker's own positions (never decreases)
  uint64_t high=0;       // the highest host-numbered position asked or seen
  uint64_t confirmed=0;  // everything up to this is durable (host numbering)
  uint64_t asked=0;      // the highest position a `B` was sent for since the last answer reset
  double retry_at=0,backoff=0;
  bool failed_since_ok=false;
  // the position the host uses for the worker's own `pos`
  uint64_t lift(uint64_t pos)const{return base+pos;}
  // what the worker is told is confirmed: its own numbering again
  uint64_t to_worker()const{return confirmed>base?confirmed-base:0;}
  // A frame (or a `gate` note) with this position was seen.
  void observe(uint64_t g){high=std::max(high,g);}
  // True when a `B g` must be sent now.
  bool ask(uint64_t g){observe(g);if(g<=asked)return false;asked=g;return true;}
  // The store said everything up to g is durable. True when that moves `confirmed`.
  bool confirm(uint64_t g){if(g<=confirmed)return false;confirmed=g;asked=std::max(asked,confirmed);backoff=0;failed_since_ok=false;return true;}
  // The store failed everything up to g (timeout, deposed, busy, unavailable): what was held for it is dropped by the caller; the next held frame asks
  // again, after a short backoff (0.25 s, doubling to 2 s). `confirmed` does not move.
  void failed(uint64_t g,double now){
    (void)g;asked=confirmed;failed_since_ok=true;
    backoff=backoff<=0?0.25:std::min(2.0,backoff*2);retry_at=now+backoff;
  }
  // May a newly held frame ask now? After an `F` it waits for the backoff.
  bool may_ask(double now)const{return !failed_since_ok || now>=retry_at;}
  // Frames are still held and nothing is outstanding at the store (an `F` dropped the older ones): the newest held position to ask for, when due.
  bool reask_due(double now,uint64_t newest_held,uint64_t& g)const{
    if(newest_held<=confirmed || asked>=newest_held || now<retry_at)return false;
    g=newest_held;return true;
  }
  // The worker is replaced, gone, asleep or failed: its frames are dropped by the caller; positions of the next worker start above everything the
  // old one ever used.
  void new_worker(){high=std::max({high,asked,confirmed});base=high;confirmed=asked=base;backoff=0;retry_at=0;failed_since_ok=false;}
};

// The read lease of each shard as the store last told it, and until when. -1: not told yet; 0: not served here; 1: served here.
struct LeaseBoard{
  std::vector<int8_t> v;
  std::vector<double> until;  // seconds on the host's monotonic clock: the last `S 1` of each shard is good before this
  double stale=2.0;  // seconds an `S 1` with no deadline (gate protocol 1) stays good (the store says it every second)
  static constexpr double cap=2.0;  // seconds: a deadline is never counted past this after the line was read (the store's own cap is the same)
  void clear(){std::fill(v.begin(),v.end(),(int8_t)-1);std::fill(until.begin(),until.end(),0.0);}
  void assign(size_t n){v.assign(n,-1);until.assign(n,0.0);}
  size_t size()const{return v.size();}
  // `deadline`: the second (on this host's CLOCK_MONOTONIC) the store said the lease ends (gate protocol 2), or a negative number for an `S 1` that says none
  // (protocol 1: `stale` from `now`). `now` is when the line was read. Served only while `now < deadline`, and never past `now + cap`.
  void set(size_t shard,bool served,double now,double deadline=-1){
    if(v.size()<=shard){v.resize(shard+1,-1);until.resize(shard+1,0.0);}
    const double end=deadline<0?now+stale:std::min(deadline,now+cap);
    v[shard]=(served && end>now)?1:0;until[shard]=end;
  }
  // 1 served here and heard recently, 0 not served (told so, or the `S 1` is too old), -1 not told yet
  int state(size_t shard,double now)const{
    if(shard>=v.size() || v[shard]<0)return -1;
    if(v[shard]==1 && now>=until[shard])return 0;
    return v[shard];
  }
  bool served(size_t shard,double now)const{return state(shard,now)==1;}
};

// One `S` line of the store: `S shard 0`, `S shard 1` (protocol 1) or `S shard 1 deadline_ms` (protocol 2: milliseconds on CLOCK_MONOTONIC). Returns false for a line
// that is not one. `deadline` is -1 when the line says none, else the deadline in seconds. An `S 1` whose number is not a plain positive count of milliseconds is read as
// `S 0` (fail closed), and so is `S 1 0`.
inline bool parse_lease_line(const std::vector<std::string>& w,size_t& shard,bool& served,double& deadline){
  if(w.empty() || w[0]!="S" || (w.size()!=3 && w.size()!=4))return false;
  char* e=nullptr;const unsigned long sh=strtoul(w[1].c_str(),&e,10);
  if(w[1].empty() || !e || *e || sh>=4096)return false;
  if(w[2]!="0" && w[2]!="1")return false;
  shard=sh;deadline=-1;
  if(w[2]=="0"){served=false;return w.size()==3;}  // `S shard 0 x` is not a line
  served=true;
  if(w.size()==3)return true;
  const std::string& n=w[3];
  bool digits=!n.empty() && n.size()<=15;  // 10^15 ms is 31,000 years of uptime
  for(char c:n)if(c<'0' || c>'9')digits=false;
  const unsigned long long ms=digits?strtoull(n.c_str(),nullptr,10):0;
  if(!digits || ms==0){served=false;return true;}
  deadline=(double)ms/1000.0;
  return true;
}

// S11: what App::gate_fail does with a failure at `pos` (host numbering) for a worker whose positions start at `base`. A reply of a request
// that wrote nothing carries worker position 0, which the host numbers as `base` itself, so a frame held at or below `pos` is failed whatever `pos` is; `pos <= base` with
// nothing held is an answer for a worker that is gone and is ignored (B2). Only a `pos` above `base` is a failure of this worker's own commits (the backoff).
struct GateFailPlan{bool ignore,count_failure;};
inline GateFailPlan gate_fail_plan(bool held_at_or_below,uint64_t pos,uint64_t base){return {pos<=base && !held_at_or_below,pos>base};}
// N1: may a held-or-not frame of a gated app leave now? Nothing older is held, everything up to its position is durable, and the lease is served.
inline bool reply_may_leave(bool nothing_held,uint64_t pos,uint64_t confirmed,bool lease_served){return nothing_held && pos<=confirmed && lease_served;}
// What to do with a held frame whose position is durable (the store confirmed it): leave when the lease is served now, fail when the lease is known to be gone
// (told 0, or an `S 1` too old), and wait while nothing is known (the store is away, or has not told the lease since it came back). A `D` that arrives after the
// lease lapsed used to release the frame anyway.
enum class Release{Wait,Leave,Fail};
inline Release release_decision(bool lapsed,bool blocked){return lapsed?Release::Fail:blocked?Release::Wait:Release::Leave;}
// Admission of a request (a client's or an internal one) of an app: refused when the app is gated by a store and this host does not serve its shard now
// (the store is away, silent, never told, or told 0).
inline bool storage_refuses(long store_shards,bool app_gated,bool blocked){return store_shards>0 && app_gated && blocked;}
// FD-1 (design 135): a client's request of a gated app is answered "not the owner" (503, `sb-not-owner: <shard>`) when the store is connected and this host's
// read lease of the app's shard is known to be gone (`lapsed`: told `S n 0`, or an `S n 1` that aged out). The answer means "this box cannot serve this shard right
// now; nothing ran", not "another box leads it": the leader itself answers it for its own shard while its store is stalled for 1 to 2 s (the `S 1` ages out), and the
// edge then parks and retries. It is checked before `app suspended`, because a follower suspends every app of a shard it does not lead, and the edge must tell "nothing
// ran here" from a real refusal. Not while the store is away or has not told the lease yet (`lapsed` is false then: today's fail-closed answers stay), never for an
// app without the gate flag, and never for an internal request (a cron, alarm or queue delivery has no edge to bounce it). The cheap checks come first: `lapsed` (a
// shard hash, a clock read) is only asked for a client's request of a gated app.
template<class Lapsed> inline bool not_owner_refuses(bool internal,bool app_gated,Lapsed&& lapsed){return !internal && app_gated && lapsed();}
