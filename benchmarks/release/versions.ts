// Everything the release benchmark pins. One file: the harness, the cloud-init script and the README read the same numbers,
// and `assertPins()` refuses a run whose box has a different Bun or workerd.
//
// A change here is a change to the benchmark. Bump workerd and say the date in the results; do not "just update" it between
// the two engines' runs.

export const PINS = {
  /** Bun that builds the generation, runs the harness and is the client. CI pins the same version. */
  bun: "1.4.4",
  /** SHA-256 of `bun-linux-x64.zip` from the bun-v1.4.4 GitHub release (the `SHASUMS256.txt` line). */
  bunSha256: "bf8ccbfb2b0b80159e0f9a6d15c55317add8077534dbc6130a3edb52fccb395c",
  /** npm workerd, the Linux x64 binary. Pin the date; workerd releases most weekdays. */
  workerd: "1.20261203.1",
  /** `workerd --version` prints the release date, not the npm version. */
  workerdDate: "2026-12-03",
  workerdCompatDate: "2026-11-01",
  /** SHA-256 of the `@cloudflare/workerd-linux-64` npm tarball (npm publishes the sha512, shown here as sha256). */
  workerdSha256: "eb0ac90e6bd92a98bbe451ae0b1011e7120e129901af65de208e1d69504ece69",
  /** Ubuntu 24.04's golang-go was 1.22.2, which built the load generator in the published run. Downloaded from go.dev, not apt. */
  go: "1.22.2",
  /** SHA-256 of `go1.22.2.linux-amd64.tar.gz` from go.dev/dl (the `?mode=json` entry). */
  goSha256: "5901c52b7a78002aeff14a21f93e0f064f74ce1360fce51c6ee68cd471216a17",
  /** Hetzner image name and defaults. Type and location are parameters of the stack. */
  image: "ubuntu-24.04",
  serverType: "ccx33",
  location: "fsn1",
  /** The box's CPU layout the stages assume (an 8-vCPU CCX33: 4 cores with 2 threads each). */
  serverCpus: "2",
  clientCpus: "4-7",
  /** Per-request limits for the CPU stage, raised so no workload is throttled (study 117 used the same). */
  cpuStage: { cpuMs: 30_000, memoryMb: 1_024 },
  /** Sproutd saved module copies. The default (10) is the headline; 0 is the labelled variant. */
  versionsKeep: 10,
  /**
   * Self-hosted Rivet, for the separate stack in `RIVET.md`. `rivetkit` is exactly what `@alchemy.run/rivet@2.0.0-beta.87`
   * installs on the node (`RIVETKIT_VERSION`, 3.0.0); the Hetzner pool has no option to pick another. The same numbers are
   * carried as literals by `alchemy/rivet-stack.ts` and pinned in `alchemy/package.json`.
   */
  rivet: {
    engine: "rivetdev/engine:3.0.3",
    rivetkit: "3.0.0",
    alchemy: "2.0.0-beta.87",
  },
} as const;

export const CPU_WORKLOADS = [
  "fib27",
  "json5000",
  "sieve",
  "json-parse",
  "json-stringify",
  "html",
  "string-build",
  "regex-route",
  "markdown",
  "sha256-js",
  "sha256-webcrypto",
  "mandelbrot",
  "int-loop",
  "map-set",
  "objects",
  "array-sort",
  "base64",
  "image",
] as const;

/** Approximate Hetzner list prices, EUR per hour, used for the estimate. Confirm in the console; the bill is the elapsed time. */
export const PRICE_EUR_PER_HOUR: Record<string, number> = {
  ccx13: 0.0207,
  ccx23: 0.0413,
  ccx33: 0.0826,
  ccx43: 0.1652,
  cpx31: 0.0165,
  cpx41: 0.0295,
  cpx51: 0.0605,
};
