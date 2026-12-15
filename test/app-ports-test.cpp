// An app's own listen port (src/app-ports.h): what may be asked for, and who keeps a port when two apps ask.
//   c++ -std=c++17 -Wall -Wextra -Werror -o /tmp/app-ports-test test/app-ports-test.cpp && /tmp/app-ports-test
#include "../src/app-ports.h"
#include <cstdio>
#include <set>

static int failures = 0;
static void check(bool ok, const char* what, const std::string& detail = "") {
  if (!ok) { failures++; printf("FAIL %s %s\n", what, detail.c_str()); }
}
static bool has(const std::string& text, const char* part) { return text.find(part) != std::string::npos; }

int main() {
  using namespace appports;
  // What may be asked for.
  check(refusal(9001).empty(), "an ordinary port is allowed");
  check(refusal(1024).empty() && refusal(65535).empty(), "the ends of the range are allowed");
  check(has(refusal(80), "below 1024"), "a privileged port is refused and says why", refusal(80));
  check(has(refusal(1023), "below 1024"), "1023 is privileged");
  check(!refusal(0).empty() && !refusal(-5).empty() && !refusal(65536).empty(), "out of range is refused");
  // The daemon's own port is no refusal (wrangler writes 8787, the sproutd serve default): is_main says so, and resolve keeps it apart.
  check(refusal(8787).empty() && is_main(8787, 8787), "the main port is no refusal, it is the main port");
  check(!is_main(8787, 0) && !is_main(8787, 9000), "with the main port not known yet, or another, nothing equals it");
  // The reason, for "port N refused: <reason>".
  check(reason(refusal(80), 80).rfind("below 1024, ", 0) == 0, "the reason drops the lead of a refusal", reason(refusal(80), 80));
  check(reason(taken(9001, "a", "b"), 9001) == "held by app \"a\"; app \"b\" cannot have it", "the reason of a clash", reason(taken(9001, "a", "b"), 9001));
  check(reason("port 9001: cannot bind 127.0.0.1", 9001) == "cannot bind 127.0.0.1", "the reason of a bind failure", reason("port 9001: cannot bind 127.0.0.1", 9001));
  check(reason("port 9001 is already in use by another program on 127.0.0.1", 9001) == "already in use by another program on 127.0.0.1", "the reason of a port in use");
  check(reason("port 9001: the daemon is draining", 9001) == "the daemon is draining", "the reason of a draining daemon");
  check(reason("something else", 9001) == "something else", "a text without the lead is kept");
  check(taken(9001, "a", "b") == "port 9001 is held by app \"a\"; app \"b\" cannot have it", "the clash message names both apps", taken(9001, "a", "b"));

  std::map<std::string, long> granted;
  std::map<std::string, std::string> refused;
  std::set<std::string> on_main;
  // A cold start: ids in order, the lowest keeps a port two ask for.
  resolve({{"a", 9001}, {"b", 9001}, {"c", 9002}, {"d", 0}}, {}, 8787, granted, refused, on_main);
  check(granted.size() == 2 && granted["a"] == 9001 && granted["c"] == 9002, "cold start: the lowest id keeps the port");
  check(refused.size() == 1 && has(refused["b"], "\"a\"") && has(refused["b"], "\"b\""), "cold start: the later app is refused, both named", refused["b"]);
  check(!granted.count("d") && !refused.count("d"), "no port asked, nothing said");
  // A running holder keeps its port against a new app that sorts first.
  resolve({{"a0", 9001}, {"b", 9001}}, {{"b", 9001}}, 8787, granted, refused, on_main);
  check(granted.count("b") && !granted.count("a0") && has(refused["a0"], "held by app \"b\""), "a new app does not take a running app's port", refused["a0"]);
  // A move in one pass: b goes 9001 -> 9002, a takes 9001. Neither holds the other's new port at the same time: the holders are judged first.
  resolve({{"a", 9001}, {"b", 9002}}, {{"a", 9003}, {"b", 9001}}, 8787, granted, refused, on_main);
  check(granted["a"] == 9001 && granted["b"] == 9002 && refused.empty(), "a move of a port from one app to another in one pass");
  // An app that asks for the main listener's own port (wrangler's 8787 on a serve that listens there) is neither granted nor refused, whether or not it held the port.
  resolve({{"a", 8787}, {"b", 9001}}, {{"a", 8787}}, 8787, granted, refused, on_main);
  check(granted.size() == 1 && granted["b"] == 9001 && refused.empty() && on_main == std::set<std::string>{"a"}, "the main port: no listener, no refusal, one app noted");
  resolve({{"a", 8787}, {"b", 8787}}, {}, 8787, granted, refused, on_main);
  check(granted.empty() && refused.empty() && on_main.size() == 2, "two apps asking the main port do not clash: neither has a listener");
  resolve({{"a", 8787}, {"b", 8787}}, {}, 9000, granted, refused, on_main);
  check(granted.size() == 1 && granted["a"] == 8787 && has(refused["b"], "held by app \"a\"") && on_main.empty(), "8787 is an ordinary port on a daemon that listens elsewhere");
  // A privileged port is refused even for a holder.
  resolve({{"a", 80}}, {}, 0, granted, refused, on_main);
  check(granted.empty() && has(refused["a"], "below 1024"), "a privileged ask is refused");
  // An app that stops asking releases the port to the next one.
  resolve({{"a", 0}, {"b", 9001}}, {{"a", 9001}}, 8787, granted, refused, on_main);
  check(granted["b"] == 9001 && refused.empty(), "a port an app gave up goes to the one that asks");

  if (failures) { printf("%d failed\n", failures); return 1; }
  printf("app-ports-test: ok\n");
  return 0;
}
