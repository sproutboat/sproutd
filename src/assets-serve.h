// Static assets for the open daemon (`sproutd serve`, wrangler `assets`): what a request for a path does, as Cloudflare's assets do it, and the safe way to
// open the file. Portable POSIX and free of the rest of native-host.cpp, so test/assets-serve-test.cpp compiles it alone:
//   c++ -std=c++17 -Wall -Wextra -Werror -o /tmp/assets-serve-test test/assets-serve-test.cpp && /tmp/assets-serve-test
//
// The open daemon has no edge in front of it, so its frontend answers from the directory before the request reaches the worker (the Cloud's edge does
// the same from its asset store: this is not that code, and the Cloud's daemon never gets an `assets` line: native-host refuses one unless the open
// provider is selected). Files are looked up as each request arrives, so an edit is seen at once.
//
// What a request does (Cloudflare "Static Assets", routing and HTML handling; workerd's `AssetsService` behaves the same on the cases its tests cover):
//   1. run_worker_first: `true`, or a path that matches a rule and no `!` rule: the worker, never a file (the worker may call env.ASSETS.fetch).
//   2. html_handling picks the file for the path (auto-trailing-slash, the default; force-trailing-slash; drop-trailing-slash; none) or a 307 to the form
//      that serves it (`/about.html` -> `/about`, `/blog` -> `/blog/`).
//   3. No file: not_found_handling `404-page` (the nearest 404.html up the tree, status 404) or `single-page-application` (/index.html, status 200) for a
//      navigation request (Sec-Fetch-Mode: navigate), or for any GET when the app has no worker of its own (no `main`). Otherwise the worker, or a plain 404
//      when there is none.
//   4. A method other than GET or HEAD on a path that is a file: 405. Anywhere else those methods go to the worker.
// Never served: a path with a `.` or `..` segment, an empty segment, a backslash, a control character or NUL (raw or percent-encoded), a symlink anywhere
// under the directory, anything that is not a regular file, a dot file or folder (except `.well-known`), and `_headers`, `_redirects` and `.assetsignore`
// at the root. A path that fails these is "no file", so the worker or the 404 answers it.
#pragma once
#include <cerrno>
#include <cstdint>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <fcntl.h>
#include <functional>
#include <string>
#include <sys/stat.h>
#include <unistd.h>
#include <vector>

