// Per-app counters (src/app-stats.h). Portable, no dependencies:
//   c++ -std=c++17 -O2 -Wall -Wextra -Werror -o /tmp/app-stats-test test/app-stats-test.cpp && /tmp/app-stats-test
// With --bench it also times the request path's added work (what the throughput gate of plan 019 bounds from below).
#include "../src/app-stats.h"
#include <chrono>
#include <cstdio>
#include <cstring>

static int failures=0;
static void check(bool ok,const char* what,const std::string& detail=""){
  if(!ok){failures++;printf("FAIL %s %s\n",what,detail.c_str());}
}
static std::string esc(const std::string& t){return "\""+t+"\"";}

int main(int argc,char** argv){
  using namespace appstats;
  check(request_rate(10,16,2.0)==3.0 && request_rate(16,10,2.0)==0.0 && request_rate(10,12,0.0)==0.0,"request rate uses monotonic sample interval");
  check(request_rate_text(2.26)=="2.3" && request_rate_text(0)=="0.0","request rate formatting");
  check(cpu_percent(100,150,100.0,1.0)==50.0 && cpu_percent(0,250,100.0,1.0)==250.0 && cpu_percent(100,100,100.0,2.0)==0.0 && cpu_percent(0,50,100.0,2.0)==25.0,"cpu percent is the CPU time gained over the time between two reads");
  check(cpu_percent(150,100,100.0,1.0)==-1.0 && cpu_percent(-1,100,100.0,1.0)==-1.0 && cpu_percent(0,100,100.0,0.0)==-1.0 && cpu_percent(0,100,0.0,1.0)==-1.0,"cpu percent has no figure without two usable reads");
  check(cpu_percent_text(12.34)=="12.3%" && cpu_percent_text(0)=="0.0%" && cpu_percent_text(250)=="250.0%" && cpu_percent_text(-1)=="-","cpu percent formatting");
  // Buckets: at or under the bound is in the bucket; 0.5 ms is bucket 0, just over is 1, over 10 s is the last.
  check(bucket(0)==0 && bucket(500)==0 && bucket(501)==1 && bucket(1000)==1 && bucket(2000)==2,"low buckets");
  check(bucket(5000)==3 && bucket(25000)==5 && bucket(10000000)==13 && bucket(10000001)==14,"high buckets");
  check(outcome_index("ok")==0 && outcome_index("exception")==1 && outcome_index("exceededCpu")==2 && outcome_index("exceededWallTime")==3,"outcomes a");
  check(outcome_index("canceled")==4 && outcome_index("rateLimited")==5 && outcome_index("suspended")==6 && outcome_index("unavailable")==7 && outcome_index("queueFull")==8,"outcomes b");
  check(outcome_index(nullptr)==7 && outcome_index("somethingNew")==7 && outcome_index("exceededMemory")==7,"unknown outcome counts as unavailable");
  check(status_class(200)==2 && status_class(404)==4 && status_class(503)==5 && status_class(101)==1 && status_class(0)==0 && status_class(99)==0 && status_class(600)==0,"status classes");

  // A driven load: 200 x 5, 404 x 2, a 500 exception, a 503 refusal and one client that left; counts must match exactly.
  Counters c;
  for(int i=0;i<5;i++)c.request(200,"ok",800);
  for(int i=0;i<2;i++)c.request(404,"ok",3000);
  c.request(500,"exception",120000);c.request(503,"queueFull",20);c.request(0,"canceled",5000000);
  check(c.req==10,"requests");
  check(c.st[2]==5 && c.st[4]==2 && c.st[5]==2 && c.st[0]==1,"status counts");
  check(c.out[0]==7 && c.out[1]==1 && c.out[8]==1 && c.out[4]==1,"outcome counts");
  check(c.dur[0]==1 && c.dur[1]==5 && c.dur[3]==2 && c.dur[8]==1 && c.dur[12]==1,"duration histogram");
  check(c.dur_us==5*800+2*3000+120000+20+5000000,"duration sum");
  uint64_t total=0;for(int i=0;i<BUCKETS;i++)total+=c.dur[i];
  check(total==c.req,"every request is in exactly one bucket");
  // The CPU histogram counts only requests that carry a CPU time: 0.2 ms, 3 ms x2, 1.2 s; one with no stamp is in no bucket.
  Counters k;
  k.request(200,"ok",900,200);k.request(200,"ok",900,3000);k.request(200,"ok",900,3000);k.request(200,"ok",900,1200000);k.request(200,"ok",900);
  check(k.rcpu[0]==1 && k.rcpu[3]==2 && k.rcpu[11]==1 && k.rcpu_us==200+6000+1200000,"cpu histogram and sum");
  uint64_t cpu_n=0;for(int i=0;i<BUCKETS;i++)cpu_n+=k.rcpu[i];
  check(cpu_n==4 && k.req==5 && c.rcpu_us==0,"a request without a cpu time is not in the cpu histogram");
  check(counters_json(k).find("\"rcpu\":[1,0,0,2,0,0,0,0,0,0,0,1,0,0,0],\"rcpu_us\":1206200}")!=std::string::npos,"json rcpu");
  c.trigger(true,true);c.trigger(true,false);c.trigger(false,true);c.trigger(false,false);c.trigger(false,false);
  check(c.trig[0]==1 && c.trig[1]==1 && c.trig[2]==1 && c.trig[3]==2,"trigger counts");
  c.woke(7000);c.woke(300000);
  check(c.wakes==2 && c.wake[4]==1 && c.wake[9]==1 && c.wake_us==307000,"wake counts");
  AppStats wakes;wakes.request_woke(10.0);wakes.request_woke(69.999);wakes.request_woke(70.0);
  check(wakes.recent_request_wakes(70.0)==2 && wakes.recent_request_wakes(129.999)==1 && wakes.recent_request_wakes(130.0)==0,"request wakes use the rolling last 60 monotonic seconds");

  std::string j=counters_json(c);
  check(j.find("\"req\":10,")==1 && j.find("\"st\":[1,0,5,0,2,2]")!=std::string::npos,"json status",j);
  check(j.find("\"trig\":[1,1,1,2]")!=std::string::npos && j.find("\"wakes\":2")!=std::string::npos && j.back()=='}',"json trig",j);

  // The ring keeps the last RING events and numbers them, so a resent batch can be recognised; messages are cut.
  Rings r;
  for(int i=0;i<30;i++){Event e;e.at_ms=1000+i;e.status=500;e.ms=1.5;e.outcome="exception";e.message=i==29?std::string(500,'x'):"boom";Rings::push(r.exc,r.exc_seq,std::move(e));}
  check(r.exc.size()==(size_t)RING && r.exc.front().seq==11 && r.exc.back().seq==30,"ring keeps the newest 20",std::to_string(r.exc.size()));
  check(r.exc.back().message.size()==MESSAGE_MAX,"message cut");
  std::string ev=events_json(r.exc,esc);
  check(ev.front()=='[' && ev.back()==']' && ev.find("\"seq\":30")!=std::string::npos && ev.find("\"seq\":10,")==std::string::npos,"events json");

  AppStats quiet;check(!quiet.rings && quiet.rev==0,"an app with no events allocates no ring");

  if(argc>1 && !strcmp(argv[1],"--bench")){
    // Added work per request: increments plus the revision bump, on cache-hot data. A sprout's request costs about 500 us of CPU in sproutd.
    static uint64_t rev=0;AppStats s;volatile int sink=0;const long n=50000000;
    const char* outcomes[]={"ok","ok","ok","exception","unavailable"};const int statuses[]={200,200,404,500,503};
    auto t0=std::chrono::steady_clock::now();
    for(long i=0;i<n;i++){s.c.request(statuses[i%5],outcomes[i%5],(uint64_t)(i%7)*900);s.rev=++rev;}
    auto t1=std::chrono::steady_clock::now();
    sink=(int)s.c.req;(void)sink;
    printf("counter work per request: %.1f ns (%ld requests)\n",std::chrono::duration<double,std::nano>(t1-t0).count()/n,n);
  }
  if(failures){printf("%d failed\n",failures);return 1;}
  printf("ok\n");return 0;
}
