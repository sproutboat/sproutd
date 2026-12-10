// The time stamp on every line the host stores in an app's log (logs step 2): `@<epoch ms> ` in front of the line, 13 digits, the time the host read the
// line from the worker's pipe or wrote it itself. The control plane's time range reads it; a file an older host wrote has lines without it and is read as before.
// Header-only and free of everything else in native-host.cpp so test/log-stamp-test.cpp can compile it alone.
#pragma once
#include <algorithm>
#include <cstddef>
#include <cstring>
#include <string>
#include <vector>
#include <fcntl.h>
#include <sys/stat.h>
#include <unistd.h>

namespace log_stamp {

constexpr size_t DIGITS=13;
inline std::string of(long long ms){return "@"+std::to_string(ms)+" ";}
// Stamps each line of DATA that starts in it. `mid` is true when the previous chunk ended inside a line (a chunk is whatever one read of the pipe returned): the
// first piece of DATA then continues that line and gets no stamp. On return `mid` says whether DATA ends inside a line.
// A line of the app that itself begins with `@<13 digits> ` gets a backslash in front of its first byte, so no app line reads as a host stamp.
inline bool looks_stamped(const char* p,size_t left){
  if(left<DIGITS+2 || p[0]!='@' || p[DIGITS+1]!=' ')return false;
  for(size_t i=1;i<=DIGITS;i++)if(p[i]<'0' || p[i]>'9')return false;
  return true;
}
inline std::string lines(const char* data,size_t length,bool& mid,long long ms){
  std::string out;out.reserve(length+length/16+32);const std::string stamp=of(ms);
  for(size_t at=0;at<length;){
    if(!mid){out+=stamp;if(looks_stamped(data+at,length-at))out+='\\';}
    const char* nl=(const char*)memchr(data+at,'\n',length-at);const size_t end=nl?(size_t)(nl-data)+1:length;
    out.append(data+at,end-at);mid=!nl;at=end;
  }
  return out;
}
// The stamp of the stored line that starts at AT in LINE (-1: it has none, as an older host's lines), and where its text starts.
inline long long parse(const std::string& line,size_t at,size_t& text_at){
  text_at=at;
  if(line.size()<at+DIGITS+2 || line[at]!='@' || line[at+DIGITS+1]!=' ')return -1;
  long long ms=0;for(size_t i=at+1;i<=at+DIGITS;i++){if(line[i]<'0' || line[i]>'9')return -1;ms=ms*10+(line[i]-'0');}
  text_at=at+DIGITS+2;return ms;
}

// A time window over stored text (`logs ID [N] since MS [until MS] [skip K]`): the newest lines whose stamp is in [SINCE, UNTIL], at most MAX_LINES and about
// MAX_BYTES of text, oldest first. A line with no stamp (a continuation a rotation or a chunk cut, or an older host's) has the stamp of the line before it, and
// -1 at the start of the text, so a window with a SINCE of 0 or more never holds the lines no time is known for. When the window holds more than the page can,
// `more` is true and (UNTIL, SKIP) is the cursor of the next older page: its UNTIL is the stamp of the first line left over and SKIP is how many lines with
// that exact stamp the pages already given (or SKIP itself) took, so lines with the same millisecond are neither repeated nor dropped.
struct Page {
  std::vector<std::string> lines;
  bool more=false;
  long long until=0;
  size_t skip=0;
  bool incomplete=false;  // WHOLE was false and the scan ran off the start of the text without reaching SINCE or filling the page: older text may hold more
};
// WHOLE is false when TEXT is only the end of the log (read_tail): its first lines may have no known stamp, and the scan has to say so instead of guessing.
inline Page window(const std::string& text,size_t max_lines,size_t max_bytes,long long since,long long until,size_t skip,bool whole=true){
  struct Line {size_t at,end;long long stamp;};
  std::vector<Line> all;
  long long previous=-1;
  for(size_t at=0;at<text.size();){
    size_t nl=text.find('\n',at);const size_t next=nl==std::string::npos?text.size():nl+1;
    size_t text_at;long long ms=parse(text,at,text_at);
    if(ms<0)ms=previous;else previous=ms;
    all.push_back({at,nl==std::string::npos?text.size():nl,ms});  // without its newline
    at=next;
  }
  Page page;size_t bytes=0,skipped=0;bool stopped=false;
  for(size_t i=all.size();i-->0;){
    const Line& l=all[i];
    if(!whole && l.stamp<0){page.incomplete=true;stopped=true;break;}  // the text starts inside the log: this line's stamp belongs to a line before the text
    if(l.stamp>until)continue;
    if(l.stamp==until && skipped<skip){skipped++;continue;}
    if(l.stamp<since){stopped=true;break;}
    const size_t length=l.end-l.at;
    if(!page.lines.empty() && (page.lines.size()>=max_lines || bytes+length>max_bytes)){
      page.more=true;page.until=l.stamp;
      size_t taken=0;for(size_t j=i+1;j<all.size();j++)if(all[j].stamp==l.stamp)taken++;
      page.skip=taken;stopped=true;break;
    }
    page.lines.push_back(text.substr(l.at,std::min(length,max_bytes)));bytes+=std::min(length,max_bytes);
  }
  if(!whole && !stopped)page.incomplete=true;
  std::reverse(page.lines.begin(),page.lines.end());
  return page;
}

// The last BUDGET bytes of a log as one text: the rotated part CUR.1 and then CUR, the newest bytes first in the budget, cut at a line start. WHOLE is true when the
// text is both files entire (nothing older was left out).
inline std::string read_tail(const std::string& cur,size_t budget,bool& whole){
  whole=true;std::string parts[2];size_t left=budget;
  for(int k=1;k>=0;k--){  // CUR first (the newest), then CUR.1
    const std::string path=k==1?cur:cur+".1";
    int fd=open(path.c_str(),O_RDONLY|O_CLOEXEC);if(fd<0)continue;
    struct stat st;if(fstat(fd,&st)){close(fd);continue;}
    const size_t size=(size_t)st.st_size;size_t take=std::min(size,left);
    // One byte before the start, when there is one: a start that falls exactly after a newline is a line start.
    const size_t from=size-take,read_from=from>0?from-1:0;
    std::string& out=parts[k];
    if(take>0 && lseek(fd,(off_t)read_from,SEEK_SET)==(off_t)read_from){
      char buffer[65536];ssize_t n;size_t want=size-read_from;
      out.reserve(want);
      while(want>0 && (n=read(fd,buffer,std::min(sizeof(buffer),want)))>0){out.append(buffer,(size_t)n);want-=(size_t)n;}
    }
    close(fd);
    if(from>0){
      whole=false;
      // A cut file: drop the first, possibly partial, line (read_from kept the byte before it to tell).
      const size_t nl=out.find('\n',0);
      out.erase(0,nl==std::string::npos?out.size():nl+1);
      break;  // the older part is not read: the budget is spent
    }
    left-=std::min(left,out.size());
    if(left==0 && k==1){
      // Exactly spent on CUR: older text exists only if CUR.1 does.
      struct stat o;if(!stat((cur+".1").c_str(),&o) && o.st_size>0)whole=false;
      break;
    }
  }
  return parts[0]+parts[1];
}

}  // namespace log_stamp
