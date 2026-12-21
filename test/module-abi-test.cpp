// Which runtime a compiled app was built for (src/module-abi.h): the ABI strings in the files, the verdict, and the line.
//   c++ -std=c++17 -Wall -Wextra -Werror -o /tmp/module-abi-test test/module-abi-test.cpp && /tmp/module-abi-test
#include "../src/module-abi.h"
#include <cstdio>

static int failures = 0;
static void check(bool ok, const char* what, const std::string& detail = "") {
  if (!ok) { failures++; printf("FAIL %s %s\n", what, detail.c_str()); }
}
static bool has(const std::string& text, const char* part) { return text.find(part) != std::string::npos; }
static std::string z(const char* s) { return std::string(s) + std::string(1, '\0'); }  // a C string as it sits in a file

int main() {
  using namespace moduleabi;
  // The ABIs of the public releases 2026.12.14 and 2026.12.18, as module-a.so and the kit manifest hold them.
  const std::string a14 = "9ce9a3482ec702722d7f6c0e9b0af7b4ba3e5a329ddcce137b8df8b633bef637";
  const std::string a18 = "95408437be09598b7ccb922fb686b156374848f9668fe43b5b309179a72989e2";
  const std::string elf = std::string("\x7f" "ELF\2\1\1", 7) + std::string(40, '\0');

  // Reading the strings.
  auto m14 = abi_strings(elf + z("app ABI rejected") + z(a14.c_str()) + z("porf_invoke"));
  check(m14.size() == 1 && m14[0] == a14, "one ABI string between NULs is found");
  check(abi_strings(a18).size() == 1, "at the very start and end of the bytes too");
  check(abi_strings(elf + z((a14 + "0").c_str())).empty(), "65 hex digits are not an ABI");
  check(abi_strings(elf + z(a14.substr(1).c_str())).empty(), "63 hex digits are not an ABI");
  check(abi_strings(elf + z(("x" + a14).c_str())).empty(), "a hash inside a longer string is not an ABI");
  check(abi_strings(elf + z((a14 + "x").c_str())).empty(), "nor one followed by other text");
  std::string upper = a14;
  for (char& c : upper) if (c >= 'a') c = (char)(c - 32);
  check(abi_strings(elf + z(upper.c_str())).empty(), "upper case is not how the build writes it");
  check(abi_strings(elf + z(a14.c_str()) + z(a14.c_str())).size() == 1, "the same string twice counts once");
  check(abi_strings(elf + z(a14.c_str()) + z(a18.c_str())).size() == 2, "two different ones are both kept");

  // The verdict.
  check(compare({a18}, {a18}).verdict == Verdict::same, "a module of this runtime's ABI is the same");
  check(compare({"0000000000000000000000000000000000000000000000000000000000000000", a18}, {a18}).verdict == Verdict::same,
        "a hash of the app's own beside the ABI does not matter");
  Check other = compare({a14}, {a18});
  check(other.verdict == Verdict::other, "a 2026.12.14 module on the 2026.12.18 runtime is another ABI");
  check(other.module_abi == "9ce9a348" && other.runtime_abi == "95408437", "both ABIs are named by their first 8 digits", other.module_abi + " " + other.runtime_abi);
  Check two = compare({a14, "1111111111111111111111111111111111111111111111111111111111111111"}, {a18});
  check(two.verdict == Verdict::other && two.module_abi.empty(), "with two candidates in the module none is named as its ABI");
  check(compare({}, {a18}).verdict == Verdict::unknown, "a module with no ABI string is started as before");
  check(compare({a14}, {}).verdict == Verdict::unknown, "a runtime with no ABI string decides nothing");
  check(compare({a14}, {a14, a18}).verdict == Verdict::unknown, "a runtime with two decides nothing");

  // The line: the app, why, and what to do.
  const std::string flat = refusal("visits", "/srv/apps/visits/module.so", other, "");
  check(flat == "app visits: /srv/apps/visits/module.so was built for runtime ABI 9ce9a348; this sproutd runs ABI 95408437, so it cannot start here: build it again with this sproutd (sproutd build, or sproutd serve on its project)", "the line for a folder", flat);
  const std::string rel = refusal("visits", "/srv/apps/visits/current/module.so", other, "20261214T120000Z");
  check(has(rel, "deploy it again (sproutboat deploy --host)") && !has(rel, "sproutd build"), "a deployed release is deployed again", rel);
  const std::string unnamed = refusal("visits", "m.so", two, "");
  check(has(unnamed, "was built by another sproutd version; this sproutd runs ABI 95408437"), "no ABI of its own: another sproutd version", unnamed);

  if (failures) { printf("%d failed\n", failures); return 1; }
  printf("module-abi: ok\n");
  return 0;
}
