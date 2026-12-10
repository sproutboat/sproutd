// The host's side of the store gate (src/gate-client.h): the three failures of the independent review of 2026-11-17 (B2, M3, M7), each against a copy
// of the logic as native-host.cpp had it at e2fe6d4 (`Old*`: the test shows the failure there) and against the fix. Portable, no dependencies:
//   c++ -std=c++17 -Wall -Wextra -Werror -o /tmp/gate-client-test test/gate-client-test.cpp && /tmp/gate-client-test
#include "../src/gate-client.h"
#include <cstdio>
#include <deque>
#include <string>

static int failures=0;
static void check(bool ok,const char* what,const std::string& detail=""){
  if(!ok){failures++;printf("FAIL %s %s\n",what,detail.c_str());}
}

// ---- native-host.cpp at e2fe6d4, reduced to the gate's counters -------------------------------------------------------------------------------
struct OldGate{
  uint64_t confirmed=0,asked=0;
  std::deque<uint64_t> gated;  // positions of held frames
  bool ask(uint64_t pos){if(pos<=asked)return false;asked=pos;return true;}                        // App::gate_ask: true = a B line goes out
  void confirm(uint64_t pos){if(pos>confirmed)confirmed=pos;while(!gated.empty() && gated.front()<=confirmed)gated.pop_front();}  // gate_confirm
  void fail(uint64_t pos){while(!gated.empty() && gated.front()<=pos)gated.pop_front();}            // gate_fail: asked stays where it is
  void clear(){gated.clear();confirmed=asked=0;}                                                   // gate_clear: worker gone
  bool passes(uint64_t pos)const{return gated.empty() && pos<=confirmed;}                           // App::receive's fast path
};
struct OldLease{
  std::vector<int8_t> v;
  void set(size_t sh,bool s){if(v.size()<=sh)v.resize(sh+1,-1);v[sh]=s?1:0;}
  bool blocked(size_t sh)const{return sh>=v.size() || v[sh]!=1;}                                    // StoreGate::blocked: no time in it
};

// the new App: what native-host.cpp does with GateClient, reduced the same way
struct NewGate{
  GateClient gc;
  std::deque<uint64_t> gated;
  double now=0;
  bool lease=true;  // the shard's lease is served (reply_may_leave's last argument); a frame is held when it is not
  bool ask(uint64_t g){gc.observe(g);if(!gc.may_ask(now))return false;return gc.ask(g);}
  void receive(uint64_t wire){const uint64_t pos=gc.lift(wire);gc.observe(pos);if(reply_may_leave(gated.empty(),pos,gc.confirmed,lease))return;gated.push_back(pos);ask(pos);}
  bool passes(uint64_t wire){const uint64_t pos=gc.lift(wire);return gated.empty() && pos<=gc.confirmed;}
  void confirm(uint64_t g){if(!gc.confirm(g))return;while(!gated.empty() && gated.front()<=gc.confirmed)gated.pop_front();}
  void fail(uint64_t g){if(g<=gc.base)return;gc.failed(g,now);while(!gated.empty() && gated.front()<=g)gated.pop_front();}
  // App::gate_fail since S11 (storage-s6-smoke): through gate_fail_plan
  void fail_held(uint64_t g){const GateFailPlan p=gate_fail_plan(!gated.empty() && gated.front()<=g,g,gc.base);if(p.ignore)return;if(p.count_failure)gc.failed(g,now);while(!gated.empty() && gated.front()<=g)gated.pop_front();}
  void new_worker(){gated.clear();gc.new_worker();}
  bool retry(uint64_t& g){return !gated.empty() && gc.reask_due(now,gated.back(),g) && gc.ask(g);}
};

