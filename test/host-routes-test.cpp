// Host routing by longest route-key prefix (src/host-routes.h). Portable, no dependencies:
//   c++ -std=c++17 -Wall -Wextra -Werror -o /tmp/host-routes-test test/host-routes-test.cpp && /tmp/host-routes-test
#include "../src/host-routes.h"
#include <cstdio>
#include <unordered_map>

static int failures=0;
static void check(bool ok,const char* what,const std::string& detail=""){
  if(!ok){failures++;printf("FAIL %s %s\n",what,detail.c_str());}
}

int main(){
  // Design section 4: a host with a bare route, /docs and /docs/api (values are app indexes).
  std::unordered_map<std::string,long> routes{{"example.com",0},{"example.com/docs",1},{"example.com/docs/api",2},{"other.test",3}};
  struct Case{const char* host;const char* target;long want;};  // want -1: not routed
  const Case cases[]={
    {"example.com","/",0},{"example.com","/x",0},{"example.com","/x/y/z?q=1",0},{"example.com","",0},
    {"example.com","/docs",1},{"example.com","/docs/",1},{"example.com","/docs///",1},{"example.com","/docs/a",1},{"example.com","/docs/a?q=/docs/api",1},
    {"example.com","/docs?x",1},{"example.com","/docs#frag",1},{"example.com","/docs//x",1},{"example.com","/docs/a/b/c",1},
    {"example.com","/docs/api",2},{"example.com","/docs/api/",2},{"example.com","/docs/api///",2},{"example.com","/docs/api/x",2},{"example.com","/docs/api/x?y=/docs",2},
    {"example.com","/docsx",0},{"example.com","/doc",0},{"example.com","/docs-x/api",0},{"example.com","/docs/apix",1},
    {"example.com","/Docs",0},{"example.com","/docs%2Fapi",0},{"example.com","*",0},
    {"other.test","/docs",3},{"other.test","/",3},{"nope.test","/docs",-1},{"nope.test","/",-1},{"example.com:8080","/",-1},
    {"","/docs",-1},{"","/",-1},
  };
  for(const Case& c:cases){
    auto it=find_route(routes,c.host,c.target);
    long got=it==routes.end()?-1:it->second;
    check(got==c.want,"route",std::string(c.host)+" "+c.target+" got "+std::to_string(got)+" want "+std::to_string(c.want));
  }
  // No bare route: only the prefixes route, everything else is not found.
  std::unordered_map<std::string,long> only{{"a.test/v1/api",7}};
  check(find_route(only,"a.test","/v1/api/x")->second==7,"prefix only");
  check(find_route(only,"a.test","/v1/api")->second==7,"prefix only, exact");
  check(find_route(only,"a.test","/v1")==only.end(),"shorter than the prefix");
  check(find_route(only,"a.test","/")==only.end(),"root without a bare route");
  check(find_route(only,"a.test","/v1/apix")==only.end(),"segment boundary");
  // The hostname cannot borrow a longer one's route.
  check(find_route(routes,"example.com.evil","/docs")==routes.end(),"hostname is exact");
  // A Host header with a path in it does not select a route key.
  check(find_route(only,"a.test/v1/api","/")==only.end(),"host header with a slash");

  check(normalize_route_key("Example.COM")=="example.com","normalize bare");
  check(normalize_route_key("Example.COM/Docs/API")=="example.com/Docs/API","normalize keeps the prefix");
  check(normalize_route_key("a.test/%2F")=="a.test/%2F","normalize escapes");
  check(normalize_route_key("/Docs/API")=="/Docs/API","normalize leading slash keeps the prefix");
  check(normalize_route_key("")=="","normalize empty");
  if(!failures)printf("ok\n");
  return failures?1:0;
}
