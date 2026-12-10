// The isolation level a host actually gives its workers, and the pin that makes a host refuse to start below it (src/native-host.cpp).
//
// The level is computed from what the host can do (probed when the daemon starts), never from what the config asked for: a host whose
// cgroup delegation or quota filesystem went missing since the config was written must not read as `full` because the config says
// `cgroup on`. Header-only and free of everything else in native-host.cpp so test/isolation-test.cpp can compile it alone.
//
// Levels (design 041 section 7), from the strongest:
//   full        a uid for each app, Landlock ABI 4 or more, seccomp, a cgroup for each worker, and kernel disk quotas enforced
//   uids        a uid for each app, Landlock and seccomp, but no cgroup or no disk quota (the limits of the runtime itself apply)
//   shared-uid  Landlock ABI 6 or more and seccomp, no per-app uid: every worker has the daemon's uid, so a missed call or a Landlock bug reaches a neighbour
//   none        Landlock below ABI 4 or no seccomp (no worker can start: the provider's child_restrict fails closed), or no per-app uid and Landlock below ABI 6
//
// The open default provider (src/sandbox-open.h) applies no Landlock and no seccomp, on purpose (workerd parity: the open engine runs your own apps), and
// says so with `unconfined`: its level is `shared-uid` (one uid, rlimits only), and `missing=` still lists landlock-abi-4 and seccomp, so the report
// never reads as more than it is. A pin to `full` refuses it as it refuses every host without the five facts.
//
// One uid needs ABI 6 (signal scoping): with the same uid a worker can still signal a neighbour or the daemon through fcntl(F_SETOWN) with O_ASYNC
// (or F_SETSIG), which seccomp does not see and only Landlock's LANDLOCK_SCOPE_SIGNAL stops. Below ABI 6 a host without per-app uids is `none`, not
// a weaker level: it must not be offered to a hostile tenant (design 041 section 7).
//
// The pin: `isolation full` in the config, or SPROUTD_ISOLATION=full in the daemon's environment. The Cloud sets it through the
// environment, in the unit that starts the daemon, because a config word is an invalid line to every sproutd that does not know it, and a
// generation that refuses its config cannot be rolled back to (design 041 section 7, design 039). `isolation any` (the default) pins nothing.
#pragma once
#include <string>
#include <vector>

namespace isolation {

struct Facts {
  bool uid = false;        // `uids` is set and the process holds CAP_SETUID, CAP_SETGID and CAP_CHOWN to use it
  int landlock_abi = 0;    // 0 when Landlock is unavailable
  bool seccomp = false;    // the kernel has seccomp filters
  bool cgroup = false;     // a delegated cgroup v2 subtree was found and `cgroup on` is in effect
  bool quota = false;      // user quotas are enforced on the state filesystem
  bool unconfined = false; // the provider is the open default: no Landlock, no seccomp, one uid (see above)
};

// What the pin asks for: false for `any`.
enum class Pin { Any, Full };

inline bool parse_pin(const std::string& text, Pin& pin) {
  if (text == "full") { pin = Pin::Full; return true; }
  if (text == "any") { pin = Pin::Any; return true; }
  return false;
}

// What `full` needs and this host lacks, in a fixed order. Empty at `full`.
inline std::vector<std::string> missing(const Facts& f) {
  std::vector<std::string> m;
  if (!f.uid) m.push_back("uid-per-app");
  if (f.landlock_abi < 4) m.push_back("landlock-abi-4");
  else if (!f.uid && f.landlock_abi < 6) m.push_back("landlock-abi-6");  // signal scoping: all that stops F_SETOWN signals between same-uid workers
  if (!f.seccomp) m.push_back("seccomp");
  if (!f.cgroup) m.push_back("cgroup");
  if (!f.quota) m.push_back("disk-quota");
  return m;
}

inline const char* level(const Facts& f) {
  if (f.unconfined) return "shared-uid";
  if (f.landlock_abi < 4 || !f.seccomp) return "none";
  if (!f.uid) return f.landlock_abi >= 6 ? "shared-uid" : "none";
  return f.cgroup && f.quota ? "full" : "uids";
}

// Does this host meet the pin? Any host meets `any`; only `full` meets `full`.
inline bool meets(const Facts& f, Pin pin) { return pin == Pin::Any || missing(f).empty(); }

inline std::string join(const std::vector<std::string>& v, const char* separator) {
  std::string out;
  for (const auto& s : v) { if (!out.empty()) out += separator; out += s; }
  return out;
}

// The one line the daemon prints and the admin verb `isolation` answers: `full`, or `uids missing=cgroup,disk-quota`.
inline std::string describe(const Facts& f) {
  std::string out = level(f);
  const auto m = missing(f);
  if (!m.empty()) out += " missing=" + join(m, ",");
  return out;
}

}  // namespace isolation
