// Is a TCP port already held on an address, before the frontend binds it? Header-only so test/listen-probe-test.cpp can compile it alone:
//   c++ -std=c++17 -Wall -Wextra -Werror -o /tmp/listen-probe-test test/listen-probe-test.cpp && /tmp/listen-probe-test
//
// uSockets binds an explicit port with SO_REUSEPORT, so a second daemon on the same port used to start beside the first and the kernel split
// new connections between them: a leftover `sproutd serve` kept answering some requests with its old build. The probe binds the address
// without SO_REUSEPORT (SO_REUSEADDR only, as the real bind does, so a port in TIME_WAIT after a stop still counts as free): EADDRINUSE
// means something already holds it. The probe socket is closed at once and never listens, so it takes no connection; the caller skips the
// probe when it inherited the running daemon's listeners (the restart handover), which is the one overlap that is meant to happen.
#pragma once
#include <cerrno>
#include <cstring>
#include <string>
#include <arpa/inet.h>
#include <netinet/in.h>
#include <sys/socket.h>
#include <unistd.h>

namespace listenprobe {

enum class PortState { Free, Taken, Unknown };

// Probe HOST:PORT. Port 0 (an ephemeral port, chosen by the bind) is Free. Unknown is for an address or error the probe cannot judge:
// the caller goes on and lets the real bind say what is wrong.
inline PortState probe(const std::string& host, long port) {
  if (port <= 0) return PortState::Free;
  sockaddr_storage address{};
  socklen_t length = 0;
  int family = AF_INET;
  auto* v4 = reinterpret_cast<sockaddr_in*>(&address);
  auto* v6 = reinterpret_cast<sockaddr_in6*>(&address);
  if (inet_pton(AF_INET, host.c_str(), &v4->sin_addr) == 1) {
    v4->sin_family = AF_INET;
    v4->sin_port = htons(static_cast<unsigned short>(port));
    length = sizeof(sockaddr_in);
  } else if (inet_pton(AF_INET6, host.c_str(), &v6->sin6_addr) == 1) {
    family = AF_INET6;
    v6->sin6_family = AF_INET6;
    v6->sin6_port = htons(static_cast<unsigned short>(port));
    length = sizeof(sockaddr_in6);
  } else {
    return PortState::Unknown;
  }
  const int fd = socket(family, SOCK_STREAM | SOCK_CLOEXEC, 0);
  if (fd < 0) return PortState::Unknown;
  int on = 1;
  setsockopt(fd, SOL_SOCKET, SO_REUSEADDR, &on, sizeof(on));
  if (family == AF_INET6) {
    // A specific address probes itself only; the wildcard probes dual-stack, as the frontend binds it.
    const int v6only = host == "::" ? 0 : 1;
    setsockopt(fd, IPPROTO_IPV6, IPV6_V6ONLY, &v6only, sizeof(v6only));
  }
  const int bound = bind(fd, reinterpret_cast<sockaddr*>(&address), length);
  const int error = errno;
  close(fd);
  if (bound == 0) return PortState::Free;
  return error == EADDRINUSE ? PortState::Taken : PortState::Unknown;
}

}  // namespace listenprobe
