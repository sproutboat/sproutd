// The shard function of src/shard.h (design 051 Q13: shard by account) against test/fixtures/shard-vectors.txt, the vectors the store's Rust
// `shard_of` and the Cloud's TypeScript `shardOf` are checked against too. Run from the repo root:
//   c++ -std=c++17 -Wall -Wextra -Werror -o /tmp/shard-test test/shard-test.cpp && /tmp/shard-test
#include "../src/shard.h"
#include <cstdio>
#include <cstdlib>
#include <fstream>
#include <sstream>
static int failures=0;
#define CHECK(cond) do{if(!(cond)){printf("FAIL %s:%d %s\n",__FILE__,__LINE__,#cond);failures++;}}while(0)

// the id field of the fixture: \\, \t, \n and \r are escapes, everything else (U+2028 and U+2029 included) is raw bytes
static std::string unescape(const std::string& s){
  std::string out;
  for(size_t i=0;i<s.size();i++){
    if(s[i]!='\\'){out+=s[i];continue;}
    const char c=i+1<s.size()?s[++i]:'?';
    if(c=='\\')out+='\\';else if(c=='t')out+='\t';else if(c=='n')out+='\n';else if(c=='r')out+='\r';
    else{printf("FAIL bad escape in %s\n",s.c_str());failures++;}
  }
  return out;
}

int main(){
  std::ifstream in("test/fixtures/shard-vectors.txt");
  if(!in){printf("FAIL cannot open test/fixtures/shard-vectors.txt (run from the repo root)\n");return 1;}
  std::string line;int n=0;
  while(std::getline(in,line)){
    if(line.empty() || line[0]=='#')continue;
    const size_t a=line.find('\t'),b=line.find('\t',a+1);
    if(a==std::string::npos || b==std::string::npos){printf("FAIL bad vector line: %s\n",line.c_str());failures++;continue;}
    const std::string id=unescape(line.substr(0,a));const long shards=strtol(line.substr(a+1,b-a-1).c_str(),nullptr,10);const unsigned long want=strtoul(line.substr(b+1).c_str(),nullptr,10);
    const unsigned long got=shard::of(id,shards);
    if(got!=want){printf("FAIL shard::of(\"%s\" [%zu bytes], %ld) = %lu, want %lu\n",id.c_str(),id.size(),shards,got,want);failures++;}
    n++;
  }
  CHECK(n>=200);
  // the account key
  CHECK(shard::account_of("blog_d4044d497c6d")=="d4044d497c6d");
  CHECK(shard::account_of("some_project_a3f9c27e51b0")=="a3f9c27e51b0");
  CHECK(shard::account_of("app0")=="app0");
  CHECK(shard::account_of("_d4044d497c6d")=="_d4044d497c6d");           // no project before the tag
  CHECK(shard::account_of("blog_D4044D497C6D")=="blog_D4044D497C6D");   // lowercase hex only
  CHECK(shard::account_of("blog_d4044d497c6")=="blog_d4044d497c6");     // exactly 12 digits
  CHECK(shard::account_of("blog_d4044d497c6d0")=="blog_d4044d497c6d0");
  CHECK(shard::account_of("blog_d4044d497c6D")=="blog_d4044d497c6D");   // one upper-case digit
  CHECK(shard::account_of("blog__d4044d497c6d")=="d4044d497c6d");       // a double underscore: the project is "blog_"
  CHECK(shard::account_of("")=="");
  CHECK(shard::account_of("\xc3\xa9x")=="\xc3\xa9x");                   // a non-ASCII id, bytes
  CHECK(shard::account_of("\xc3\xa9_d4044d497c6d")=="d4044d497c6d");      // 2 bytes before the '_' still count as a project
  CHECK(shard::account_of("blog_d4044d497c6\xc3\xa9")=="blog_d4044d497c6\xc3\xa9");
  // any byte may precede the tag, a line break included; a line break after it is no tag
  CHECK(shard::account_of(std::string("blog\n_d4044d497c6d"))=="d4044d497c6d");
  CHECK(shard::account_of(std::string("\n_d4044d497c6d"))=="d4044d497c6d");
  CHECK(shard::account_of(std::string("blog\r_d4044d497c6d"))=="d4044d497c6d");
  CHECK(shard::account_of("blog\xe2\x80\xa8_d4044d497c6d")=="d4044d497c6d");  // U+2028
  CHECK(shard::account_of(std::string("blog_d4044d497c6d\n"))==std::string("blog_d4044d497c6d\n"));
  // the 64-byte limit of valid_app
  const std::string at_limit=std::string(51,'p')+"_d4044d497c6d";
  CHECK(at_limit.size()==64 && shard::account_of(at_limit)=="d4044d497c6d");
  CHECK(shard::account_of(std::string(64,'a'))==std::string(64,'a'));
  // every app of one account is on one shard
  for(long shards:{1l,4l,7l,24l,64l}){
    const unsigned long s=shard::of("d4044d497c6d",shards);
    for(const char* project:{"a","blog","api-gateway","some_project"})CHECK(shard::of(std::string(project)+"_d4044d497c6d",shards)==s);
  }
  CHECK(shard::of("anything",0)==0);  // a count under 1 counts as 1
  if(failures){printf("%d failure(s)\n",failures);return 1;}
  printf("shard-test: %d vectors ok\n",n);
  return 0;
}
