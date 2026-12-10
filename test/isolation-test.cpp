// The isolation level and the pin (src/isolation.h): the level follows what the host can do, whatever the config asked for, and the pin is met by
// `full` alone. Portable C++:
//   c++ -std=c++17 -Wall -Wextra -Werror -o /tmp/isolation-test test/isolation-test.cpp && /tmp/isolation-test
#include "../src/isolation.h"
#include <cstdio>

static int failures=0;
static void check(bool ok,const char* what,const std::string& detail=""){
  if(!ok){failures++;printf("FAIL %s %s\n",what,detail.c_str());}
}

int main(){
  using isolation::Facts;using isolation::Pin;
  Facts full;full.uid=true;full.landlock_abi=7;full.seccomp=true;full.cgroup=true;full.quota=true;
  check(!std::string(isolation::level(full)).compare("full") && isolation::missing(full).empty(),"every piece is full",isolation::describe(full));
  check(isolation::describe(full)=="full","a full host describes as just `full`",isolation::describe(full));
  check(isolation::meets(full,Pin::Full) && isolation::meets(full,Pin::Any),"full meets both pins");

  Facts f=full;f.landlock_abi=4;
  check(!std::string(isolation::level(f)).compare("full"),"Landlock ABI 4 is enough (the minimum a worker runs on)");

  f=full;f.quota=false;
  check(isolation::describe(f)=="uids missing=disk-quota","no quota is `uids`",isolation::describe(f));
  check(!isolation::meets(f,Pin::Full) && isolation::meets(f,Pin::Any),"the pin refuses a host without quota, no pin accepts it");
  f=full;f.cgroup=false;
  check(isolation::describe(f)=="uids missing=cgroup","no cgroup is `uids`",isolation::describe(f));
  check(!isolation::meets(f,Pin::Full),"the pin refuses a host without a cgroup");
  f=full;f.cgroup=false;f.quota=false;
  check(isolation::describe(f)=="uids missing=cgroup,disk-quota","neither cgroup nor quota lists both, in a fixed order",isolation::describe(f));

  f=full;f.uid=false;f.landlock_abi=6;
  check(isolation::describe(f)=="shared-uid missing=uid-per-app","no per-app uid at Landlock ABI 6 is `shared-uid`",isolation::describe(f));
  check(!isolation::meets(f,Pin::Full),"the pin refuses a shared uid even with a cgroup and a quota");
  f.cgroup=false;f.quota=false;
  check(isolation::describe(f)=="shared-uid missing=uid-per-app,cgroup,disk-quota","a bare shared-uid host",isolation::describe(f));
  // One uid needs signal scoping (ABI 6): below it fcntl(F_SETOWN) reaches every same-uid process, and no seccomp rule sees it.
  for(int abi:{4,5}){
    f=full;f.uid=false;f.landlock_abi=abi;
    check(isolation::describe(f)=="none missing=uid-per-app,landlock-abi-6","one uid below ABI 6 is `none`, not `shared-uid`",isolation::describe(f)+" abi "+std::to_string(abi));
    check(!isolation::meets(f,Pin::Full) && isolation::meets(f,Pin::Any),"the pin refuses one uid below ABI 6");
  }
  f=full;f.uid=false;f.landlock_abi=7;
  check(isolation::describe(f)=="shared-uid missing=uid-per-app","one uid above ABI 6 is `shared-uid`",isolation::describe(f));
  f=full;f.landlock_abi=4;  // per-app uids stop F_SETOWN signals by themselves: ABI 4 stays enough for `full`
  check(isolation::describe(f)=="full","per-app uids need no signal scoping",isolation::describe(f));

  f=full;f.landlock_abi=3;
  check(!std::string(isolation::level(f)).compare("none") && isolation::describe(f)=="none missing=landlock-abi-4","Landlock below ABI 4 is `none`: no worker can start",isolation::describe(f));
  f=full;f.landlock_abi=0;
  check(!std::string(isolation::level(f)).compare("none"),"no Landlock at all is `none`");
  f=full;f.seccomp=false;
  check(!std::string(isolation::level(f)).compare("none") && isolation::describe(f)=="none missing=seccomp","no seccomp is `none`",isolation::describe(f));
  check(!isolation::meets(f,Pin::Full),"the pin refuses a host without seccomp");

  // The open default provider: no Landlock, no seccomp, one uid. It reads `shared-uid`, lists what it lacks, and the pin refuses it.
  Facts open;open.unconfined=true;
  check(isolation::describe(open)=="shared-uid missing=uid-per-app,landlock-abi-4,seccomp,cgroup,disk-quota","the open provider is shared-uid and lists all five gaps",isolation::describe(open));
  check(!isolation::meets(open,Pin::Full) && isolation::meets(open,Pin::Any),"the pin refuses the open provider, no pin accepts it");
  f=open;f.cgroup=true;f.quota=true;
  check(!isolation::meets(f,Pin::Full) && !std::string(isolation::level(f)).compare("shared-uid"),"even with a cgroup and a quota the open provider is never full");

  Facts nothing;
  check(isolation::describe(nothing)=="none missing=uid-per-app,landlock-abi-4,seccomp,cgroup,disk-quota","a host with nothing lists all five",isolation::describe(nothing));

  Pin pin=Pin::Any;
  check(isolation::parse_pin("full",pin) && pin==Pin::Full,"`full` parses");
  check(isolation::parse_pin("any",pin) && pin==Pin::Any,"`any` parses");
  for(const char* bad:{"","FULL","Full","uids","on","off","required","full ","none"}){
    pin=Pin::Full;
    check(!isolation::parse_pin(bad,pin) && pin==Pin::Full,"a typo is refused, never read as no pin",bad);
  }

  if(failures){printf("%d failed\n",failures);return 1;}
  printf("isolation: all passed\n");return 0;
}
