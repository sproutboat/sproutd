// An app's own listen port (src/app-ports.h): what may be asked for, and who keeps a port when two apps ask.
//   c++ -std=c++17 -Wall -Wextra -Werror -o /tmp/app-ports-test test/app-ports-test.cpp && /tmp/app-ports-test
#include "../src/app-ports.h"
#include <cstdio>

static int failures = 0;
static void check(bool ok, const char* what, const std::string& detail = "") {
  if (!ok) { failures++; printf("FAIL %s %s\n", what, detail.c_str()); }
}
static bool has(const std::string& text, const char* part) { return text.find(part) != std::string::npos; }

int main() {
  using namespace appports;
  // What may be asked for.
  check(refusal(9001, 8787).empty(), "an ordinary port is allowed");
  check(refusal(1024, 0).empty() && refusal(65535, 0).empty(), "the ends of the range are allowed");
  check(has(refusal(80, 8787), "below 1024"), "a privileged port is refused and says why", refusal(80, 8787));
  check(has(refusal(1023, 0), "below 1024"), "1023 is privileged");
  check(!refusal(0, 0).empty() && !refusal(-5, 0).empty() && !refusal(65536, 0).empty(), "out of range is refused");
  check(has(refusal(8787, 8787), "own listener") && has(refusal(8787, 8787), "--listen"), "the main port is refused and the way out is named", refusal(8787, 8787));
  check(refusal(8787, 0).empty(), "with the main port not known yet, nothing equals it");
  check(taken(9001, "a", "b") == "port 9001 is held by app \"a\"; app \"b\" cannot have it", "the clash message names both apps", taken(9001, "a", "b"));

  std::map<std::string, long> granted;
  std::map<std::string, std::string> refused;
  // A cold start: ids in order, the lowest keeps a port two ask for.
  resolve({{"a", 9001}, {"b", 9001}, {"c", 9002}, {"d", 0}}, {}, 8787, granted, refused);
  check(granted.size() == 2 && granted["a"] == 9001 && granted["c"] == 9002, "cold start: the lowest id keeps the port");
  check(refused.size() == 1 && has(refused["b"], "\"a\"") && has(refused["b"], "\"b\""), "cold start: the later app is refused, both named", refused["b"]);
  check(!granted.count("d") && !refused.count("d"), "no port asked, nothing said");
  // A running holder keeps its port against a new app that sorts first.
  resolve({{"a0", 9001}, {"b", 9001}}, {{"b", 9001}}, 8787, granted, refused);
  check(granted.count("b") && !granted.count("a0") && has(refused["a0"], "held by app \"b\""), "a new app does not take a running app's port", refused["a0"]);
  // A move in one pass: b goes 9001 -> 9002, a takes 9001. Neither holds the other's new port at the same time: the holders are judged first.
  resolve({{"a", 9001}, {"b", 9002}}, {{"a", 9003}, {"b", 9001}}, 8787, granted, refused);
  check(granted["a"] == 9001 && granted["b"] == 9002 && refused.empty(), "a move of a port from one app to another in one pass");
  // A holder whose port became invalid (it is now the main port) is refused; nobody else gets a stale claim.
  resolve({{"a", 8787}}, {{"a", 8787}}, 8787, granted, refused);
  check(granted.empty() && has(refused["a"], "own listener"), "a held port that became the main port is refused", refused["a"]);
  // A privileged port is refused even for a holder.
  resolve({{"a", 80}}, {}, 0, granted, refused);
  check(granted.empty() && has(refused["a"], "below 1024"), "a privileged ask is refused");
  // An app that stops asking releases the port to the next one.
  resolve({{"a", 0}, {"b", 9001}}, {{"a", 9001}}, 8787, granted, refused);
  check(granted["b"] == 9001 && refused.empty(), "a port an app gave up goes to the one that asks");

  if (failures) { printf("%d failed\n", failures); return 1; }
  printf("app-ports-test: ok\n");
  return 0;
}
