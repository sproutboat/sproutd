// Which files of CONFIG.d the host reads as drop-ins (src/config-dropin.h): *.conf in name order, regular files only, nothing writable by
// group or others, a missing directory is fine. Portable POSIX:
//   c++ -std=c++17 -Wall -Wextra -Werror -o /tmp/config-dropin-test test/config-dropin-test.cpp && /tmp/config-dropin-test
#include "../src/config-dropin.h"
#include <cstdio>
#include <cstdlib>
#include <cstring>

static int failures=0;
static void check(bool ok,const char* what,const std::string& detail=""){
  if(!ok){failures++;printf("FAIL %s %s\n",what,detail.c_str());}
}
static void put(const std::string& path,mode_t mode,const char* text="x\n"){
  FILE* f=fopen(path.c_str(),"w");if(f){fputs(text,f);fclose(f);}
  chmod(path.c_str(),mode);
}
static std::string join(const std::vector<std::string>& v,const std::string& base){
  std::string out;for(auto& p:v)out+=(out.empty()?"":",")+p.substr(base.size()+1);return out;
}

int main(){
  char templ[]="/tmp/config-dropin-XXXXXX";
  if(!mkdtemp(templ)){perror("mkdtemp");return 2;}
  const std::string base=templ,conf=base+"/sproutd.conf",dir=conf+".d";
  std::vector<std::string> files,notes;

  check(config_dropin::list(conf,files,notes) && files.empty() && notes.empty(),"a missing directory is no drop-ins and no error");
  put(base+"/plain",0644);
  check(config_dropin::list(base+"/plain",files,notes) && files.empty(),"a config whose .d is absent");
  put(base+"/notdir.conf.d",0644);
  check(config_dropin::list(base+"/notdir.conf",files,notes) && files.empty(),"a .d that is a file is no drop-ins");

  mkdir(dir.c_str(),0755);
  check(config_dropin::list(conf,files,notes) && files.empty(),"an empty directory");
  put(dir+"/20-b.conf",0644);put(dir+"/10-a.conf",0640);put(dir+"/30-c.conf",0600);
  put(dir+"/readme.txt",0644);put(dir+"/.hidden.conf",0644);put(dir+"/conf",0644);put(dir+"/.conf",0644);put(dir+"/x.conf.bak",0644);
  check(config_dropin::list(conf,files,notes) && join(files,dir)=="10-a.conf,20-b.conf,30-c.conf" && notes.empty(),"*.conf, in name order, nothing else",join(files,dir));

  put(dir+"/40-group.conf",0664);put(dir+"/41-world.conf",0646);put(dir+"/42-both.conf",0666);
  check(config_dropin::list(conf,files,notes) && join(files,dir)=="10-a.conf,20-b.conf,30-c.conf" && notes.size()==3,"group- or world-writable files are skipped, each with a note",std::to_string(notes.size()));
  check(!notes.empty() && notes[0].find("40-group.conf")!=std::string::npos,"the note names the file");
  notes.clear();

  // Links and directories are skipped quietly: a link could point anywhere.
  put(base+"/elsewhere",0644);
  symlink((base+"/elsewhere").c_str(),(dir+"/50-link.conf").c_str());
  symlink((base+"/nowhere").c_str(),(dir+"/51-dangling.conf").c_str());
  mkdir((dir+"/52-dir.conf").c_str(),0755);
  check(config_dropin::list(conf,files,notes) && join(files,dir)=="10-a.conf,20-b.conf,30-c.conf" && notes.size()==3,"symlinks and directories are skipped");

  // open(): the check again at read time.
  FILE* f=config_dropin::open(dir+"/10-a.conf");check(f!=nullptr,"a trusted file opens");if(f){char line[8]={};check(fgets(line,sizeof(line),f) && !strcmp(line,"x\n"),"and reads");fclose(f);}
  check(!config_dropin::open(dir+"/50-link.conf"),"a symlink does not open (O_NOFOLLOW)");
  check(!config_dropin::open(dir+"/40-group.conf"),"a file made writable since list() does not open");
  check(!config_dropin::open(dir+"/52-dir.conf"),"a directory does not open");
  check(!config_dropin::open(dir+"/missing.conf"),"a missing file does not open");
  mkfifo((dir+"/53-fifo.conf").c_str(),0644);
  check(config_dropin::list(conf,files,notes) && join(files,dir)=="10-a.conf,20-b.conf,30-c.conf","a FIFO is not listed");
  check(!config_dropin::open(dir+"/53-fifo.conf"),"a FIFO does not open or block");

  // Design 048: *.copies are listed by their own suffix, with the same rules, and a *.conf is never one of them (a generation before design 048 reads *.conf only,
  // so the copies words, which it would refuse, live where it never looks).
  put(dir+"/20-k.copies",0644);put(dir+"/10-j.copies",0600);put(dir+"/.hidden.copies",0644);put(dir+"/copies",0644);put(dir+"/x.copies.bak",0644);put(dir+"/60-group.copies",0664);
  notes.clear();
  check(config_dropin::list(conf,files,notes,".copies") && join(files,dir)=="10-j.copies,20-k.copies" && notes.size()==1,"*.copies, in name order, the same trust rules",join(files,dir));
  check(config_dropin::list(conf,files,notes) && join(files,dir)=="10-a.conf,20-b.conf,30-c.conf","a .copies file is never listed as a .conf drop-in",join(files,dir));

  // An unreadable directory is the one error.
  chmod(dir.c_str(),0000);
  if(geteuid()!=0)check(!config_dropin::list(conf,files,notes),"a directory that cannot be read is an error");
  chmod(dir.c_str(),0755);

  // Clean up (the temp directory is ours alone).
  for(const char* rel:{"/20-k.copies","/10-j.copies","/.hidden.copies","/copies","/x.copies.bak","/60-group.copies","/10-a.conf","/20-b.conf","/30-c.conf","/readme.txt","/.hidden.conf","/conf","/.conf","/x.conf.bak","/40-group.conf","/41-world.conf","/42-both.conf","/50-link.conf","/51-dangling.conf","/53-fifo.conf"})unlink((dir+rel).c_str());
  rmdir((dir+"/52-dir.conf").c_str());rmdir(dir.c_str());
  for(const char* rel:{"/plain","/notdir.conf.d","/elsewhere"})unlink((base+rel).c_str());
  rmdir(base.c_str());
  if(failures){printf("%d failed\n",failures);return 1;}
  printf("ok\n");return 0;
}
