// What the open daemon does with a request for a static asset (src/assets-serve.h): the decision for a path (routing, HTML handling, not-found handling,
// run_worker_first, methods), hostile paths, redirects that cannot leave the site, the safe open of a file, the validator and ranges. Portable POSIX:
//   c++ -std=c++17 -Wall -Wextra -Werror -o /tmp/assets-serve-test test/assets-serve-test.cpp && /tmp/assets-serve-test
#include "../src/assets-serve.h"
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <set>
#include <sys/stat.h>

static int failures = 0;
static void check(bool ok, const char* what, const std::string& detail = "") {
  if (!ok) { failures++; printf("FAIL %s %s\n", what, detail.c_str()); }
}
using namespace assetsrv;

static const std::set<std::string> kFiles = {"index.html", "about.html", "blog/index.html", "style.css", "404.html", "docs/404.html", "docs/guide/index.html", "docs/intro.html",
                                              ".well-known/security.txt", "secret/key.txt", "only/index.html", "only.html.bak", "a b.html", "ünï.html"};
static Exists in(const std::set<std::string>& files = kFiles) { return [files](const std::string& rel) { return files.count(rel) > 0; }; }
static std::string show(const Plan& p) {
  switch (p.kind) {
    case Kind::Worker: return "worker";
    case Kind::NotFound: return "404";
    case Kind::MethodNotAllowed: return "405";
    case Kind::File: return "file:" + p.rel + ":" + std::to_string(p.status);
    case Kind::Redirect: return "307:" + p.location;
  }
  return "?";
}
static std::string run(const Conf& c, const std::string& method, const std::string& path, const std::string& query = "", bool navigation = false, const std::set<std::string>& files = kFiles) {
  return show(decide(c, method, path, query, navigation, in(files)));
}
static Conf conf(Html h = Html::Auto, NotFound n = NotFound::None, bool worker = true) {
  Conf c;
  c.dir = "/srv/site";
  c.html = h;
  c.not_found = n;
  c.worker = worker;
  return c;
}

