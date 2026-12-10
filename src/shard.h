// The shard of an app (design 051 Q13, decided 2026-11-30: shard by account, not by app). The same function as the store's
// The same function as the control plane store's `shard_of` and its `shardOf` in the store-fleet module; test/fixtures/shard-vectors.txt holds the
// vectors all three must give, and test/shard-test.cpp checks this one.
//
// The Cloud makes an app id `<project>_<12 hex digits>`, the digits being the first 12 of sha256("owner\0" + owner) (cloud src/record.ts
// appId), and the owner is the organization. The tag is the account's key: it is in every app id, so the host takes it from the id with no
// owner field of its own, and the Cloud refuses a service binding to an app of another owner. An id that does not end in '_' plus
// exactly 12 lowercase hex digits (with at least one byte before that '_') has no tag: it is its own account, the whole id being the key (what the
// function did for every id before this change). Bytes, not characters: any byte may precede the tag (a line break, a non-ASCII character).
#pragma once
#include <cstdint>
#include <string>

namespace shard {

// The bytes the shard hash runs over: the 12-digit owner tag of a Cloud app id, or the whole id.
inline std::string account_of(const std::string& id){
  const size_t n=id.size();
  if(n>13 && id[n-13]=='_'){
    bool tag=true;
    for(size_t i=n-12;i<n;i++){const char c=id[i];if(!((c>='0' && c<='9') || (c>='a' && c<='f'))){tag=false;break;}}
    if(tag)return id.substr(n-12);
  }
  return id;
}

// FNV-1a 64 over account_of(id), bits 16 up, modulo `shards` (at least 1).
inline unsigned long of(const std::string& id,long shards){
  const std::string key=account_of(id);
  uint64_t h=0xcbf29ce484222325ull;for(unsigned char b:key){h^=b;h*=0x100000001b3ull;}
  return (unsigned long)((h>>16)%(uint64_t)(shards<1?1:shards));
}

}  // namespace shard