int main(){
  // B2: worker 1 is at position 500 with a barrier pending; it dies; worker 2 commits 1..3; the store answers the old barrier.
  {
    OldGate o;o.ask(500);o.clear();                // W1 asked 500, then failed
    o.gated={1,2,3};o.ask(3);                      // W2's frames are held and the store is asked for 3
    o.confirm(500);                                // the answer for W1 arrives
    check(o.gated.empty() && o.passes(499),"B2 old: the late D(500) releases W2's frames and lets everything up to 500 pass unasked (this is the bug)");

    NewGate n;
    n.receive(500);n.new_worker();                 // W1: a frame at 500 asked; then W1 is gone
    n.receive(1);n.receive(2);n.receive(3);        // W2's frames: wire positions 1..3, host positions above everything W1 used
    check(n.gated.size()==3,"B2 new: W2's three frames are held");
    check(n.gc.lift(3)>500,"B2 new: W2's position 3 is numbered above W1's 500",std::to_string(n.gc.lift(3)));
    n.confirm(500);                                // the late answer for W1
    check(n.gated.size()==3,"B2 new: the late D(500) releases nothing");
    check(!n.passes(400) && !n.passes(499),"B2 new: and nothing of W2 passes unasked");
    check(n.gc.to_worker()==0,"B2 new: the worker is told nothing is confirmed");
    n.confirm(n.gc.lift(2));
    check(n.gated.size()==1 && n.gc.to_worker()==2,"B2 new: the store's answer for W2's own position releases it, in the worker's numbering");
    // a late F for the old worker does not touch the new one's gate state either
    n.fail(400);
    check(n.gated.size()==1 && n.gc.asked>=n.gc.lift(3),"B2 new: a late F for the old worker is ignored");
  }
  // M7: an F leaves a read-mostly app asking nothing: every later frame carries the same unconfirmed position.
  {
    OldGate o;o.gated={7};o.ask(7);o.fail(7);      // timeout: the frame is answered 503
    o.gated={7};                                   // the next request of the worker, a read: the same position 7
    check(!o.ask(7),"M7 old: the position is not asked again (the frame is held until the 30 s sweep: this is the bug)");

    NewGate n;n.now=10;
    n.receive(7);check(n.gc.asked==7,"M7 new: asked");
    n.fail(n.gc.lift(7));                          // F timeout
    check(n.gated.empty() && n.gc.asked==n.gc.confirmed,"M7 new: after an F nothing is outstanding");
    n.now=10.1;n.receive(7);                       // the next read, same position, inside the backoff
    check(n.gated.size()==1 && n.gc.asked==n.gc.confirmed,"M7 new: held, not asked inside the backoff");
    uint64_t g=0;
    check(!n.retry(g),"M7 new: the retry timer waits for the backoff (0.25 s)");
    n.now=10.3;
    check(n.retry(g) && g==n.gc.lift(7),"M7 new: then the held frame is asked again");
    n.fail(g);n.now=10.6;n.fail(g);                // fails again and again: the backoff doubles, up to 2 s
    check(n.gc.backoff>=0.5 && n.gc.backoff<=2.0,"M7 new: the backoff grows",std::to_string(n.gc.backoff));
    for(int i=0;i<8;i++){n.now+=3;n.receive(7);n.fail(n.gc.lift(7));}
    check(n.gc.backoff==2.0,"M7 new: and stops at 2 s",std::to_string(n.gc.backoff));
    n.now+=3;n.receive(7);
    check(n.gc.asked==n.gc.lift(7),"M7 new: a frame that arrives after the backoff asks at once");
    n.confirm(n.gc.lift(7));
    check(n.gated.empty() && n.gc.backoff==0 && n.gc.may_ask(0),"M7 new: a D clears the backoff");
  }
  // M3: the host never aged the lease; the store says S 1 every second.
  {
    OldLease o;o.set(0,true);
    check(!o.blocked(0),"M3 old: served");
    check(!o.blocked(0),"M3 old: still 'served' a minute after the last S (no time in the check: this is the bug)");

    LeaseBoard l;l.assign(0);
    check(l.state(0,0)==-1 && !l.served(0,0),"M3 new: not told yet: not served");
    l.set(0,true,100.0);
    check(l.served(0,100.0) && l.served(0,101.9),"M3 new: served while the S 1 is fresh");
    check(!l.served(0,102.1) && l.state(0,102.1)==0,"M3 new: an S 1 older than 2 s counts as 0");
    l.set(0,true,102.5);
    check(l.served(0,103.0),"M3 new: the next S 1 renews it");
    l.set(0,false,103.1);
    check(!l.served(0,103.2) && l.state(0,103.2)==0,"M3 new: an S 0 is 0 at once");
    l.set(3,true,110.0);
    check(l.size()==4 && l.state(1,110.0)==-1 && l.served(3,110.5),"M3 new: shards are independent and grow the board");
    l.clear();
    check(l.state(3,110.5)==-1,"M3 new: a lost connection forgets every lease");
  }
  // S5: gate protocol 2: `S shard 1 deadline_ms`, the host serves until the store's deadline on CLOCK_MONOTONIC and never more than `cap` after it read the line.
  {
    auto line=[](const char* text){std::vector<std::string> w;std::string cur;for(const char* p=text;;p++){if(*p==' '||!*p){w.push_back(cur);cur.clear();if(!*p)break;}else cur+=*p;}return w;};
    LeaseBoard l;l.assign(2);
    size_t sh=9;bool sv=false;double val=0;
    check(parse_lease_line(line("S 1 1 100750"),sh,sv,val) && sh==1 && sv && val==100.75,"S5: `S 1 1 100750` is shard 1, served, until second 100.75");
    l.set(sh,sv,100.0,val);
    check(l.served(1,100.7) && !l.served(1,100.76) && l.state(1,100.76)==0,"S5: the host serves until the store's deadline, not 2 s from reading it");
    // the line sat in the socket: read 0.5 s after the store sent it. The old "ms left" form would have counted the whole 750 ms from here (to 101.25).
    l.set(1,true,100.5,100.75);
    check(l.served(1,100.7) && !l.served(1,100.76),"S5: a pause between the send and the read eats into the lease, it does not stretch it");
    // a line read after its own deadline is no lease at all
    l.set(1,true,101.0,100.75);
    check(!l.served(1,101.0) && l.state(1,101.0)==0 && !l.served(1,100.9),"S5: a deadline already past is S 0");
    check(parse_lease_line(line("S 0 1 150000"),sh,sv,val) && sv && val==150.0,"S5: a deadline is read as said");
    l.set(sh,sv,200.0,val);
    check(!l.served(0,200.0) && l.state(0,200.0)==0,"S5: and one in the past of this host's clock (a clock that is not the store's) serves nothing");
    check(parse_lease_line(line("S 0 1 999999999999"),sh,sv,val) && sv,"S5: a deadline far ahead is a number");
    l.set(sh,sv,300.0,val);
    check(l.served(0,301.9) && !l.served(0,302.0) && !l.served(0,302.1),"S5: and the board counts at most the cap (2 s) after it read the line");
    l.set(0,true,400.0,400.5);
    check(l.served(0,400.4) && !l.served(0,400.5),"S5: a short deadline is not stretched to the cap");
    check(parse_lease_line(line("S 0 1"),sh,sv,val) && sv && val<0,"S5: protocol 1's `S 0 1` carries no deadline");
    l.set(sh,sv,500.0,val);
    check(l.served(0,501.9) && !l.served(0,502.1),"S5: and keeps the fixed 2 s");
    for(const char* bad:{"S 1 1 0","S 1 1 -5","S 1 1 x","S 1 1 1.5","S 1 1 ","S 1 1 1234567890123456"}){
      sh=9;sv=true;val=1;
      check(parse_lease_line(line(bad),sh,sv,val) && sh==1 && !sv,"S5: a bad number is read as S 0:",bad);
    }
    for(const char* no:{"S","S 1","S x 1","S 5000 1","S 1 2","S 1 0 5","S 1 1 5 6","D 1 1","s 1 1 5"}){
      sh=9;check(!parse_lease_line(line(no),sh,sv,val),"S5: not a lease line:",no);
    }
    check(parse_lease_line(line("S 3 0"),sh,sv,val) && sh==3 && !sv,"S5: S 3 0");
    // a newer `S 1 deadline` renews, a later `S 0` ends it at once, and a short deadline is not stretched by an older long one
    LeaseBoard m;m.assign(1);
    m.set(0,true,10.0,11.9);m.set(0,true,11.0,11.5);
    check(m.served(0,11.4) && !m.served(0,11.6),"S5: the latest line decides, not the longest");
    m.set(0,false,11.1);
    check(!m.served(0,11.2),"S5: S 0 ends it");
  }
  // S11 N1: a frame whose position is already durable leaves only on a served lease. The old fast path asked "is the lease known to be gone" (told 0, or an
  // S 1 too old), which is false while the store connection is down: nothing is known, and the frame went out.
  {
    struct World{bool up=true;LeaseBoard l;double now=100;World(){l.assign(1);}
      bool lapsed()const{return up && l.state(0,now)==0;}           // StoreGate::lapsed
      bool blocked()const{return !up || !l.served(0,now);}           // StoreGate::blocked
      void drop(){up=false;l.clear();}};
    World w;w.l.set(0,true,w.now,w.now+2.0);
    check(reply_may_leave(true,5,5,!w.blocked()),"N1: served and durable: the frame leaves");
    check(!reply_may_leave(false,5,5,!w.blocked()),"N1: an older frame is held: it waits behind it");
    check(!reply_may_leave(true,6,5,!w.blocked()),"N1: not yet durable: held");
    w.drop();
    bool old_fast=true && 5<=5 && !w.lapsed();   // the fast path before S11
    check(old_fast,"N1 old: the store connection is down, nothing is known about the lease, and the frame still leaves (this is the bug)");
    check(!reply_may_leave(true,5,5,!w.blocked()),"N1 new: the store connection is down: the frame is held");
    w.up=true;
    check(!reply_may_leave(true,5,5,!w.blocked()),"N1 new: reconnected but not told yet (-1): held");
    w.l.set(0,true,w.now,w.now+2.0);
    check(reply_may_leave(true,5,5,!w.blocked()),"N1 new: told S 1: it leaves");
    w.now+=2.5;
    check(w.lapsed() && !reply_may_leave(true,5,5,!w.blocked()),"N1 new: an S 1 gone stale: held (and the existing lapsed path fails it)");
    // a held frame whose position is durable: a `D` after the lease lapsed no longer releases it
    check(release_decision(false,false)==Release::Leave,"S11: served: the frame leaves");
    check(release_decision(false,true)==Release::Wait,"S11: store away or not told yet: it waits for the lease");
    check(release_decision(true,true)==Release::Fail,"S11: the lease lapsed (told 0, or an S 1 too old): it fails at once, as a frame that arrives then does");
    // admission: an internal request is refused exactly like a client's
    check(storage_refuses(24,true,true),"S11 admission: gated app, shard not served: refused (a client's request or a cron, alarm or queue delivery)");
    check(!storage_refuses(24,true,false),"S11 admission: served: admitted");
    check(!storage_refuses(24,false,true),"S11 admission: an app that is not gated is never refused");
    check(!storage_refuses(0,true,true),"S11 admission: no store configured: never refused");
  }
  // S11 gate_fail: a reply of a request that wrote nothing has worker position 0 = base. Held for want of a served lease, the lapsed-lease and timeout paths call gate_fail(base):
  // the old test (pos<=base: ignore) left it held for ever (the worker stayed busy, a promotion never completed).
  {
    NewGate n;n.now=50;
    n.receive(900);n.new_worker();                 // a first worker used up to 900; the next one's positions start above it
    n.lease=false;
    const uint64_t base=n.gc.base;
    n.receive(0);                                  // a read that wrote nothing: worker position 0, host position base; held (lease not served)
    check(n.gated.size()==1 && n.gated.front()==base,"gate_fail: the position-0 reply is held at base",std::to_string(n.gated.size()));
    NewGate old=n;old.fail(base);
    check(old.gated.size()==1,"gate_fail old: fail(base) ignored it: the frame stays held for ever (this is the bug)");
    n.fail_held(base);
    check(n.gated.empty(),"gate_fail new: fail(base) fails the held position-0 reply");
    check(n.gc.backoff==0 && !n.gc.failed_since_ok,"gate_fail new: and counts no failure of the worker's own commits (no backoff)");
    // a late F for a worker that is gone, with nothing held: still ignored
    n.fail_held(base-1);n.fail_held(base);
    check(n.gated.empty() && n.gc.backoff==0 && n.gc.confirmed==base,"gate_fail new: a late F at or below base with nothing held changes nothing");
    // frames above base: the failure counts, and only the held ones up to pos go
    n.receive(1);n.receive(2);n.receive(3);
    n.fail_held(base+2);
    check(n.gated.size()==1 && n.gated.front()==base+3 && n.gc.failed_since_ok && n.gc.backoff>0,"gate_fail new: F above base fails the held frames up to it and starts the backoff");
    // a held position-0 frame behind a later one: fail(base) fails only what is at or below base
    NewGate m;m.lease=false;m.receive(0);m.receive(4);
    m.fail_held(m.gc.base);
    check(m.gated.size()==1 && m.gated.front()==m.gc.base+4,"gate_fail new: only the frames at or below the position are failed");
  }
  if(failures){printf("%d failure(s)\n",failures);return 1;}
  printf("PASS gate client: B2 (late answers for a gone worker), M7 (ask again after F), M3 (the lease ages), S5 (the lease validity), S11 (N1, admission, gate_fail)\n");
  return 0;
}