int main() {
  // The config token.
  {
    Conf c = conf(Html::Drop, NotFound::Page404);
    c.first_all = false;
    c.first = {"/api/*", "!/api/open,x"};
    c.dir = "/srv/my site/%x";
    Conf back;
    std::string err;
    check(decode(encode(c), back, err) && back.dir == c.dir && back.html == Html::Drop && back.not_found == NotFound::Page404 && back.worker && back.first == c.first, "the config token round-trips, spaces, % and commas included", err + encode(c));
    check(encode(c).find(' ') == std::string::npos, "the token is one word");
    Conf bad;
    check(!decode("dir=/x,html=sometimes", bad, err) && !decode("html=none", bad, err) && !decode("dir=relative", bad, err) && !decode("dir=/x,first=api/*", bad, err) && !decode("dir=/x,zzz=1", bad, err) && !decode("dir=/x,notfound=maybe", bad, err) && !decode("dir=/x%zz", bad, err) && !decode("dir=/x%4", bad, err) && !decode("dir=/x,worker=2", bad, err), "bad tokens are refused", err);
    check(decode("dir=/x,first=all", bad, err) && bad.first_all, "first=all");
    std::string t;
    check(!dec("%", t) && !dec("%1", t) && dec("%41", t) && t == "A" && dec("a%2Fb", t) && t == "a/b", "percent decoding");
  }
  // glob and run_worker_first.
  {
    check(glob("/api/*", "/api/x/y") && glob("/api/*", "/api/") && !glob("/api/*", "/api") && glob("/*.css", "/a/b.css") && !glob("/*.css", "/a.css.map") && glob("*", "") && glob("/a*b*c", "/aXbYc") && !glob("/a*b*c", "/aXbY"), "glob");
    Conf c = conf();
    c.first = {"/api/*", "!/api/open"};
    check(worker_first(c, "/api/x") && !worker_first(c, "/api/open") && !worker_first(c, "/other"), "rules: a match sends it to the worker, a negation takes it back");
    c.first = {"!/only-negative"};
    check(!worker_first(c, "/anything"), "only negations never send anything to the worker");
    c.first.clear();
    c.first_all = true;
    check(worker_first(c, "/x") && run(c, "GET", "/") == "worker", "run_worker_first true: the worker sees everything");
    c.worker = false;
    check(!worker_first(c, "/x") && run(c, "GET", "/") == "file:index.html:200", "no worker: nothing is worker-first");
  }
  // Hostile paths: never a file, never an error that leaks.
  {
    const char* hostile[] = {"/..", "/../etc/passwd", "/a/../../etc/passwd", "/%2e%2e/etc/passwd", "/%2E%2E/", "/..%2f..%2fetc/passwd", "/blog/%2e%2e/%2e%2e/x", "/a%2fb", "/a%5cb", "/a\\b",
                             "//evil.com/x", "/x//y", "/%00", "/index.html%00.png", "/a\x01", "/a\x7f", "/%0d%0a", "/.", "/./index.html", "/%2e/index.html", "/.env", "/.git/config", "/secret/../.env",
                             "/_headers", "/_redirects", "/%5f%68eaders", "/%", "/%zz", "/%4", "/blog/%", "relative", "", "/.well-known/../index.html", "/.well-known/.hidden", "/dir/.hidden/x"};
    Conf c = conf(Html::Auto, NotFound::None, false);
    for (const char* h : hostile) {
      std::set<std::string> files = kFiles;
      files.insert({".env", ".git/config", "_headers", "_redirects", "etc/passwd", "x", "a/b", "a\\b", ".well-known/.hidden", "dir/.hidden/x"});
      const std::string got = run(c, "GET", h, "", false, files);
      check(got == "404" || got == "307:/" || got.rfind("307:", 0) != 0, "a hostile path is never a file", std::string(h) + " -> " + got);
      check(got.rfind("file:", 0) != 0, "a hostile path is not a file", std::string(h) + " -> " + got);
    }
    check(run(c, "GET", "/%2e%2e/etc/passwd", "", false, {"etc/passwd"}) == "404", "an encoded .. does not reach etc/passwd");
    check(run(c, "GET", std::string(5000, 'a').insert(0, "/")) == "404" && run(c, "GET", "/" + std::string(300, 'a')) == "404", "an overlong path or segment is refused");
    // A hostile path goes to the worker when there is one (never to a 404 page): the app decides.
    check(run(conf(), "GET", "/../x") == "worker" && run(conf(Html::Auto, NotFound::Page404), "GET", "/../x", "", true) == "worker", "with a worker, a refused path goes to the worker");
  }
  // Redirects cannot leave the site, and keep the query.
  {
    std::set<std::string> files = {"index.html", "evil.com/x.html", "evil.com/index.html", "a.html"};
    Conf c = conf();
    check(run(c, "GET", "/evil.com/x.html", "", false, files) == "307:/evil.com/x", "a redirect stays under /");
    check(run(c, "GET", "/a.html", "q=1&r=2", false, files) == "307:/a?q=1&r=2", "the query survives a redirect");
    check(run(c, "GET", "/a.html", "x=%0d%0aSet-Cookie:a", false, files) == "307:/a?x=%0d%0aSet-Cookie:a", "an encoded line break in the query stays encoded");
    check(run(c, "GET", "/a.html", std::string("x=\r\nSet-Cookie: a"), false, files) == "307:/a", "a raw line break drops the query");
    check(run(c, "GET", "//evil.com/a.html", "", false, files) == "worker", "//host is not a path here");
    check(run(c, "GET", "/%2f%2fevil.com/a.html", "", false, files) == "worker", "an encoded // is refused");
    check(location_of({"a b", "ünï", "x%y"}, true, "") == "/a%20b/%C3%BCn%C3%AF/x%25y/", "segments are encoded in a Location", location_of({"a b", "ünï", "x%y"}, true, ""));
    check(location_of({}, true, "") == "/", "the root");
  }
  // auto-trailing-slash (the default): what workerd's own test asks of it.
  {
    Conf c = conf();
    check(run(c, "GET", "/") == "file:index.html:200", "auto: / is index.html");
    check(run(c, "GET", "/about") == "file:about.html:200", "auto: /about is about.html");
    check(run(c, "GET", "/about.html") == "307:/about", "auto: /about.html redirects to /about");
    check(run(c, "GET", "/index.html") == "307:/", "auto: /index.html redirects to /");
    check(run(c, "GET", "/blog/") == "file:blog/index.html:200", "auto: /blog/ is blog/index.html");
    check(run(c, "GET", "/blog") == "307:/blog/", "auto: /blog redirects to /blog/");
    check(run(c, "GET", "/blog/index.html") == "307:/blog/", "auto: /blog/index.html redirects to /blog/");
    check(run(c, "GET", "/about/") == "307:/about", "auto: /about/ redirects to /about");
    check(run(c, "GET", "/style.css") == "file:style.css:200", "auto: a file by its name");
    check(run(c, "GET", "/style.css/") == "worker", "auto: a file with a slash is not found");
    check(run(c, "GET", "/.well-known/security.txt") == "file:.well-known/security.txt:200", "auto: .well-known is served");
    check(run(c, "GET", "/missing") == "worker" && run(conf(Html::Auto, NotFound::None, false), "GET", "/missing") == "404", "auto: a miss is the worker's, or a 404 without one");
    check(run(c, "HEAD", "/about") == "file:about.html:200" && run(c, "HEAD", "/about.html") == "307:/about", "HEAD is GET");
    check(run(c, "POST", "/about") == "405" && run(c, "PUT", "/style.css") == "405" && run(c, "POST", "/missing") == "worker" && run(c, "POST", "/about.html") == "worker", "a POST to a file is 405; to anything else, the worker");
    check(run(c, "GET", "/a%20b") == "file:a b.html:200" && run(c, "GET", "/%C3%BCn%C3%AF") == "file:ünï.html:200", "percent-encoded names are decoded once");
    check(run(c, "GET", "/a%2520b") == "worker", "and not twice");
    check(run(c, "GET", "/only") == "307:/only/", "auto: a directory with an index only redirects");
    check(run(c, "GET", "/only.html.bak") == "file:only.html.bak:200", "auto: a name that merely contains .html");
  }
  // force-trailing-slash.
  {
    Conf c = conf(Html::Force);
    check(run(c, "GET", "/") == "file:index.html:200" && run(c, "GET", "/blog/") == "file:blog/index.html:200", "force: directories by their slash");
    check(run(c, "GET", "/about/") == "file:about.html:200", "force: about.html is served at /about/");
    check(run(c, "GET", "/about") == "307:/about/" && run(c, "GET", "/blog") == "307:/blog/", "force: /about and /blog gain the slash");
    check(run(c, "GET", "/about.html") == "307:/about/" && run(c, "GET", "/blog/index.html") == "307:/blog/", "force: .html and index.html go to the slash form");
    check(run(c, "GET", "/style.css") == "file:style.css:200", "force: other files by name");
  }
  // drop-trailing-slash.
  {
    Conf c = conf(Html::Drop);
    check(run(c, "GET", "/") == "file:index.html:200", "drop: the root keeps its slash");
    check(run(c, "GET", "/about") == "file:about.html:200" && run(c, "GET", "/blog") == "file:blog/index.html:200", "drop: /about and /blog");
    check(run(c, "GET", "/about/") == "307:/about" && run(c, "GET", "/blog/") == "307:/blog", "drop: the slash is dropped");
    check(run(c, "GET", "/about.html") == "307:/about" && run(c, "GET", "/blog/index.html") == "307:/blog" && run(c, "GET", "/index.html") == "307:/", "drop: .html and index.html go to the bare form");
  }
  // none.
  {
    Conf c = conf(Html::None);
    check(run(c, "GET", "/about.html") == "file:about.html:200" && run(c, "GET", "/about") == "worker", "none: exact names only");
    check(run(c, "GET", "/") == "file:index.html:200" && run(c, "GET", "/blog/") == "file:blog/index.html:200" && run(c, "GET", "/blog") == "worker", "none: a directory with its slash has its index");
    check(run(c, "GET", "/blog/index.html") == "file:blog/index.html:200", "none: no redirect to the slash form");
  }
  // not_found_handling.
  {
    Conf page = conf(Html::Auto, NotFound::Page404);
    check(run(page, "GET", "/nope", "", false) == "worker", "404-page: a plain request goes to the worker");
    check(run(page, "GET", "/nope", "", true) == "file:404.html:404", "404-page: a navigation gets the 404 page");
    check(run(page, "GET", "/docs/nope", "", true) == "file:docs/404.html:404" && run(page, "GET", "/docs/guide/nope", "", true) == "file:docs/404.html:404" && run(page, "GET", "/docs/guide/x/y", "", true) == "file:docs/404.html:404", "404-page: the nearest 404.html up the tree");
    check(run(page, "GET", "/blog/nope", "", true) == "file:404.html:404" && run(page, "GET", "/docs/nope/", "", true) == "file:docs/404.html:404", "404-page: from the root, or from the directory of a trailing slash");
    check(run(page, "GET", "/nope", "", true, {"index.html"}) == "worker", "404-page with no 404.html at all: the worker");
    check(run(conf(Html::Auto, NotFound::Page404, false), "GET", "/nope", "", false) == "file:404.html:404", "404-page with no worker: every GET");
    check(run(page, "POST", "/nope", "", true) == "worker", "404-page: not for a POST");
    Conf spa = conf(Html::Auto, NotFound::Spa);
    check(run(spa, "GET", "/a/b/c", "", true) == "file:index.html:200" && run(spa, "GET", "/a/b/c", "", false) == "worker", "spa: a navigation gets /index.html (200); a plain request the worker");
    check(run(conf(Html::Auto, NotFound::Spa, false), "GET", "/no/such/page") == "file:index.html:200", "spa with no worker: every GET (workerd's assets-only test)");
    check(run(conf(Html::Auto, NotFound::Spa, false), "GET", "/no/such/page", "", false, {"about.html"}) == "404", "spa with no index.html: a 404");
    check(run(spa, "GET", "/about", "", true) == "file:about.html:200", "spa: a real page is still itself");
  }
  // run_worker_first with a pattern list, as workerd's test does.
  {
    Conf c = conf();
    c.first = {"/*.css"};
    check(run(c, "GET", "/style.css") == "worker" && run(c, "GET", "/about") == "file:about.html:200", "['/*.css']");
    c.first = {"/*", "!/about"};
    check(run(c, "GET", "/style.css") == "worker" && run(c, "GET", "/about") == "file:about.html:200", "['/*', '!/about']");
    c.first.clear();
    c.first_all = true;
    check(run(c, "GET", "/about") == "worker", "true");
  }
  // run_worker_first ["/"] (cloudflare/templates email-routing-template): a one-character pattern is the root path alone; the rest is still the files'.
  {
    Conf c = conf();
    c.first = {"/"};
    Conf back;
    std::string err;
    check(decode(encode(c), back, err) && back.first == c.first, "the token for first=/ round-trips", err + encode(c));
    check(decode("dir=/x,first=/", back, err) && back.first.size() == 1 && back.first[0] == "/", "a one-character pattern / is accepted", err);
    check(decode("dir=/x,first=!/", back, err) && back.first.size() == 1 && back.first[0] == "!/", "!/ is accepted", err);
    check(!decode("dir=/x,first=!", back, err) && !decode("dir=/x,first=", back, err) && !decode("dir=/x,first=a", back, err), "a lone !, an empty pattern and one without a leading / are still refused", err);
    check(run(c, "GET", "/") == "worker" && run(c, "GET", "/about") == "file:about.html:200" && run(c, "GET", "/blog/") == "file:blog/index.html:200" && run(c, "GET", "/style.css") == "file:style.css:200", "['/']: the worker for the root path only, the files for the rest");
    c.first = {"/", "!/"};
    check(run(c, "GET", "/") == "file:index.html:200", "['/', '!/']: the negation takes the root back");
    c.first = {"!/"};
    check(!worker_first(c, "/") && !worker_first(c, "/about"), "['!/'] alone sends nothing to the worker");
  }
  // The file, opened safely.
  {
    char tmpl[] = "/tmp/assets-serve-test-XXXXXX";
    char* root = mkdtemp(tmpl);
    check(root != nullptr, "a scratch directory");
    const std::string base = root;
    auto sh = [&](const std::string& cmd) { return system(cmd.c_str()); };
    sh("mkdir -p " + base + "/real/sub " + base + "/outside && echo secret > " + base + "/outside/secret.txt && echo hello > " + base + "/real/a.txt && echo deep > " + base + "/real/sub/b.txt");
    sh("ln -s " + base + "/outside/secret.txt " + base + "/real/link.txt && ln -s " + base + "/outside " + base + "/real/linkdir && ln -s ../outside/secret.txt " + base + "/real/rel.txt");
    sh("ln -s " + base + "/real " + base + "/release && mkfifo " + base + "/real/fifo");
    const std::string dir = base + "/real";
    struct stat st;
    int fd = open_beneath(dir, "a.txt", st);
    check(fd >= 0 && st.st_size == 6, "a file is opened");
    if (fd >= 0) close(fd);
    check(is_file_beneath(dir, "sub/b.txt"), "a file in a folder");
    check(!is_file_beneath(dir, "link.txt") && !is_file_beneath(dir, "rel.txt"), "a symlink to a file is not served, absolute or relative");
    check(!is_file_beneath(dir, "linkdir/secret.txt"), "a file under a symlinked folder is not served");
    check(!is_file_beneath(dir, "../outside/secret.txt") && !is_file_beneath(dir, "sub/../a.txt") && !is_file_beneath(dir, "./a.txt") && !is_file_beneath(dir, "") && !is_file_beneath(dir, "a.txt/") && !is_file_beneath(dir, "sub//b.txt") && !is_file_beneath(dir, "/a.txt"), "dot segments, empty segments and a leading slash are refused by the opener too");
    check(!is_file_beneath(dir, "sub") && !is_file_beneath(dir, "fifo") && !is_file_beneath(dir, "missing"), "a directory, a FIFO and a missing file are not files");
    check(is_file_beneath(base + "/release", "a.txt"), "the directory itself may be a symlink (a release link)");
    check(!is_file_beneath(base + "/nowhere", "a.txt"), "a missing directory serves nothing");
    sh("rm -rf " + base);
  }
  // Types, validators, ranges.
  {
    check(content_type("a.html") == "text/html; charset=utf-8" && content_type("A.CSS") == "text/css; charset=utf-8" && content_type("x.mjs") == "text/javascript; charset=utf-8" && content_type("f.woff2") == "font/woff2" && content_type("noext") == "application/octet-stream" && content_type("a.unknownext") == "application/octet-stream" && content_type("x.svg") == "image/svg+xml", "content types");
    struct stat a{}, b{};
    a.st_size = 10;
    a.st_ino = 5;
    b = a;
    check(etag_of(a) == etag_of(b) && etag_of(a)[0] == '"', "an etag is a quoted token");
    b.st_size = 11;
    check(etag_of(a) != etag_of(b), "size changes the etag");
    b = a;
#ifdef __APPLE__
    b.st_mtimespec.tv_nsec = 7;
#else
    b.st_mtim.tv_nsec = 7;
#endif
    check(etag_of(a) != etag_of(b), "the modification time, to the nanosecond, changes the etag");
    const std::string tag = etag_of(a);
    check(none_match(tag, tag) && none_match("W/" + tag, tag) && none_match("\"x\", " + tag, tag) && none_match("*", tag) && !none_match("\"x\"", tag) && !none_match("", tag) && !none_match("\"x,y\"", tag) && !none_match(",,", tag), "If-None-Match");
    uint64_t f = 0, l = 0;
    check(parse_range("bytes=0-4", 10, f, l) == 1 && f == 0 && l == 4, "a range");
    check(parse_range("bytes=5-", 10, f, l) == 1 && f == 5 && l == 9, "an open range");
    check(parse_range("bytes=-3", 10, f, l) == 1 && f == 7 && l == 9 && parse_range("bytes=-30", 10, f, l) == 1 && f == 0 && l == 9, "a suffix range, clamped");
    check(parse_range("bytes=2-999", 10, f, l) == 1 && l == 9, "an end past the size is clamped");
    check(parse_range("bytes=10-", 10, f, l) == 2 && parse_range("bytes=50-60", 10, f, l) == 2 && parse_range("bytes=-5", 0, f, l) == 2, "a start past the end is unsatisfiable");
    check(parse_range("bytes=0-1,3-4", 10, f, l) == 0 && parse_range("bytes=4-2", 10, f, l) == 0 && parse_range("bytes=a-b", 10, f, l) == 0 && parse_range("items=0-1", 10, f, l) == 0 && parse_range("bytes=", 10, f, l) == 0 && parse_range("bytes=-0", 10, f, l) == 0 && parse_range("bytes=99999999999999999999-", 10, f, l) == 0, "a range that is not one the file can use is ignored (the whole file)");
  }
  if (failures) { printf("%d failed\n", failures); return 1; }
  printf("assets-serve: all passed\n");
  return 0;
}
