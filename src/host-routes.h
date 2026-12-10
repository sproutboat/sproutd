// Route keys of the host table: `hostname` or `hostname/prefix` (cloud-path-routes design, sections 1 and 2).
// Header-only and free of everything else in native-host.cpp so test/host-routes-test.cpp can compile it alone.
#pragma once
#include <algorithm>
#include <string>

// Lowercase the hostname part of a route key (up to the first '/'); the prefix is case-sensitive and kept as is.
static inline std::string normalize_route_key(std::string key){
  size_t end=key.find('/');if(end==std::string::npos)end=key.size();
  std::transform(key.begin(),key.begin()+(std::ptrdiff_t)end,key.begin(),[](unsigned char c){return (char)tolower(c);});
  return key;
}

// The route for `hostname` and the request target `target` (query and fragment are ignored, the path is not decoded):
// `hostname + prefix` for each prefix of the path from the longest to the shortest ("/a/b/c" tries /a/b/c, /a/b, /a),
// then the bare hostname. The first hit wins, which is the longest matching prefix: a prefix matches the path when it
// equals it or is followed by '/', so "/docs" matches "/docs", "/docs/" and "/docs/a" but not "/docsx".
// `map` is any associative container keyed by std::string; returns map.end() when nothing is routed.
template<class Map> static inline typename Map::const_iterator find_route(const Map& map,const std::string& hostname,const std::string& target){
  // A Host header carrying a "/" must not reach a route key through the bare lookup ("Host: a.test/docs").
  if(hostname.find('/')!=std::string::npos)return map.end();
  std::string path=target.substr(0,target.find_first_of("?#"));
  size_t end=path.size();
  while(end>1 && path[end-1]=='/')end--;  // "/docs/" is "/docs" plus the separator
  if(end>1 && path[0]=='/'){
    std::string key;
    for(;;){
      key=hostname;key.append(path,0,end);
      auto hit=map.find(key);if(hit!=map.end())return hit;
      size_t cut=path.rfind('/',end-1);
      if(cut==0 || cut==std::string::npos)break;
      end=cut;
    }
  }
  return map.find(hostname);
}
