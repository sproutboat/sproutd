// What the fork server checks itself before it acts on a path the frontend sent (src/native-host.cpp). The fork server is the one process
// that keeps CAP_CHOWN, CAP_SETUID and CAP_SETGID, so a frontend that has been taken over must not be able to aim those at /etc.
// Header-only and free of everything else in native-host.cpp so test/fork-guard-test.cpp can compile it alone.
#pragma once
#include <cctype>
#include <cerrno>
#include <cstdlib>
#include <fcntl.h>
#include <string>
#include <sys/stat.h>
#include <unistd.h>
#ifndef O_PATH
#define O_PATH O_RDONLY  // not Linux: the unit test only
#endif

namespace fork_guard {

// An app id as the daemon takes it: letters, digits, '-' and '_', one to 64 characters. No '.', so never "." or "..", and no '/'.
inline bool app_id_ok(const std::string& id){
  if(id.empty() || id.size()>64)return false;
  for(char c:id)if(!(isalnum((unsigned char)c) || c=='-' || c=='_'))return false;
  return true;
}

// The state root the fork server was started with, held open by descriptor.
struct Root {
  std::string path;
  int fd=-1;
  bool open(const std::string& root){
    if(root.empty() || root[0]!='/')return false;
    int d=::open(root.c_str(),O_PATH|O_DIRECTORY|O_CLOEXEC);if(d<0)return false;
    if(fd>=0)::close(fd);
    fd=d;path=root;return true;
  }
  // `candidate` is exactly ROOT "/" ID (the string the frontend builds from the same root), ID is a valid app id, and ID, where it
  // exists, is a real directory of the root: a symlink, a file or anything else there is refused. Naming ROOT/ID by its text and
  // resolving ID with openat(O_NOFOLLOW) against the root's descriptor leaves no ".." or link to walk through. A missing ID is fine
  // (a first spawn creates it, a purge of an unknown id is a no-op). `id` receives the id.
  bool state(const std::string& candidate,std::string* id=nullptr) const{
    std::string name;
    if(fd<0 || !text(candidate,&name))return false;
    int dir=::openat(fd,name.c_str(),O_PATH|O_DIRECTORY|O_NOFOLLOW|O_CLOEXEC);
    if(dir>=0)::close(dir);else if(errno!=ENOENT)return false;
    if(id)*id=name;
    return true;
  }
  // The text of the rule alone, for a child that has closed every descriptor (a worker, a data supervisor): the fork server checked the
  // directory itself with openat before it forked, and the child's own chown still lstat's, never following a link.
  bool text(const std::string& candidate,std::string* id=nullptr) const{
    if(path.empty() || candidate.size()<=path.size()+1 || candidate.compare(0,path.size(),path) || candidate[path.size()]!='/')return false;
    std::string name=candidate.substr(path.size()+1);
    if(!app_id_ok(name))return false;
    if(id)*id=name;
    return true;
  }
};

// The assets view of an app (config `assets-views ROOT`): ROOT/ID, where ID is a valid app id the caller took from the app's own state path
// (Root::text), never from anything else. Opened by descriptor, for the worker's Landlock rule, while the process is still the host user.
// Made 0755 if absent; if it exists it must be a real directory: a symlink (whatever it points at, dangling or not), a file or anything else
// is refused, and the descriptor is opened with O_NOFOLLOW so that a link swapped in since the check is refused too. ROOT itself is the
// operator's: it must be absolute and an existing directory, and is opened as the config names it. Returns the descriptor (O_CLOEXEC), or -1.
// `made` receives whether this call created the directory.
inline int open_view(const std::string& root,const std::string& id,bool* made=nullptr){
  if(made)*made=false;
  if(root.empty() || root[0]!='/' || !app_id_ok(id)){errno=EINVAL;return -1;}
  int dir=::open(root.c_str(),O_RDONLY|O_DIRECTORY|O_CLOEXEC);if(dir<0)return -1;
  struct stat st;bool created=false;
  if(::fstatat(dir,id.c_str(),&st,AT_SYMLINK_NOFOLLOW)){
    if(errno!=ENOENT || ::mkdirat(dir,id.c_str(),0755)){::close(dir);return -1;}
    created=true;
  }else if(!S_ISDIR(st.st_mode)){::close(dir);errno=ENOTDIR;return -1;}
  int fd=::openat(dir,id.c_str(),O_RDONLY|O_DIRECTORY|O_NOFOLLOW|O_CLOEXEC);
  int saved=errno;::close(dir);
  if(fd<0){errno=saved;return -1;}
  // The mode of a new directory is masked by the umask; the adapter, another user, must be able to read it and the tenant to traverse it.
  if(created && ::fchmod(fd,0755)){saved=errno;::close(fd);errno=saved;return -1;}
  if(made)*made=created;
  return fd;
}

// A module or secrets file named by the frontend must be a regular file, not a directory: a module is a Landlock read grant
// (a directory there would open its whole subtree to the tenant). Empty is allowed for `secrets` (none).
inline bool regular_file(const std::string& path,bool may_be_empty){
  if(path.empty())return may_be_empty;
  struct stat st;return path[0]=='/' && !stat(path.c_str(),&st) && S_ISREG(st.st_mode);
}

// A whole decimal number (strtol alone reads "x" as 0, and "7x" as 7).
inline bool number(const std::string& text,long& value){
  if(text.empty() || text.size()>18 || !(text[0]=='-' || isdigit((unsigned char)text[0])))return false;  // strtol would skip leading blanks and take a "+"
  char* end=nullptr;errno=0;value=strtol(text.c_str(),&end,10);return !errno && !*end;
}

// A slot (an app's index, its tenant): the uid is BASE+slot, so it must lie in [0, count).
inline bool slot_ok(long slot,long count){return slot>=0 && slot<count;}

}  // namespace fork_guard
