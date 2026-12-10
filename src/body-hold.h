// A request body still arriving keeps its app awake: App::incoming counts those bodies, and a worker with
// one is never reaped. The frontend takes the hold when it accepts the request and releases it exactly once,
// on whichever comes first: the last chunk, the client going away (onAborted), or the response completing.
//
// The last case is not optional. uWS forgets onAborted as soon as a response has ended (markDone), so a
// client that got its answer and then closed mid-body was never seen leaving, and one that kept the
// connection open dribbling bytes held the app awake for as long as it liked. Once the response is out,
// nothing reads the rest of the body (App::responded fails it), so it no longer counts.
//
// Header-only and free of uWS so the rule is unit-tested on its own (test/body-hold-test.cpp).
#pragma once
#include <cstddef>

namespace bodyhold {

struct Hold {
  size_t* count=nullptr;
  // Count one more body on COUNTER (an app's `incoming`). A hold already taken is not taken twice.
  void take(size_t& counter){if(count)return;count=&counter;++counter;}
  // Give the hold back; true when this call was the one that did. Any later call is a no-op, so the
  // abort, the last chunk and the response may all call it in any order, including re-entrantly
  // (res->close() runs onAborted before it returns).
  bool release(){if(!count)return false;size_t* c=count;count=nullptr;if(*c)--*c;return true;}
  bool held()const{return count!=nullptr;}
};

}  // namespace bodyhold
