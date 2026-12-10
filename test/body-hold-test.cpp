// The release-once rule of src/body-hold.h: a request body's hold on its app's `incoming` count goes back
// exactly once, whichever of the last chunk, the client leaving and the response completing comes first.
//   c++ -std=c++17 -Wall -Wextra -Werror -o /tmp/body-hold-test test/body-hold-test.cpp && /tmp/body-hold-test
#include "../src/body-hold.h"
#include <cstdio>
using bodyhold::Hold;
static int failures=0;
#define CHECK(cond) do{if(!(cond)){printf("FAIL %s:%d %s\n",__FILE__,__LINE__,#cond);failures++;}}while(0)

// The frontend's three ways a body stops counting (src/native-host.cpp: onData's last chunk, onAborted, App::responded).
enum Event {LastChunk,ClientLeft,ResponseDone};
static bool fire(Hold& h,Event){return h.release();}

int main(){
  {size_t incoming=0;Hold h;CHECK(!h.held());h.take(incoming);CHECK(h.held() && incoming==1);
   h.take(incoming);CHECK(incoming==1);  // taken once
   CHECK(h.release() && incoming==0 && !h.held());CHECK(!h.release() && incoming==0);}
  // The bug: the app answers early, uWS forgets onAborted, the client closes mid-body. The response's
  // completion must have released it; the close that follows (if uWS reported it) must not release twice.
  {size_t incoming=0;Hold h;h.take(incoming);CHECK(fire(h,ResponseDone));CHECK(incoming==0);CHECK(!fire(h,ClientLeft));CHECK(!fire(h,LastChunk));CHECK(incoming==0);}
  // Every order of the three events releases exactly once.
  const Event orders[6][3]={{LastChunk,ClientLeft,ResponseDone},{LastChunk,ResponseDone,ClientLeft},{ClientLeft,LastChunk,ResponseDone},
                            {ClientLeft,ResponseDone,LastChunk},{ResponseDone,LastChunk,ClientLeft},{ResponseDone,ClientLeft,LastChunk}};
  for(auto& order:orders){size_t incoming=0;Hold h;h.take(incoming);int released=0;for(Event e:order)released+=fire(h,e);CHECK(released==1 && incoming==0);}
  // Bodies of other requests on the same app are untouched by one request's releases.
  {size_t incoming=0;Hold a,b,c;a.take(incoming);b.take(incoming);c.take(incoming);CHECK(incoming==3);
   a.release();a.release();CHECK(incoming==2);b.release();CHECK(incoming==1);c.release();c.release();CHECK(incoming==0);}
  // A hold never taken (a trigger, a refused request) releases nothing.
  {size_t incoming=5;Hold h;CHECK(!h.release() && incoming==5);}
  // A count already at zero (a bookkeeping bug elsewhere) does not wrap to SIZE_MAX, which would keep the app awake forever.
  {size_t incoming=0;Hold h;h.take(incoming);incoming=0;CHECK(h.release() && incoming==0);}
  printf("%s: %d failure(s)\n",failures?"FAIL":"PASS",failures);
  return failures?1:0;
}
