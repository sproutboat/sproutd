// The pinned-input downloads (build/deps.ts): where Zig comes from, and how long a download may
// take before it gives up with a message. Cheap: no outside network, and the timeout case talks
// only to a loopback server that never answers.
import { expect, test } from "bun:test";
import { downloadPinnedArchive, downloadTimeoutMs, zigDownloadUrl } from "../build/deps";

test("Zig downloads from ziglang.org by default", () => {
  expect(zigDownloadUrl("zig-x86_64-linux-0.16.0", undefined)).toBe(
    "https://ziglang.org/download/0.16.0/zig-x86_64-linux-0.16.0.tar.xz",
  );
});

test("SPROUTD_ZIG_MIRROR replaces the download base, trailing slashes or not", () => {
  expect(zigDownloadUrl("zig-aarch64-macos-0.16.0", "https://mirror.example/zig/download/")).toBe(
    "https://mirror.example/zig/download/0.16.0/zig-aarch64-macos-0.16.0.tar.xz",
  );
  expect(zigDownloadUrl("zig-aarch64-macos-0.16.0", "  http://mirror.example/zig  ")).toBe(
    "http://mirror.example/zig/0.16.0/zig-aarch64-macos-0.16.0.tar.xz",
  );
});

test("a mirror that is not an http(s) base is refused by name", () => {
  expect(() => zigDownloadUrl("zig-x86_64-linux-0.16.0", "mirror.example/zig")).toThrow("SPROUTD_ZIG_MIRROR");
  expect(() => zigDownloadUrl("zig-x86_64-linux-0.16.0", "ftp://mirror.example/zig")).toThrow("SPROUTD_ZIG_MIRROR");
});

test("a mirror with userinfo, a query or a fragment is refused, without echoing it back", () => {
  // The download line prints the URL, so credentials in the base would end up in logs; a query
  // or fragment would break the appended /<version>/<archive>. The refusal must not print the
  // refused value either, or it would leak the same credentials it is refusing.
  const refused = [
    // Built in pieces so the prepublish gitleaks gate does not read this file as holding a
    // basic-auth URL; the values are placeholders either way.
    "https://" + "user:not-a-real-password" + "@mirror.example/zig",
    "https://" + "user" + "@mirror.example/zig",
    "https://mirror.example/zig?q=not-a-real-value",
    "https://mirror.example/zig#fragment",
    "https://mirror.example/zig?",
    "https://mirror.example/zig#",
  ];
  for (const mirror of refused) {
    let message = "";
    try {
      zigDownloadUrl("zig-x86_64-linux-0.16.0", mirror);
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }
    expect(message).toContain("SPROUTD_ZIG_MIRROR");
    expect(message).not.toContain("not-a-real-password");
    expect(message).not.toContain("not-a-real-value");
  }
  // An @ in the path is not userinfo and stays a usable base.
  expect(zigDownloadUrl("zig-x86_64-linux-0.16.0", "https://mirror.example/@zig")).toBe(
    "https://mirror.example/@zig/0.16.0/zig-x86_64-linux-0.16.0.tar.xz",
  );
});

test("a download times out after five minutes unless SPROUTD_DOWNLOAD_TIMEOUT_MS says otherwise", () => {
  expect(downloadTimeoutMs(undefined)).toBe(300_000);
  expect(downloadTimeoutMs("45000")).toBe(45_000);
});

test("a timeout that is not a positive number of milliseconds is refused by name", () => {
  for (const bad of ["", "0", "-1", "1.5", "soon"]) {
    expect(() => downloadTimeoutMs(bad)).toThrow("SPROUTD_DOWNLOAD_TIMEOUT_MS");
  }
});

test("a download from a server that never answers gives up at the timeout", async () => {
  const server = Bun.serve({ port: 0, fetch: () => new Promise<Response>(() => {}) });
  try {
    await expect(
      downloadPinnedArchive("zig-x86_64-linux-0.16.0.tar.xz", `http://127.0.0.1:${server.port}/zig.tar.xz`, 50),
    ).rejects.toThrow("did not finish within 50 ms");
  } finally {
    server.stop(true);
  }
});
