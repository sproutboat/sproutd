// The port probe (src/listen-probe.h): a port held by a SO_REUSEPORT listener reads as taken, a free one as free.
//   c++ -std=c++17 -Wall -Wextra -Werror -o /tmp/listen-probe-test test/listen-probe-test.cpp && /tmp/listen-probe-test
#include "../src/listen-probe.h"
#include <cstdio>
#include <arpa/inet.h>
#include <netinet/in.h>
#include <sys/socket.h>
#include <unistd.h>

static int failures = 0;
static void check(bool ok, const char* what) {
  if (!ok) { failures++; printf("FAIL %s\n", what); }
}

// A listener on 127.0.0.1 with SO_REUSEPORT, as uSockets binds an explicit port; PORT is what it got.
static int reuseport_listener(long& port) {
  const int fd = socket(AF_INET, SOCK_STREAM | SOCK_CLOEXEC, 0);
  if (fd < 0) return -1;
  int on = 1;
  setsockopt(fd, SOL_SOCKET, SO_REUSEADDR, &on, sizeof(on));
  setsockopt(fd, SOL_SOCKET, SO_REUSEPORT, &on, sizeof(on));
  sockaddr_in address{};
  address.sin_family = AF_INET;
  address.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
  address.sin_port = 0;
  if (bind(fd, reinterpret_cast<sockaddr*>(&address), sizeof(address)) || listen(fd, 16)) { close(fd); return -1; }
  socklen_t length = sizeof(address);
  if (getsockname(fd, reinterpret_cast<sockaddr*>(&address), &length)) { close(fd); return -1; }
  port = ntohs(address.sin_port);
  return fd;
}

// The same on ::1, V6ONLY as a specific-address bind is; -1 where IPv6 loopback is unavailable.
static int reuseport_listener_v6(long& port) {
  const int fd = socket(AF_INET6, SOCK_STREAM | SOCK_CLOEXEC, 0);
  if (fd < 0) return -1;
  int on = 1;
  setsockopt(fd, SOL_SOCKET, SO_REUSEADDR, &on, sizeof(on));
  setsockopt(fd, SOL_SOCKET, SO_REUSEPORT, &on, sizeof(on));
  setsockopt(fd, IPPROTO_IPV6, IPV6_V6ONLY, &on, sizeof(on));
  sockaddr_in6 address{};
  address.sin6_family = AF_INET6;
  address.sin6_addr = in6addr_loopback;
  address.sin6_port = 0;
  if (bind(fd, reinterpret_cast<sockaddr*>(&address), sizeof(address)) || listen(fd, 16)) { close(fd); return -1; }
  socklen_t length = sizeof(address);
  if (getsockname(fd, reinterpret_cast<sockaddr*>(&address), &length)) { close(fd); return -1; }
  port = ntohs(address.sin6_port);
  return fd;
}

int main() {
  using listenprobe::PortState;
  check(listenprobe::probe("127.0.0.1", 0) == PortState::Free, "port 0 is free");
  check(listenprobe::probe("not-an-address", 8787) == PortState::Unknown, "a bad address is unknown, not taken");

  long port = 0;
  const int held = reuseport_listener(port);
  check(held >= 0 && port > 0, "the stand-in listener binds");
  if (held >= 0) {
    // The bug: a second SO_REUSEPORT bind would succeed beside this one; the probe must still say taken.
    check(listenprobe::probe("127.0.0.1", port) == PortState::Taken, "a port held with SO_REUSEPORT is taken");
    close(held);
    check(listenprobe::probe("127.0.0.1", port) == PortState::Free, "the port is free once the listener closes");
  }
  long port6 = 0;
  const int held6 = reuseport_listener_v6(port6);
  if (held6 >= 0) {
    check(listenprobe::probe("::1", port6) == PortState::Taken, "a port held on ::1 with SO_REUSEPORT is taken");
    check(listenprobe::probe("::", port6) == PortState::Taken, "the wildcard probe sees a port held on ::1");
    close(held6);
    check(listenprobe::probe("::1", port6) == PortState::Free, "the ::1 port is free once the listener closes");
  } else {
    printf("skip ::1 checks (no IPv6 loopback)\n");
  }
  if (!failures) printf("ok\n");
  return failures ? 1 : 0;
}
