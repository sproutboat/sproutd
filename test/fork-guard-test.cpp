// What the fork server accepts as a state directory (src/fork-guard.h): exactly ROOT/ID, ID a valid app id, a real directory.
// Hostile names are refused and, with real directories and symlinks on disk, nothing outside the root is reached. Portable POSIX:
//   c++ -std=c++17 -Wall -Wextra -Werror -o /tmp/fork-guard-test test/fork-guard-test.cpp && /tmp/fork-guard-test
#include "../src/fork-guard.h"
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <dirent.h>

static int failures=0;
static void check(bool ok,const char* what,const std::string& detail=""){
  if(!ok){failures++;printf("FAIL %s %s\n",what,detail.c_str());}
}
static void touch(const std::string& path){FILE* f=fopen(path.c_str(),"w");if(f){fputs("x",f);fclose(f);}}

int main(){
  char templ[]="/tmp/fork-guard-XXXXXX";
  if(!mkdtemp(templ)){perror("mkdtemp");return 2;}
  const std::string base=templ;
  const std::string root=base+"/state",outside=base+"/outside",inside=root+"/app1";
  mkdir(root.c_str(),0755);mkdir(outside.c_str(),0755);mkdir(inside.c_str(),0755);
  touch(outside+"/precious");touch(inside+"/data");
  // Escapes made of links: an id that is a symlink to a directory outside, to the root itself, and a dangling one.
  symlink(outside.c_str(),(root+"/link").c_str());
  symlink(root.c_str(),(root+"/self").c_str());
  symlink((base+"/nowhere").c_str(),(root+"/dangling").c_str());
  touch(root+"/plainfile");

  fork_guard::Root r;
  check(!r.state(root+"/app1"),"refuses before the root is open");
  check(!r.open(""),"empty root");check(!r.open("relative"),"relative root");check(!r.open(root+"/plainfile"),"root that is a file");
  check(r.open(root),"opens the root");

  std::string id;
  check(r.state(root+"/app1",&id) && id=="app1","a real directory of the root");
  check(r.state(root+"/fresh",&id) && id=="fresh","an id with no directory yet (first spawn, purge of an unknown id)");
  check(r.state(root+"/A-b_9",&id),"letters, digits, - and _");
  check(r.state(root+"/"+std::string(64,'a')),"64 characters");

  // The frontend's own root string with a trailing slash composes the same text on both sides.
  fork_guard::Root slash;check(slash.open(root+"/") && slash.state(root+"//app1"),"root with a trailing slash, composed as the frontend does");

  // text() is the rule without the descriptor: a child that closed it (close_worker_fds) still applies it.
  {fork_guard::Root t;check(!t.text(root+"/app1"),"text: refuses before the root is open");t.path=root;
   check(t.text(root+"/app1") && t.text(root+"/fresh") && t.text(root+"/link"),"text: the names alone (links are the parent's openat check)");
   check(!t.text(root+"/..") && !t.text("/etc") && !t.text(root+"/a/b") && !t.text(root+"/"+std::string(65,'a')) && !t.text(root) && !t.text(""),"text: hostile names");
   check(!t.state(root+"/app1"),"state needs the descriptor");}
  const char* hostile[]={"/etc","/etc/","/","/etc/passwd","/var/lib","",".","..","/state","relative/app1","app1"};
  for(const char* h:hostile)check(!r.state(h),"absolute path outside the root",h);
  check(!r.state(root),"the root itself");check(!r.state(root+"/"),"the root with a slash");
  check(!r.state(root+"/.."),"ROOT/..");check(!r.state(root+"/."),"ROOT/.");
  check(!r.state(root+"/../outside"),"ROOT/../outside");check(!r.state(root+"/app1/../../outside"),"two levels up");
  check(!r.state(root+"/app1/"),"trailing slash after the id");check(!r.state(root+"/app1/sub"),"a subdirectory of an app");
  check(!r.state(root+"//app1"),"double slash before the id");check(!r.state(root+"/./app1"),"dot component");
  check(!r.state(base+"/state2/app1"),"a sibling root with the root as a prefix");
  check(!r.state(outside),"a directory beside the root");check(!r.state(outside+"/app1"),"a directory with the id inside another root");
  check(!r.state(root+"/.sproutd"),"the daemon's own directory (a dot is not in an id)");
  check(!r.state(root+"/app1.log"),"a log name (a dot)");check(!r.state(root+"/app1.versions"),"a versions name (a dot)");
  check(!r.state(root+"/"+std::string(65,'a')),"65 characters (overlong id)");
  check(!r.state(root+"/"+std::string(5000,'a')),"5000 characters");
  check(!r.state(root+"/a b"),"a space");check(!r.state(root+"/a;b"),"a semicolon");check(!r.state(root+"/a\nb"),"a newline");
  check(!r.state(root+std::string("/a\0b",4)),"an embedded NUL");
  check(!r.state(root+"/\xc3\xa9"),"a non-ASCII byte");
  // The links: refused, and what they point at is still there.
  check(!r.state(root+"/link"),"symlink to a directory outside the root");
  check(!r.state(root+"/self"),"symlink to the root");
  check(!r.state(root+"/dangling"),"dangling symlink");
  check(!r.state(root+"/plainfile"),"a regular file");
  check(!r.state(root+"/link/precious"),"through the link");
  check(access((outside+"/precious").c_str(),F_OK)==0 && access((inside+"/data").c_str(),F_OK)==0,"nothing was touched");

  // The root's descriptor is what is compared against: a link swapped in for the root's path afterwards changes nothing.
  const std::string moved=base+"/moved";
  rename(root.c_str(),moved.c_str());symlink(outside.c_str(),root.c_str());
  check(r.state(root+"/app1"),"still answers from the directory it opened");
  unlink(root.c_str());rename(moved.c_str(),root.c_str());

  check(fork_guard::slot_ok(0,4096) && fork_guard::slot_ok(4095,4096),"slots 0 and 4095");
  check(!fork_guard::slot_ok(-1,4096) && !fork_guard::slot_ok(4096,4096) && !fork_guard::slot_ok(1l<<32,4096) && !fork_guard::slot_ok(-(1l<<62),4096),"slots out of range, including a wrapped uid");

  long n=-7;
  check(fork_guard::number("0",n) && n==0 && fork_guard::number("4095",n) && n==4095 && fork_guard::number("-1",n) && n==-1,"numbers: 0, 4095, -1");
  for(const char* bad:{"","x","7x"," 7","7 ","0x10","1e3","+","99999999999999999999","4294967296000000000000"})check(!fork_guard::number(bad,n),"not a number",bad);

  check(fork_guard::regular_file(root+"/plainfile",false),"module: regular file");
  check(!fork_guard::regular_file(root,false) && !fork_guard::regular_file("/",false),"module: a directory is refused");
  check(!fork_guard::regular_file("",false) && fork_guard::regular_file("",true),"empty: refused for a module, allowed for secrets");
  check(!fork_guard::regular_file("plainfile",true) && !fork_guard::regular_file(root+"/missing",false),"relative and missing");

  // The assets view of a worker (config assets-views): ROOT/ID by descriptor, made 0755 if absent, anything but a real directory refused.
  {
    const std::string views=base+"/views";mkdir(views.c_str(),0755);
    mkdir((views+"/existing").c_str(),0750);touch(views+"/file");
    symlink(outside.c_str(),(views+"/link").c_str());symlink((base+"/nowhere").c_str(),(views+"/dangling").c_str());
    auto mode_of=[](const std::string& path){struct stat st;return lstat(path.c_str(),&st)?-1:(int)(st.st_mode&0777);};
    bool made=true;
    int fd=fork_guard::open_view(views,"fresh",&made);
    check(fd>=0 && made && mode_of(views+"/fresh")==0755,"view: made 0755 when absent",std::to_string(mode_of(views+"/fresh")));
    if(fd>=0){struct stat st;check(!fstat(fd,&st) && S_ISDIR(st.st_mode) && (fcntl(fd,F_GETFD)&FD_CLOEXEC),"view: a directory descriptor with CLOEXEC");close(fd);}
    fd=fork_guard::open_view(views,"fresh",&made);
    check(fd>=0 && !made,"view: an existing directory is opened, not made again");if(fd>=0)close(fd);
    fd=fork_guard::open_view(views,"existing",&made);
    check(fd>=0 && !made && mode_of(views+"/existing")==0750,"view: an existing directory keeps its mode");if(fd>=0)close(fd);
    check(fork_guard::open_view(views,"link")<0,"view: a symlink to a directory outside is refused");
    check(fork_guard::open_view(views,"dangling")<0 && access((base+"/nowhere").c_str(),F_OK)!=0,"view: a dangling symlink is refused and not created through");
    check(fork_guard::open_view(views,"file")<0,"view: a regular file is refused");
    check(access((outside+"/precious").c_str(),F_OK)==0,"view: nothing outside was touched");
    for(const char* hostile:{"","..",".","a/b","../outside","a b","x.y"})check(fork_guard::open_view(views,hostile)<0,"view: not an app id",hostile);
    check(fork_guard::open_view(views,std::string(65,'a'))<0,"view: overlong id");
    check(fork_guard::open_view("relative","fresh")<0 && fork_guard::open_view("","fresh")<0,"view: a relative or empty root");
    check(fork_guard::open_view(base+"/missing-root","fresh")<0 && access((base+"/missing-root").c_str(),F_OK)!=0,"view: a missing root is not created");
    check(fork_guard::open_view(views+"/file","x")<0,"view: a root that is a file");
    // The root as the operator wrote it may be a link; the view in it still may not.
    symlink(views.c_str(),(base+"/views-link").c_str());
    fd=fork_guard::open_view(base+"/views-link","fresh");check(fd>=0,"view: a root given through a link");if(fd>=0)close(fd);
    // A link swapped in after the check: the descriptor is opened with O_NOFOLLOW, so it is refused (the id here names a link).
    check(fork_guard::open_view(views,"link")<0,"view: swapped-in link");
    unlink((base+"/views-link").c_str());
    for(const char* rel:{"/views/file","/views/link","/views/dangling"})unlink((base+rel).c_str());
    for(const char* rel:{"/views/fresh","/views/existing","/views"})rmdir((base+rel).c_str());
  }

  // Clean up (the temp directory is ours alone).
  for(const char* rel:{"/outside/precious","/state/app1/data","/state/plainfile"})unlink((base+rel).c_str());
  for(const char* rel:{"/state/link","/state/self","/state/dangling"})unlink((base+rel).c_str());
  for(const char* rel:{"/state/app1","/state","/outside",""})rmdir((base+rel).c_str());
  if(failures){printf("%d failed\n",failures);return 1;}
  printf("ok\n");return 0;
}
