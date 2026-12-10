// A smoke that needs a file that is not in this repository (the hardened provider, the host-only proof fixtures) skips, with a
// SKIP line, when the file is not in this tree: that is right for this repository's CI. With SPROUTD_REQUIRE_CLOSED=1 (a build that adds
// those files) a missing file is a failure instead, so a copy step that leaves one out cannot pass as a green run.
export const requireClosed = process.env.SPROUTD_REQUIRE_CLOSED === "1";

/** Skip, or fail under SPROUTD_REQUIRE_CLOSED=1, when `file` is not in this tree. Fails immediately: a missed copy stops the run. */
export function missingClosed(file: string, what: string): void {
  if (requireClosed) {
    console.error(`FAIL: ${file} is not in this tree and SPROUTD_REQUIRE_CLOSED=1 (${what} cannot run)`);
    process.exit(1);
  }
  console.log(`SKIP ${what}: ${file} is not in this tree`);
}
