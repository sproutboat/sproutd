// Drop-in configuration: `CONFIG.d/*.conf` beside the main config file (src/native-host.cpp, parse_config). A drop-in uses the main file's grammar
// and fills the same Config, so an installer can add a directive without editing the file the operator owns, and a host generation that does
// not know the directory ignores it (a directive it does not know in the main file is an error to it, which would break a rollback).
// `CONFIG.d/*.copies` (design 048) are read the same way but by this generation only: a generation from before it reads *.conf drop-ins and refuses a
// word it does not know in them, so the copies words live in a file it never opens.
// Header-only and free of everything else in native-host.cpp so test/config-dropin-test.cpp can compile it alone.
#pragma once
#include <algorithm>
#include <cerrno>
#include <cstdio>
#include <dirent.h>
#include <fcntl.h>
#include <string>
#include <sys/stat.h>
#include <unistd.h>
#include <vector>

namespace config_dropin {

// A drop-in is trusted like the main file, so one anybody but its owner could rewrite is not read.
inline bool trusted(const struct stat& st){return S_ISREG(st.st_mode) && !(st.st_mode&(S_IWGRP|S_IWOTH));}

// The files of CONFIG.d, full paths in name order: names ending in ".conf" (not starting with a dot) that lstat says are regular files, so a symlink, a
// directory or anything else is skipped quietly, and a file group- or world-writable is skipped with a line in `notes`. A missing directory (or a
// config that is not under one) is no drop-ins and no error; false only when the directory exists and cannot be read.
inline bool list(const std::string& config_path,std::vector<std::string>& files,std::vector<std::string>& notes,const std::string& suffix=".conf"){
  files.clear();
  const std::string dir=config_path+".d";
  DIR* d=opendir(dir.c_str());
  if(!d)return errno==ENOENT || errno==ENOTDIR;
  std::vector<std::string> names;
  while(struct dirent* e=readdir(d)){
    const std::string name=e->d_name;
    if(name.size()>suffix.size() && name[0]!='.' && !name.compare(name.size()-suffix.size(),suffix.size(),suffix))names.push_back(name);
  }
  closedir(d);
  std::sort(names.begin(),names.end());
  for(auto& name:names){
    const std::string path=dir+"/"+name;
    struct stat st;
    if(lstat(path.c_str(),&st) || !S_ISREG(st.st_mode))continue;
    if(!trusted(st)){notes.push_back(path+": skipped, writable by its group or by others");continue;}
    files.push_back(path);
  }
  return true;
}

// Open one of those files for reading, once more refusing a link or a file that is not trusted (it may have changed since list()); null if refused.
// O_NONBLOCK so that a FIFO put there since cannot hold the host.
inline FILE* open(const std::string& path){
  int fd=::open(path.c_str(),O_RDONLY|O_NOFOLLOW|O_NONBLOCK|O_CLOEXEC);
  if(fd<0)return nullptr;
  struct stat st;
  if(fstat(fd,&st) || !trusted(st)){::close(fd);return nullptr;}
  FILE* f=fdopen(fd,"r");
  if(!f)::close(fd);
  return f;
}

}  // namespace config_dropin
