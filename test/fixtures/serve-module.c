#include "native-host-abi.h"
#include <errno.h>
#include <fcntl.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/mman.h>
#include <sys/resource.h>
#include <unistd.h>
// Trusted fixture for test/sproutd-serve-smoke.ts (`sproutd serve`, the open default provider): a stand-in runtime (module-a.so) whose "app module" is a
// TEXT FILE, so a deploy is visible in what the app answers. The app's module is the file SB_APP_MODULE names (the version store's copy).
//   /            the module file's first line (what a deploy changed)
//   /host        the Host header the app was given
//   /url         the request URL the app was given
//   /pid         the worker's pid
//   /limits      "data=SOFT/HARD nofile=SOFT cpu=SOFT" (the worker's rlimits, as setrlimit made them)
//   /mem?mb=N    maps N MiB of private writable memory and touches it: "allocated N" or, when the data limit refuses, "enomem N" (the worker lives)
//   /env?name=N  the worker's environment variable N (what a secrets file gives it), or "(unset)"
//   /spin        loops forever (the per-request CPU budget ends the worker)
//   /sleep?ms=N  answers after N ms with no CPU
// The module's text can also make a bad deploy (the first line, read when the worker starts): "fail ..." answers 500 on /, like a handler that throws on its first
// requests (the daemon's probation rolls such a version back); "init-fail ..." makes the worker's init fail, so the deploy is refused and the old version stays.
static SproutHostV1 host;
static int failing;
static int init(const SproutHostV1* hooks) {
  if (!hooks || hooks->version != 1 || hooks->size != sizeof(*hooks)) return -1;
  host = *hooks;
  const char* module = getenv("SB_APP_MODULE");
  int fd = module ? open(module, O_RDONLY | O_CLOEXEC) : -1;
  if (fd >= 0) {
    char head[16] = {0};
    ssize_t got = read(fd, head, sizeof(head) - 1);
    close(fd);
    if (got >= 9 && !strncmp(head, "init-fail", 9)) return -1;
    failing = got >= 4 && !strncmp(head, "fail", 4);
  }
  return 0;
}
static void answer(SproutReply reply, void* context, int status, const char* body) { reply(context, status, NULL, 0, (SproutBytes){body, strlen(body)}); }
static int same(SproutBytes b, const char* s) { return b.length == strlen(s) && !memcmp(b.data, s, b.length); }
static int dispatch(const SproutRequest* request, SproutReply reply, void* context) {
  char path[512];
  size_t n = request->url.length < sizeof(path) - 1 ? request->url.length : sizeof(path) - 1;
  memcpy(path, request->url.data, n);
  path[n] = 0;
  const char* p = strstr(path, "://");
  p = p ? strchr(p + 3, '/') : path;
  if (!p) p = "/";
  char out[1024];
  if (!strcmp(p, "/host")) {
    for (size_t i = 0; i < request->header_count; i++)
      if (same(request->headers[i].name, "host")) { snprintf(out, sizeof(out), "%.*s", (int)request->headers[i].value.length, request->headers[i].value.data); answer(reply, context, 200, out); return 0; }
    answer(reply, context, 200, "(none)");
    return 0;
  }
  if (!strcmp(p, "/url")) { snprintf(out, sizeof(out), "%s", path); answer(reply, context, 200, out); return 0; }
  if (!strcmp(p, "/pid")) { snprintf(out, sizeof(out), "%d", (int)getpid()); answer(reply, context, 200, out); return 0; }
  if (!strcmp(p, "/limits")) {
    struct rlimit d, f, c;
    getrlimit(RLIMIT_DATA, &d); getrlimit(RLIMIT_NOFILE, &f); getrlimit(RLIMIT_CPU, &c);
    snprintf(out, sizeof(out), "data=%llu/%llu nofile=%llu cpu=%llu", (unsigned long long)d.rlim_cur, (unsigned long long)d.rlim_max, (unsigned long long)f.rlim_cur, (unsigned long long)c.rlim_cur);
    answer(reply, context, 200, out);
    return 0;
  }
  if (!strncmp(p, "/mem?mb=", 8)) {
    long mb = atol(p + 8);
    void* m = mmap(NULL, (size_t)mb << 20, PROT_READ | PROT_WRITE, MAP_PRIVATE | MAP_ANONYMOUS, -1, 0);
    if (m == MAP_FAILED) { snprintf(out, sizeof(out), "enomem %ld", mb); answer(reply, context, 200, out); return 0; }
    memset(m, 1, (size_t)mb << 20);
    munmap(m, (size_t)mb << 20);
    snprintf(out, sizeof(out), "allocated %ld", mb);
    answer(reply, context, 200, out);
    return 0;
  }
  if (!strncmp(p, "/env?name=", 10)) {
    const char* v = getenv(p + 10);
    snprintf(out, sizeof(out), "%s", v ? v : "(unset)");
    answer(reply, context, 200, out);
    return 0;
  }
  if (!strcmp(p, "/spin")) { volatile unsigned long x = 0; for (;;) x++; }
  if (!strncmp(p, "/sleep?ms=", 10)) { usleep((useconds_t)atol(p + 10) * 1000); answer(reply, context, 200, "slept"); return 0; }
  if (failing) { answer(reply, context, 500, "boom"); return 0; }
  const char* module = getenv("SB_APP_MODULE");
  int fd = module ? open(module, O_RDONLY | O_CLOEXEC) : -1;
  if (fd < 0) { answer(reply, context, 500, "no module"); return 0; }
  ssize_t got = read(fd, out, sizeof(out) - 1);
  close(fd);
  if (got < 0) got = 0;
  out[got] = 0;
  char* nl = strchr(out, '\n');
  if (nl) *nl = 0;
  answer(reply, context, 200, out);
  return 0;
}
static void fire(uint32_t id) { (void)id; }
static void quiet(void) {}
static int io_fd(void) { return -1; }
static void io_ready(void) {}
static int prepare(void) { return 0; }
const SproutModuleV1* sprout_module_v1(void) {
  static const SproutModuleV1 api = {1, sizeof(api), init, dispatch, fire, quiet, io_fd, io_ready};
  return &api;
}
const SproutTemplateV1* sprout_template_v1(void) {
  static const SproutTemplateV1 api = {1, sizeof(api), 1, prepare};
  return &api;
}
