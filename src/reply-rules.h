// What the frontend accepts of a worker's reply before it writes it onto a client connection. The edge keeps connections to the frontend open
// and sends any tenant's next request down any of them, so a reply must never put a byte on the wire that it did not frame itself: a header name is a token, a
// value holds no CR, LF or NUL, the headers that frame or switch the connection are the host's to write, and a status that has no body gets none.
// Header-only and free of everything else in native-host.cpp so test/reply-rules-test.cpp can compile it alone.
#pragma once
#include <cstddef>
#include <cstring>
#include <string_view>
#include <strings.h>

namespace reply_rules {

// RFC 9110 token characters.
inline bool token_char(unsigned char c){
  if(c>='0' && c<='9') return true;
  if((c>='a' && c<='z') || (c>='A' && c<='Z')) return true;
  return c && strchr("!#$%&'*+-.^_`|~",c);
}
inline bool name_ok(std::string_view name){
  if(name.empty()) return false;
  for(unsigned char c:name) if(!token_char(c)) return false;
  return true;
}
// A value that cannot end its own line or the message: no CR, no LF, no NUL (anything else, obs-text included, is the application's to send).
inline bool value_ok(std::string_view value){
  for(unsigned char c:value) if(c=='\r' || c=='\n' || !c) return false;
  return true;
}
inline bool is(std::string_view name,const char* lower){
  const size_t n=strlen(lower);
  return name.size()==n && !strncasecmp(name.data(),lower,n);
}
// Headers that frame the message or change what the connection is: the host writes them (uWS adds the length or the chunking; a 101 is its own path),
// a worker does not.
inline bool host_owned(std::string_view name){
  return is(name,"transfer-encoding") || is(name,"connection") || is(name,"keep-alive") || is(name,"upgrade") || is(name,"proxy-connection") || is(name,"te") || is(name,"trailer");
}
// The `sb-` headers (design 135, contract C2: `sb-not-owner`, `sb-forwarded`, `sb-edge-refused`, `sb-draining` and any later one) are set by the host or the edge
// and read by the edge as facts about the request ("nothing ran here"). A worker that sends one could make the edge replay a request that ran, or park it: dropped.
inline bool edge_owned(std::string_view name){
  return name.size()>=3 && !strncasecmp(name.data(),"sb-",3);
}
// A Content-Length the worker declares: digits only, at most 18 of them (so it fits a long long), else -2. Returns the number.
inline long long declared_length(std::string_view value){
  if(value.empty() || value.size()>18) return -2;
  long long n=0;
  for(unsigned char c:value){if(c<'0' || c>'9') return -2;n=n*10+(c-'0');}
  return n;
}
// 100 to 199 other than 101 are interim: a worker cannot send one as a final answer, and the host forwards none.
inline bool status_ok(unsigned status){return status>=200 ? status<=599 : status==101;}
// The statuses that have no message body, and a HEAD answer: whatever the worker wrote after the headers is not sent.
inline bool bodyless(unsigned status,bool head){return head || status==204 || status==304 || status==101;}

}