namespace assetsrv {

enum class Html { Auto, Force, Drop, None };
enum class NotFound { None, Page404, Spa };

struct Conf {
  std::string dir;  // absolute; empty: no assets
  Html html = Html::Auto;
  NotFound not_found = NotFound::None;
  bool worker = true;                  // the app has a worker of its own (wrangler `main`)
  bool first_all = false;              // run_worker_first: true
  std::vector<std::string> first;      // run_worker_first: patterns, `!` negates
};

// ---- the config word: one token, `dir=/abs,html=auto-trailing-slash,notfound=404-page,worker=1,first=/api/*,first=!/api/ok` with %XX for what is not plain ----

inline std::string enc(const std::string& s) {
  static const char hex[] = "0123456789ABCDEF";
  std::string out;
  for (unsigned char c : s) {
    if (isalnum(c) || strchr("/._*!:@~+-", c)) out += (char)c;
    else { out += '%'; out += hex[c >> 4]; out += hex[c & 15]; }
  }
  return out;
}
inline int hexval(char c) { return c >= '0' && c <= '9' ? c - '0' : c >= 'a' && c <= 'f' ? c - 'a' + 10 : c >= 'A' && c <= 'F' ? c - 'A' + 10 : -1; }
inline bool dec(const std::string& s, std::string& out) {
  out.clear();
  for (size_t i = 0; i < s.size(); i++) {
    if (s[i] != '%') { out += s[i]; continue; }
    if (i + 2 >= s.size()) return false;  // a % with fewer than two characters after it
    const int a = hexval(s[i + 1]), b = hexval(s[i + 2]);
    if (a < 0 || b < 0) return false;
    out += (char)(a * 16 + b);
    i += 2;
  }
  return true;
}
inline const char* html_name(Html h) { return h == Html::Auto ? "auto-trailing-slash" : h == Html::Force ? "force-trailing-slash" : h == Html::Drop ? "drop-trailing-slash" : "none"; }
inline const char* not_found_name(NotFound n) { return n == NotFound::Page404 ? "404-page" : n == NotFound::Spa ? "single-page-application" : "none"; }
inline bool parse_html(const std::string& s, Html& out) {
  if (s == "auto-trailing-slash") out = Html::Auto;
  else if (s == "force-trailing-slash") out = Html::Force;
  else if (s == "drop-trailing-slash") out = Html::Drop;
  else if (s == "none") out = Html::None;
  else return false;
  return true;
}
inline bool parse_not_found(const std::string& s, NotFound& out) {
  if (s == "none") out = NotFound::None;
  else if (s == "404-page") out = NotFound::Page404;
  else if (s == "single-page-application") out = NotFound::Spa;
  else return false;
  return true;
}
inline std::string encode(const Conf& c) {
  std::string t = "dir=" + enc(c.dir) + ",html=" + html_name(c.html) + ",notfound=" + not_found_name(c.not_found) + ",worker=" + (c.worker ? "1" : "0");
  if (c.first_all) t += ",first=all";
  for (const auto& p : c.first) t += ",first=" + enc(p);
  return t;
}
// False with `err` for a token this daemon does not understand.
inline bool decode(const std::string& token, Conf& out, std::string& err) {
  out = Conf();
  size_t at = 0;
  while (at <= token.size()) {
    size_t end = token.find(',', at);
    if (end == std::string::npos) end = token.size();
    const std::string part = token.substr(at, end - at);
    at = end + 1;
    if (part.empty()) { if (end >= token.size()) break; continue; }
    const size_t eq = part.find('=');
    if (eq == std::string::npos) { err = "\"" + part + "\" is not key=value"; return false; }
    const std::string key = part.substr(0, eq);
    std::string value;
    if (!dec(part.substr(eq + 1), value)) { err = "a bad %-escape in " + key; return false; }
    if (key == "dir") { if (value.empty() || value[0] != '/' || value.find('\0') != std::string::npos) { err = "dir is an absolute path"; return false; } out.dir = value; }
    else if (key == "html") { if (!parse_html(value, out.html)) { err = "html is auto-trailing-slash, force-trailing-slash, drop-trailing-slash or none"; return false; } }
    else if (key == "notfound") { if (!parse_not_found(value, out.not_found)) { err = "notfound is none, 404-page or single-page-application"; return false; } }
    else if (key == "worker") { if (value != "0" && value != "1") { err = "worker is 0 or 1"; return false; } out.worker = value == "1"; }
    else if (key == "first") {
      if (value == "all") out.first_all = true;
      else if (!value.empty() && (value[0] == '/' || (value.size() >= 2 && value[0] == '!' && value[1] == '/'))) out.first.push_back(value);  // "/" alone is a pattern: the root path
      else { err = "first is all or a pattern that starts with / or !/"; return false; }
    } else { err = "unknown key " + key; return false; }
  }
  if (out.dir.empty()) { err = "dir is required"; return false; }
  if (out.first.size() > 100) { err = "at most 100 run_worker_first patterns"; return false; }
  return true;
}

// ---- run_worker_first ----

// `*` matches any run of characters (`/` included); everything else is literal. Anchored at both ends.
inline bool glob(const std::string& pattern, const std::string& text) {
  size_t p = 0, t = 0, star = std::string::npos, mark = 0;
  while (t < text.size()) {
    if (p < pattern.size() && pattern[p] == '*') { star = p++; mark = t; }
    else if (p < pattern.size() && pattern[p] == text[t]) { p++; t++; }
    else if (star != std::string::npos) { p = star + 1; t = ++mark; }
    else return false;
  }
  while (p < pattern.size() && pattern[p] == '*') p++;
  return p == pattern.size();
}
// True when the worker sees PATH (the request path, as sent, without the query) before any file does.
inline bool worker_first(const Conf& c, const std::string& path) {
  if (!c.worker) return false;
  if (c.first_all) return true;
  bool hit = false;
  for (const auto& rule : c.first) {
    if (rule[0] == '!') { if (glob(rule.substr(1), path)) return false; }
    else if (glob(rule, path)) hit = true;
  }
  return hit;
}

// ---- the path ----

struct Path {
  std::vector<std::string> segs;  // decoded, none empty, none "." or ".."
  bool slash = false;             // the path ends in "/" (and "/" itself)
};
// The request path (no query) as safe segments, or false: see the list of what is never served at the top of this file.
inline bool split_path(const std::string& raw, Path& out) {
  out = Path();
  if (raw.empty() || raw[0] != '/' || raw.size() > 4096) return false;
  for (unsigned char c : raw) if (c < 0x20 || c == 0x7f || c == '\\') return false;
  out.slash = raw.back() == '/';
  size_t at = 1;
  while (at < raw.size()) {
    size_t end = raw.find('/', at);
    if (end == std::string::npos) end = raw.size();
    const std::string piece = raw.substr(at, end - at);
    at = end + 1;
    if (piece.empty()) return false;  // "//"
    std::string seg;
    if (!dec(piece, seg)) return false;
    if (seg.empty() || seg.size() > 255 || seg == "." || seg == "..") return false;
    for (unsigned char c : seg) if (c < 0x20 || c == 0x7f || c == '/' || c == '\\') return false;
    out.segs.push_back(seg);
  }
  return true;
}
// A relative path ("a/b.html") the directory may serve: no dot entry but a top-level `.well-known`, and none of the three config files at the root.
inline bool servable(const std::vector<std::string>& segs) {
  for (size_t i = 0; i < segs.size(); i++) if (segs[i][0] == '.' && !(i == 0 && segs[i] == ".well-known")) return false;
  if (segs.size() == 1 && (segs[0] == "_headers" || segs[0] == "_redirects")) return false;
  return true;
}
inline std::string join(const std::vector<std::string>& segs, size_t count, const char* tail = "") {
  std::string out;
  for (size_t i = 0; i < count && i < segs.size(); i++) { if (i) out += '/'; out += segs[i]; }
  if (*tail) { if (!out.empty()) out += '/'; out += tail; }
  return out;
}
// A Location path: each segment percent-encoded (so nothing in it can turn "/x" into "//host"), then "/" for a trailing slash.
inline std::string location_of(const std::vector<std::string>& segs, bool slash, const std::string& query) {
  static const char hex[] = "0123456789ABCDEF";
  std::string out = "/";
  for (size_t i = 0; i < segs.size(); i++) {
    if (i) out += '/';
    for (unsigned char c : segs[i]) {
      if (isalnum(c) || strchr("-._~!$&'()*+,;=:@", c)) out += (char)c;
      else { out += '%'; out += hex[c >> 4]; out += hex[c & 15]; }
    }
  }
  if (slash && !segs.empty()) out += '/';
  if (!query.empty()) {
    for (unsigned char c : query) if (c < 0x20 || c == 0x7f) return out;  // a query with control characters is dropped
    out += "?" + query;
  }
  return out;
}

enum class Kind { Worker, File, Redirect, NotFound, MethodNotAllowed };
struct Plan {
  Kind kind = Kind::Worker;
  std::string rel;       // File: the path under the directory
  int status = 200;      // File: 200, or 404 for a 404 page
  std::string location;  // Redirect: 307 to this
};
using Exists = std::function<bool(const std::string&)>;  // is REL a regular file the directory serves

struct Resolved { enum { None, File, Redirect } kind = None; std::string rel; std::vector<std::string> segs; bool slash = false; };

inline bool ends_with(const std::string& s, const char* suffix) { const size_t n = strlen(suffix); return s.size() >= n && !s.compare(s.size() - n, n, suffix); }

// html_handling: the file for the path, or the path to redirect to.
inline Resolved resolve(Html mode, const Path& p, const Exists& has) {
  Resolved r;
  auto file = [&](const std::string& rel) { r.kind = Resolved::File; r.rel = rel; return r; };
  auto redirect = [&](std::vector<std::string> segs, bool slash) { r.kind = Resolved::Redirect; r.segs = std::move(segs); r.slash = slash; return r; };
  const size_t n = p.segs.size();
  const std::string whole = join(p.segs, n);  // "" for the root
  auto ok = [&](const std::string& rel) { return !rel.empty() && has(rel); };
  if (mode == Html::None) return p.slash ? (ok(join(p.segs, n, "index.html")) ? file(join(p.segs, n, "index.html")) : r) : (n && ok(whole) ? file(whole) : r);
  if (p.slash) {
    const std::string index = join(p.segs, n, "index.html");
    if (mode == Html::Drop) {
      if (!n) return ok(index) ? file(index) : r;
      if (ok(whole + ".html") || ok(index)) return redirect(p.segs, false);
      return r;
    }
    if (ok(index)) return file(index);
    if (n && ok(whole + ".html") && mode == Html::Force) return file(whole + ".html");
    if (n && ok(whole + ".html")) return redirect(p.segs, false);  // auto: /about/ is about.html at /about
    return r;
  }
  if (!n) return r;
  const std::string& last = p.segs[n - 1];
  if (last == "index.html") {  // /blog/index.html: the directory's own URL
    if (!ok(whole)) return r;
    std::vector<std::string> parent(p.segs.begin(), p.segs.end() - 1);
    return redirect(parent, mode != Html::Drop);
  }
  if (ends_with(last, ".html")) {  // /about.html: the extensionless URL
    if (!ok(whole)) return r;
    std::vector<std::string> bare = p.segs;
    bare.back() = last.substr(0, last.size() - 5);
    return redirect(bare, mode == Html::Force);
  }
  if (mode == Html::Force) {
    if (ok(whole)) return file(whole);
    if (ok(whole + ".html") || ok(join(p.segs, n, "index.html"))) return redirect(p.segs, true);
    return r;
  }
  if (ok(whole)) return file(whole);
  if (ok(whole + ".html")) return file(whole + ".html");
  if (ok(join(p.segs, n, "index.html"))) return mode == Html::Drop ? file(join(p.segs, n, "index.html")) : redirect(p.segs, true);
  return r;
}

// What the request does. RAW is the path as sent, QUERY what follows "?" (without it), NAVIGATION whether Sec-Fetch-Mode was "navigate".
inline Plan decide(const Conf& c, const std::string& method, const std::string& raw, const std::string& query, bool navigation, const Exists& exists) {
  Plan plan;
  auto otherwise = [&]() { plan.kind = c.worker ? Kind::Worker : Kind::NotFound; return plan; };
  if (worker_first(c, raw)) return plan;
  Path p;
  if (!split_path(raw, p) || !servable(p.segs)) return otherwise();
  auto has = [&](const std::string& rel) {
    std::vector<std::string> segs;
    size_t at = 0;
    while (at <= rel.size()) { size_t end = rel.find('/', at); if (end == std::string::npos) end = rel.size(); segs.push_back(rel.substr(at, end - at)); at = end + 1; }
    return servable(segs) && exists(rel);
  };
  const bool get = method == "GET" || method == "HEAD";
  Resolved r = resolve(c.html, p, has);
  if (r.kind == Resolved::File) {
    if (!get) { plan.kind = Kind::MethodNotAllowed; return plan; }
    plan.kind = Kind::File;
    plan.rel = r.rel;
    return plan;
  }
  if (r.kind == Resolved::Redirect && get) {
    plan.kind = Kind::Redirect;
    plan.location = location_of(r.segs, r.slash, query);
    return plan;
  }
  if (get && c.not_found != NotFound::None && (navigation || !c.worker)) {
    if (c.not_found == NotFound::Spa) {
      if (has("index.html")) { plan.kind = Kind::File; plan.rel = "index.html"; return plan; }
    } else {
      // The nearest 404.html: the request's directory, then each parent.
      const size_t dirs = p.slash ? p.segs.size() : (p.segs.empty() ? 0 : p.segs.size() - 1);
      for (size_t depth = dirs + 1; depth-- > 0;) {
        const std::string rel = join(p.segs, depth, "404.html");
        if (has(rel)) { plan.kind = Kind::File; plan.rel = rel; plan.status = 404; return plan; }
      }
    }
  }
  return otherwise();
}

// ---- the file ----

// Open REL (relative, safe segments) under DIR for reading: DIR itself may be a symlink (a release link), nothing below it may be. Every component is opened
// relative to the one before with O_NOFOLLOW, so a symlink swapped in at any depth, or a `..` that slipped past the checks, cannot leave DIR. Fills `st`;
// -1 unless the result is a regular file.
inline int open_beneath(const std::string& dir, const std::string& rel, struct stat& st) {
  int cur = open(dir.c_str(), O_RDONLY | O_DIRECTORY | O_CLOEXEC);
  if (cur < 0) return -1;
  size_t at = 0;
  for (;;) {
    size_t end = rel.find('/', at);
    const bool last = end == std::string::npos;
    const std::string part = rel.substr(at, last ? std::string::npos : end - at);
    if (part.empty() || part == "." || part == "..") { close(cur); return -1; }
    const int next = openat(cur, part.c_str(), (last ? O_RDONLY : O_RDONLY | O_DIRECTORY) | O_NOFOLLOW | O_CLOEXEC | O_NONBLOCK);
    close(cur);
    if (next < 0) return -1;
    cur = next;
    if (last) break;
    at = end + 1;
  }
  if (fstat(cur, &st) || !S_ISREG(st.st_mode)) { close(cur); return -1; }
  return cur;
}
// A regular file the directory serves, without keeping it open.
inline bool is_file_beneath(const std::string& dir, const std::string& rel) {
  struct stat st;
  const int fd = open_beneath(dir, rel, st);
  if (fd < 0) return false;
  close(fd);
  return true;
}

// The extensions of the Sproutboat edge's table (packages/assets), so a file has the same type here and there.
inline std::string content_type(const std::string& name) {
  static const struct { const char* ext; const char* type; } table[] = {
    {"html", "text/html; charset=utf-8"}, {"css", "text/css; charset=utf-8"}, {"js", "text/javascript; charset=utf-8"}, {"mjs", "text/javascript; charset=utf-8"},
    {"json", "application/json; charset=utf-8"}, {"map", "application/json; charset=utf-8"}, {"txt", "text/plain; charset=utf-8"}, {"md", "text/markdown; charset=utf-8"},
    {"markdown", "text/markdown; charset=utf-8"}, {"xml", "application/xml; charset=utf-8"}, {"svg", "image/svg+xml"}, {"png", "image/png"}, {"jpg", "image/jpeg"},
    {"jpeg", "image/jpeg"}, {"gif", "image/gif"}, {"webp", "image/webp"}, {"avif", "image/avif"}, {"ico", "image/x-icon"}, {"woff2", "font/woff2"}, {"woff", "font/woff"},
    {"ttf", "font/ttf"}, {"wasm", "application/wasm"}, {"webmanifest", "application/manifest+json"},
  };
  const size_t dot = name.rfind('.');
  if (dot == std::string::npos) return "application/octet-stream";
  std::string ext = name.substr(dot + 1);
  for (char& ch : ext) ch = (char)tolower((unsigned char)ch);
  for (const auto& row : table) if (ext == row.ext) return row.type;
  return "application/octet-stream";
}

// The validator: size, modification time (to the nanosecond) and inode, so an edit of the same size inside one second still changes it.
inline std::string etag_of(const struct stat& st) {
  char buf[96];
#ifdef __APPLE__
  const long long ns = (long long)st.st_mtimespec.tv_sec * 1000000000LL + st.st_mtimespec.tv_nsec;
#else
  const long long ns = (long long)st.st_mtim.tv_sec * 1000000000LL + st.st_mtim.tv_nsec;
#endif
  snprintf(buf, sizeof(buf), "\"%llx-%llx-%llx\"", (unsigned long long)st.st_size, (unsigned long long)ns, (unsigned long long)st.st_ino);
  return buf;
}
// If-None-Match: `*`, or any listed tag equal to ETAG by the weak comparison.
inline bool none_match(const std::string& header, const std::string& etag) {
  size_t at = 0;
  while (at < header.size()) {
    while (at < header.size() && (header[at] == ' ' || header[at] == '\t' || header[at] == ',')) at++;
    size_t end = at;
    bool quoted = false;
    while (end < header.size() && (quoted || header[end] != ',')) { if (header[end] == '"') quoted = !quoted; end++; }
    std::string tag = header.substr(at, end - at);
    while (!tag.empty() && (tag.back() == ' ' || tag.back() == '\t')) tag.pop_back();
    at = end;
    if (tag == "*") return true;
    if (tag.compare(0, 2, "W/") == 0) tag = tag.substr(2);
    if (tag == etag) return true;
  }
  return false;
}
// A single `Range: bytes=A-B`, `A-` or `-N` against SIZE. 0 no usable range (serve the whole file), 1 a range (first..last), 2 unsatisfiable (416).
inline int parse_range(const std::string& header, uint64_t size, uint64_t& first, uint64_t& last) {
  if (header.compare(0, 6, "bytes=") != 0 || header.find(',') != std::string::npos) return 0;
  const std::string spec = header.substr(6);
  const size_t dash = spec.find('-');
  if (dash == std::string::npos) return 0;
  auto number = [](const std::string& s, uint64_t& out) {
    if (s.empty() || s.size() > 18) return false;
    out = 0;
    for (char c : s) { if (c < '0' || c > '9') return false; out = out * 10 + (uint64_t)(c - '0'); }
    return true;
  };
  const std::string a = spec.substr(0, dash), b = spec.substr(dash + 1);
  uint64_t x = 0, y = 0;
  if (a.empty()) {  // the last N bytes
    if (!number(b, y) || y == 0) return 0;
    if (size == 0) return 2;
    first = y >= size ? 0 : size - y;
    last = size - 1;
    return 1;
  }
  if (!number(a, x)) return 0;
  if (x >= size) return 2;
  if (b.empty()) y = size - 1;
  else if (!number(b, y) || y < x) return 0;
  first = x;
  last = y >= size ? size - 1 : y;
  return 1;
}

}  // namespace assetsrv
