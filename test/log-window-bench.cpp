// How long one windowed `logs` page holds the host's event loop (the page runs synchronously there): the read of the old way (both files entire, up to 16 MiB each, then the
// scan of every line) against the new one (from the end, only as far back as the page needs). Not a CI test. Portable C++:
//   c++ -O2 -std=c++17 -o /tmp/log-window-bench test/log-window-bench.cpp && /tmp/log-window-bench [MiB per file, default 16]
#include "../src/log-stamp.h"
#include <chrono>
#include <climits>
#include <cstdio>
#include <cstdlib>

static double ms_since(std::chrono::steady_clock::time_point t){return std::chrono::duration<double,std::milli>(std::chrono::steady_clock::now()-t).count();}
static std::string whole_files(const std::string& cur,size_t cap){  // the old log_text(state,16<<20)
  std::string text;
  for(const std::string& path:{cur+".1",cur}){
    int fd=open(path.c_str(),O_RDONLY|O_CLOEXEC);if(fd<0)continue;
    struct stat st;off_t from=0;if(!fstat(fd,&st) && (size_t)st.st_size>cap)from=st.st_size-(off_t)cap;
    char buffer[65536];ssize_t n;if(lseek(fd,from,SEEK_SET)==from)while((n=read(fd,buffer,sizeof(buffer)))>0)text.append(buffer,(size_t)n);close(fd);
  }
  return text;
}
int main(int argc,char** argv){
  const size_t mib=argc>1?(size_t)atoi(argv[1]):16;
  char dir[]="/tmp/log-window-bench-XXXXXX";if(!mkdtemp(dir))return 1;
  const std::string cur=std::string(dir)+"/app.log";
  const long long end=1795452909000LL;const size_t total=2*mib<<20;
  // ~110 bytes a line, one every 5 ms, the newest at `end`: the rotated part then the log, MIB each.
  std::string a,b;size_t lines=0;
  for(size_t bytes=0;bytes<total;lines++){
    char text[200];const int n=snprintf(text,sizeof(text),"@%013lld console line %zu with a typical payload: user=42 route=/api/items/17 status=ok took=3ms\n",0LL,lines);
    if(bytes<(mib<<20))a.append(text,(size_t)n);else if(b.size()<(mib<<20))b.append(text,(size_t)n);bytes+=(size_t)n;
  }
  // rewrite the stamps: the lines are fixed width, so patch each one in place
  const long long start=end-(long long)lines*5;size_t index=0;
  for(std::string* f:{&a,&b})for(size_t pos=0;pos<f->size();pos+=(size_t)(f->find('\n',pos)-pos)+1,index++){char st[16];snprintf(st,sizeof(st),"%013lld",start+(long long)index*5);memcpy(&(*f)[pos+1],st,13);}
  for(int k=0;k<2;k++){FILE* f=fopen((k?cur:cur+".1").c_str(),"w");const std::string& s=k?b:a;fwrite(s.data(),1,s.size(),f);fclose(f);}
  printf("%zu lines, %zu MiB in the log and %zu MiB in the rotated part\n",lines,b.size()>>20,a.size()>>20);
  for(int round=0;round<2;round++){  // the second round has everything in the page cache, as a busy host does
    printf("round %d (since 0, 1000 lines or 1 MiB a page)\n",round+1);
    for(int mode=0;mode<2;mode++){
      long long until=LLONG_MAX;size_t skip=0;double first=0,sum=0,worst=0;int pages=0;size_t got=0;
      for(;pages<10;){
        const auto t=std::chrono::steady_clock::now();log_stamp::Page p;
        if(mode==0){p=log_stamp::window(whole_files(cur,16<<20),1000,1<<20,0,until,skip);}
        else{
          const size_t cap=(size_t)(mib<<20)*3/2;size_t budget=256<<10;
          for(;;){bool whole=true;const std::string text=log_stamp::read_tail(cur,budget,whole);p=log_stamp::window(text,1000,1<<20,0,until,skip,whole);if(!p.incomplete || whole || budget>=cap)break;budget=std::min(budget*4,cap);}
        }
        const double d=ms_since(t);if(pages==0)first=d;sum+=d;worst=std::max(worst,d);pages++;got+=p.lines.size();
        if(!p.more)break;until=p.until;skip=p.skip;
      }
      printf("  %-4s first page %8.2f ms   worst page %8.2f ms   %d pages, %zu lines, %8.2f ms in all\n",mode?"new":"old",first,worst,pages,got,sum);
    }
  }
  unlink((cur+".1").c_str());unlink(cur.c_str());rmdir(dir);
  return 0;
}
