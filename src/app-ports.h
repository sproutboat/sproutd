// An app's own listen port (the wrangler file's `dev.port`, config line `app-port ID PORT`): which ports an app may ask for and who keeps one when two ask.
// Header-only and free of everything else, so test/app-ports-test.cpp can compile it alone:
//   c++ -std=c++17 -Wall -Wextra -Werror -o /tmp/app-ports-test test/app-ports-test.cpp && /tmp/app-ports-test
//
// The bind never says "taken": uSockets binds with SO_REUSEPORT, so a second listen on a port succeeds and the kernel splits connections between
// the two. Every refusal is therefore made here, before the bind (and the caller probes for a port another program holds, src/listen-probe.h).
#pragma once
#include <map>
#include <set>
#include <string>
#include <vector>

namespace appports {

// The lowest port an app may ask for. Open mode runs every app as the user, which cannot bind below it.
constexpr long MIN_PORT = 1024;
constexpr long MAX_PORT = 65535;

// "" when an app may ask for PORT, else why not (a sentence that starts with "port N").
inline std::string refusal(long port) {
  const std::string p = std::to_string(port);
  if (port < 1 || port > MAX_PORT) return "port " + p + " is not a port (1 to 65535)";
  if (port < MIN_PORT) return "port " + p + " is below " + std::to_string(MIN_PORT) + ", which needs privileges sproutd does not run with";
  return "";
}

// PORT is the daemon's own (main) listener, MAIN its port (0 when it is not known yet). That is no refusal: the app is already reached on that listener by hostname, so
// it gets no listener of its own and the daemon says so once (`wrangler dev` writes 8787, which is also the `sproutd serve` default).
inline bool is_main(long port, long main_port) { return main_port > 0 && port == main_port; }

// The refusal `why` without its lead, for a sentence that says "port N refused: ...": `port 80 is below 1024, ...` becomes `below 1024, ...`.
inline std::string reason(const std::string& why, long port) {
  const std::string lead = "port " + std::to_string(port);
  if (why.compare(0, lead.size(), lead)) return why;
  size_t at = lead.size();
  if (why.compare(at, 2, ": ") == 0) at += 2;
  else if (why.compare(at, 1, " ") == 0) at += 1;
  if (why.compare(at, 3, "is ") == 0) at += 3;
  return why.substr(at);
}

// The refusal of a clash, naming both apps: HOLDER has the port, ASKER cannot.
inline std::string taken(long port, const std::string& holder, const std::string& asker) {
  return "port " + std::to_string(port) + " is held by app \"" + holder + "\"; app \"" + asker + "\" cannot have it";
}

struct Ask { std::string id; long port; };

// Who gets what. ASKS in the order a cold start claims them (the apps' ids, sorted). LIVE is what the daemon holds now (app id -> port):
// a holder that still asks for its port keeps it, so a new app cannot take a running app's port; every other ask is granted in order unless it is
// refused. `granted`: app id -> port. `refused`: app id -> why (the app is served by hostname without the port). `on_main`: the apps that ask for the main
// listener's own port: neither granted nor refused, they are reached on the main listener already.
inline void resolve(const std::vector<Ask>& asks, const std::map<std::string, long>& live, long main_port,
                    std::map<std::string, long>& granted, std::map<std::string, std::string>& refused, std::set<std::string>& on_main) {
  granted.clear();
  refused.clear();
  on_main.clear();
  std::map<long, std::string> owner;
  for (const Ask& a : asks) {
    auto l = live.find(a.id);
    if (a.port <= 0 || l == live.end() || l->second != a.port || is_main(a.port, main_port) || !refusal(a.port).empty()) continue;
    granted[a.id] = a.port;
    owner[a.port] = a.id;
  }
  for (const Ask& a : asks) {
    if (a.port <= 0 || granted.count(a.id)) continue;
    if (is_main(a.port, main_port)) { on_main.insert(a.id); continue; }
    std::string why = refusal(a.port);
    if (why.empty()) {
      auto o = owner.find(a.port);
      if (o != owner.end()) why = taken(a.port, o->second, a.id);
    }
    if (!why.empty()) { refused[a.id] = why; continue; }
    granted[a.id] = a.port;
    owner[a.port] = a.id;
  }
}

}  // namespace appports
