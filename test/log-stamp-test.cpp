// The time stamp on stored log lines (src/log-stamp.h): every line that starts in a chunk gets one, a line a chunk cuts is not stamped twice, and a line
// without a stamp (an older host's) is read as it is. Portable C++:
//   c++ -std=c++17 -Wall -Wextra -Werror -o /tmp/log-stamp-test test/log-stamp-test.cpp && /tmp/log-stamp-test
#include "../src/log-stamp.h"
#include <climits>
#include <cstdio>
#include <cstdlib>
#include <unistd.h>

static int failures=0;
static void check(bool ok,const char* what,const std::string& detail=""){
  if(!ok){failures++;printf("FAIL %s %s\n",what,detail.c_str());}
}
static std::string stamp(const std::string& text,bool& mid,long long ms=1795452909448LL){return log_stamp::lines(text.data(),text.size(),mid,ms);}

int main(){
  bool mid=false;
  check(stamp("a\nb\n",mid)=="@1795452909448 a\n@1795452909448 b\n" && !mid,"every complete line is stamped");
  check(stamp("",mid)=="" && !mid,"nothing in, nothing out");
  check(stamp("\n\n",mid)=="@1795452909448 \n@1795452909448 \n","an empty line is stamped too");
  mid=false;
  check(stamp("par",mid)=="@1795452909448 par" && mid,"a chunk that ends inside a line stamps its start and says so");
  check(stamp("tial\nnext",mid,1795452909999LL)=="tial\n@1795452909999 next" && mid,"the continuation is not stamped, the next line is");
  check(stamp("\n",mid)=="\n" && !mid,"the line that was open is closed");
  mid=false;
  check(stamp("a\r\nb",mid)=="@1795452909448 a\r\n@1795452909448 b" && mid,"a carriage return stays in the line");

  size_t at=99;
  const std::string line="@1795452909448 hello world";
  check(log_stamp::parse(line,0,at)==1795452909448LL && line.substr(at)=="hello world","a stamped line gives its time and its text");
  const std::string empty="@1795452909448 ";
  check(log_stamp::parse(empty,0,at)==1795452909448LL && at==empty.size(),"a stamped empty line");
  const std::string two="x\n@1795452909448 second";
  check(log_stamp::parse(two,2,at)==1795452909448LL && two.substr(at)=="second","a line that starts later in a buffer");
  for(const char* old:{"plain line","","@179545290944 short","@1795452909448","@1795452909448x text","@17954529094xx text","1795452909448 no at","sproutd: request GET / 200 ok 1.0ms"}){
    check(log_stamp::parse(old,0,at)==-1 && at==0,"an older host's line has no stamp and keeps its text",old);
  }
  // An app line that looks like a host stamp is neutralised (a backslash in front); a continuation is left alone, it is not at a line start.
  mid=false;
  check(stamp("@1795452909999 forged\nplain\n",mid)=="@1795452909448 \\@1795452909999 forged\n@1795452909448 plain\n","an app line that begins with a stamp gets a backslash in front of it");
  mid=true;
  check(stamp("@1795452909999 rest\n",mid)=="@1795452909999 rest\n","a continuation is stored as it came");
  mid=false;
  check(stamp("@17954529099 short\n",mid)=="@1795452909448 @17954529099 short\n","only a full stamp is neutralised");

  // read_tail: the end of the two files, cut at a line start, and the window over it says when it needs more.
  {
    char dir[]="/tmp/log-stamp-test-XXXXXX";if(!mkdtemp(dir)){printf("FAIL mkdtemp\n");return 1;}
    const std::string cur=std::string(dir)+"/app.log";
    auto put=[](const std::string& path,const std::string& text){FILE* f=fopen(path.c_str(),"w");fwrite(text.data(),1,text.size(),f);fclose(f);};
    const long long B=1795452909000LL;
    auto line=[&](int i){return "@"+std::to_string(B+i)+" line "+std::to_string(i)+"\n";};
    std::string old,now_;for(int i=0;i<50;i++)old+=line(i);for(int i=50;i<100;i++)now_+=line(i);
    put(cur+".1",old);put(cur,now_);
    bool whole=false;
    std::string t=log_stamp::read_tail(cur,1<<20,whole);
    check(whole && t==old+now_,"a budget over both files reads them whole");
    t=log_stamp::read_tail(cur,now_.size(),whole);
    check(!whole && t==now_,"a budget of exactly the current file reads it, not whole while the rotated part has text");
    t=log_stamp::read_tail(cur,now_.size()-5,whole);
    check(!whole && !t.empty() && t[0]=='@' && t==now_.substr(now_.find('\n')+1),"a cut starts at a line start",t.substr(0,20));
    t=log_stamp::read_tail(cur,now_.size()+old.size()/2,whole);
    check(!whole && t.size()>now_.size() && t.compare(t.size()-now_.size(),now_.size(),now_)==0 && t[0]=='@',"a budget into the rotated part ends the older text on a line start");
    // The window over a cut text: stops at since when it is inside, asks for more when it is not.
    log_stamp::Page p=log_stamp::window(now_,1000,1<<20,B+90,LLONG_MAX,0,false);
    check(!p.incomplete && p.lines.size()==10,"a since inside the cut text is complete",std::to_string(p.lines.size()));
    p=log_stamp::window(now_,1000,1<<20,B+10,LLONG_MAX,0,false);
    check(p.incomplete && p.lines.size()==50,"a since older than the cut text asks for more");
    p=log_stamp::window(now_,20,1<<20,B+10,LLONG_MAX,0,false);
    check(!p.incomplete && p.more && p.lines.size()==20,"a full page needs nothing older");
    p=log_stamp::window("unstamped tail of a line\n"+now_,1000,1<<20,B+10,LLONG_MAX,0,false);
    check(p.incomplete,"lines without a stamp at the start of a cut text are not read as a time");
    p=log_stamp::window(old+now_,1000,1<<20,B+10,LLONG_MAX,0,true);
    check(!p.incomplete && p.lines.size()==90,"a whole text is never incomplete");
    unlink((cur+".1").c_str());unlink(cur.c_str());rmdir(dir);
  }
// The time window (`logs ID N since MS`): newest first from the end, a cursor to the next older page, unstamped lines take the stamp before them.
  {
    const long long B=1795452909000LL;
    std::string text="old line without a stamp\n";
    for(int i=0;i<10;i++)text+="@"+std::to_string(B+i/2)+" line "+std::to_string(i)+"\n";  // stamps B,B,B+1,B+1,...,B+4,B+4
    text+="continuation with no stamp\n";                                                     // takes B+4
    auto join=[](const log_stamp::Page& p){std::string s;for(const auto& l:p.lines){s+=l.substr(l.find(' ')+1)+"|";}return s;};
    log_stamp::Page p=log_stamp::window(text,100,1<<20,B+2,LLONG_MAX,0);
    check(!p.more && p.lines.size()==7 && join(p)=="line 4|line 5|line 6|line 7|line 8|line 9|with no stamp|","since keeps the lines from that time on, oldest first",join(p));
    p=log_stamp::window(text,100,1<<20,0,LLONG_MAX,0);
    check(p.lines.size()==11 && p.lines[0].find("line 0")!=std::string::npos,"a since of 0 leaves out the lines no time is known for",std::to_string(p.lines.size()));
    p=log_stamp::window(text,100,1<<20,-1,LLONG_MAX,0);
    check(p.lines.size()==12,"a since of -1 takes everything",std::to_string(p.lines.size()));
    p=log_stamp::window(text,100,1<<20,B+1,B+2,0);
    check(p.lines.size()==4 && p.lines[0].find("line 2")!=std::string::npos && p.lines[3].find("line 5")!=std::string::npos,"until is inclusive",std::to_string(p.lines.size()));
    // Pages of 3 lines from stamp 1000 on: every line once, none twice, stamps shared by two lines cut across pages.
    std::vector<std::string> got;long long until=LLONG_MAX;size_t skip=0;int pages=0;
    for(;;){
      p=log_stamp::window(text,3,1<<20,B,until,skip);pages++;
      got.insert(got.begin(),p.lines.begin(),p.lines.end());
      if(!p.more)break;
      check(p.lines.size()==3,"a page that has more is full");
      until=p.until;skip=p.skip;if(pages>10)break;
    }
    bool same=got.size()==11;for(size_t i=0;same && i<10;i++)same=got[i].find(" line "+std::to_string(i))!=std::string::npos;
    check(same && pages==4,"paging by the cursor returns each line once, oldest first overall",std::to_string(got.size())+" lines in "+std::to_string(pages)+" pages");
    p=log_stamp::window(text,100,10,B,LLONG_MAX,0);
    check(p.more && p.lines.size()<=1,"the byte ceiling stops a page before the line that would pass it");
    std::string big="@1795452909000 "+std::string(100,'x')+"\n";
    p=log_stamp::window(big,5,10,0,LLONG_MAX,0);
    check(p.lines.size()==1 && p.lines[0].size()==10 && !p.more,"a line longer than the ceiling is cut, never dropped or looped on");
    p=log_stamp::window("",5,100,0,LLONG_MAX,0);
    check(p.lines.empty() && !p.more,"no text, no lines");
  }

  printf(failures?"%d failed\n":"all passed\n",failures);
  return failures?1:0;
}
