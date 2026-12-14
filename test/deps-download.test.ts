// The pinned-input downloads (build/deps.ts): where Zig comes from, and how long a download may
// take before it gives up with a message. Cheap: no network, the helpers only build strings.
import { expect, test } from "bun:test";
import { downloadTimeoutMs, zigDownloadUrl } from "../build/deps";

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

test("a download times out after five minutes unless SPROUTD_DOWNLOAD_TIMEOUT_MS says otherwise", () => {
  expect(downloadTimeoutMs(undefined)).toBe(300_000);
  expect(downloadTimeoutMs("45000")).toBe(45_000);
});

test("a timeout that is not a positive number of milliseconds is refused by name", () => {
  for (const bad of ["", "0", "-1", "1.5", "soon"]) {
    expect(() => downloadTimeoutMs(bad)).toThrow("SPROUTD_DOWNLOAD_TIMEOUT_MS");
  }
});
