// What the frontend accepts of a worker's reply (src/reply-rules.h): a header name is a token, a value holds no CR, LF or NUL, the headers that frame
// or switch the connection are the host's, a Content-Length is digits, 1xx other than 101 is refused, and which statuses have no body. Portable C++:
//   c++ -std=c++17 -Wall -Wextra -Werror -o /tmp/reply-rules-test test/reply-rules-test.cpp && /tmp/reply-rules-test
#include "../src/reply-rules.h"
#include <cstdio>
#include <string>

static int failures=0;
static void check(bool ok,const char* what){if(!ok){failures++;printf("FAIL %s\n",what);}}
using namespace reply_rules;

int main(){
  check(name_ok("content-type") && name_ok("X-Custom_1") && name_ok("a.b~c"),"ordinary names are tokens");
  check(!name_ok("") && !name_ok("a b") && !name_ok("a:b") && !name_ok("a\r\nb") && !name_ok(std::string("a\0b",3)) && !name_ok("a\"b") && !name_ok("a,b"),"a name with a space, a colon, a control byte or a separator is not");
  check(value_ok("text/html; charset=utf-8") && value_ok("") && value_ok("caf\xc3\xa9") && value_ok("a\tb"),"values: text, empty, obs-text and a tab are fine");
  check(!value_ok("a\r\nContent-Length: 0") && !value_ok("a\nb") && !value_ok("a\rb") && !value_ok(std::string("a\0b",3)),"values: CR, LF and NUL are refused anywhere in the value");
  check(!value_ok("x\r\n\r\nHTTP/1.1 200 OK\r\n\r\nowned"),"values: a whole second response in one value is refused");

  check(host_owned("Transfer-Encoding") && host_owned("connection") && host_owned("KEEP-ALIVE") && host_owned("upgrade") && host_owned("Proxy-Connection") && host_owned("te") && host_owned("trailer"),"the framing and connection headers are the host's, whatever the case");
  check(!host_owned("content-type") && !host_owned("content-length") && !host_owned("sec-websocket-protocol") && !host_owned("x-te"),"other headers are not (a content-length is handled by the declared-length rule)");

  check(edge_owned("sb-not-owner") && edge_owned("SB-Draining") && edge_owned("sb-hops") && edge_owned("Sb-Forwarded") && edge_owned("sb-edge-refused") && edge_owned("sb-"),"every sb- header is the host's and the edge's, whatever the case (FD-1, contract C2)");
  check(!edge_owned("x-sb-cpu-ms") && !edge_owned("sb") && !edge_owned("s-b-x") && !edge_owned("sbx-foo") && !edge_owned("content-type") && !edge_owned(""),"other headers are not");

  check(is("Content-Length","content-length") && is("CONTENT-LENGTH","content-length") && !is("content-lengths","content-length") && !is("content-lengt","content-length"),"names compare without case and exactly");

  check(declared_length("0")==0 && declared_length("12345")==12345 && declared_length("999999999999999999")==999999999999999999LL,"a declared length is digits");
  check(declared_length("")==-2 && declared_length("-1")==-2 && declared_length("1 ")==-2 && declared_length("1,2")==-2 && declared_length("0x10")==-2 && declared_length("+5")==-2 && declared_length("1e3")==-2,"anything else is refused");
  check(declared_length("1000000000000000000")==-2,"a length that does not fit 18 digits is refused");

  check(status_ok(200) && status_ok(204) && status_ok(304) && status_ok(404) && status_ok(599) && status_ok(101),"final statuses and 101 pass");
  check(!status_ok(100) && !status_ok(102) && !status_ok(103) && !status_ok(199) && !status_ok(600) && !status_ok(0) && !status_ok(99),"interim statuses other than 101 and anything outside 100..599 do not");

  check(bodyless(204,false) && bodyless(304,false) && bodyless(200,true) && bodyless(404,true) && bodyless(101,false),"no body: 204, 304, 101 and any HEAD answer");
  check(!bodyless(200,false) && !bodyless(404,false) && !bodyless(500,false) && !bodyless(206,false),"every other answer has one");

  if(failures){printf("%d failed\n",failures);return 1;}
  printf("ok\n");return 0;
}
