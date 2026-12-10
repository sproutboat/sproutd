# Releasing sproutd

`sproutd` ships as a dated version, like workerd: the version is the date,
`YYYY.MM.DD` (for example `2026.12.15`). There is no semver. A release is a
GitHub release with one asset per platform (today, Linux x86-64 only).

## Tag scheme

- A release tag is `vYYYY.MM.DD`, for example `v2026.12.15`.
- The release is named `sproutd YYYY.MM.DD` and the tarball
  `sproutd-YYYY.MM.DD-linux-x64.tar.gz`.
- The version is the UTC date the release ships. The first release of a day is the plain date (`v2026.12.10`); a later release on the same day adds `.1`, `.2` and so on (`v2026.12.10.1`). `sort -V` orders them: 2026.12.10 < 2026.12.10.1 < 2026.12.11.
- Tags are immutable: once a release is published it is never edited or replaced.
  A change is a new date, so a new tag.

## How a release is made

Pushing a tag that matches `vYYYY.MM.DD` runs `.github/workflows/release.yml`,
which does this automatically:

1. Builds the open-mode `sproutd` binary for Linux x86-64 on a GitHub-hosted
   runner (`ubuntu-latest`), from the pinned toolchain (the same build `ci.yml`
   runs, verified against `inputs/expected.json`).
2. Runs the `sproutd serve` smoke (`test/sproutd-serve-smoke.ts`): it serves a
   `wrangler.jsonc` app and curls it.
3. Packs `sproutd` and its runtime (`module-a.so`, `module-b.so`,
   `libsprout-native.so`), and the front command `bin/sproutd`
   (`scripts/sproutd`), into one tarball and writes its SHA-256.
4. Packs the compile kit (`sproutd-kit-VERSION.tar.gz`, docs/kit.md) and checks it.
5. Writes `sproutd-VERSION-checksums.json`: the SHA-256 and size of both tarballs,
   which `scripts/install.sh` checks each download against.
6. Publishes the GitHub release with the two tarballs, their `.sha256` files and
   the checksums file as its assets.
7. Records a SLSA provenance attestation over the tarballs
   (`actions/attest-build-provenance`) in a job of its own. On a private
   repository this job skips the attestation; re-run the job once the repository
   is public.

The workflow is triggered only by a pushed tag and never by `pull_request`, so a
fork's code cannot run it. It uses the automatic `GITHUB_TOKEN` and one
repository secret, `KIT_PRIVATE_NAMES`. That secret is a list of names and holds no
credential (see "Cutting a release").

## Production generations

The generation a Sproutboat Cloud host runs is not released from this repository: the Cloud's own build produces it, with `SPROUTD_PROVIDER=hardened`.
Releases from this repository are open mode only. What this repository guarantees to that build:

- `SPROUTD_PROVIDER=hardened` fails the build when the hardened provider (outside this repository) is absent, and does not build the open provider in its place, and pins the
  host to the `generation` digests in `inputs/expected.json`.
- The provider is recorded in the generation's `manifest.json` and `native-host/manifest.json`. Without the variable the build follows the tree
  (hardened when the header is there, open otherwise); an open build is pinned to `native-host-open` and records `"provider":"open"`.
- `SPROUTD_REQUIRE_CLOSED=1` makes every smoke that would skip on a missing closed fixture fail instead, and makes the host build fail on a missing
  host-only proof fixture, so a build that lost a closed file cannot pass.

## Cutting a release

The compile-kit check in `release.yml` reads a list of names that must not appear in a kit from the Actions **secret** `KIT_PRIVATE_NAMES`
(a regular expression), and fails when it is not set. Set it once per repository. It must be a secret: GitHub prints a variable's value in a step's
`env:` in the public log, and only a secret is masked. The check prints `file:line` only, never the matched text.
A fork has no such secret, so the release workflow fails there by design.

From a clean `main` that you have verified:

```sh
# 1. Pick today's date as the version.
VERSION=2026.12.15

# 2. Tag the commit you are releasing and push it. The push triggers the workflow.
git tag "v${VERSION}"
git push origin "v${VERSION}"
```

Watch the `release` run at
`https://github.com/sproutboat/sproutd/actions/workflows/release.yml`. When it
finishes, the release is at `https://github.com/sproutboat/sproutd/releases`.

Before the website or the docs point at the new version, re-test it on a fresh Linux x86-64 machine. Installing is not enough: the
re-test must compile and serve a real app and answer requests.

- Install it: `curl -fsSL https://sproutboat.com/sproutd/install.sh | SPROUTD_VERSION=${VERSION} sh`.
- Check `sproutd --version` prints `sproutd ${VERSION}`.
- Write a Worker with a KV binding (a `wrangler.jsonc` and a fetch handler that counts visits in KV), run `sproutd serve ./app`, and
  `curl` it twice: the count goes up.
- Only then move the website installer's `DEFAULT_VERSION`, `scripts/install.sh` and the docs to the new version.
- If the re-test fails, the release stays where it is (tags are immutable): mark it a pre-release, put "Do not use" and the
  reason at the top of its notes, so GitHub's latest stays on the last good release, and ship a fixed one as the next version.

## Verifying a download

```sh
curl -LO "https://github.com/sproutboat/sproutd/releases/download/v${VERSION}/sproutd-${VERSION}-linux-x64.tar.gz"
curl -LO "https://github.com/sproutboat/sproutd/releases/download/v${VERSION}/sproutd-${VERSION}-linux-x64.tar.gz.sha256"
sha256sum -c "sproutd-${VERSION}-linux-x64.tar.gz.sha256"
tar -xzf "sproutd-${VERSION}-linux-x64.tar.gz"
```

The tarball expands to a directory holding the daemon as `sproutd` (a symlink to
`native-host`, the same executable under the name that selects the `serve`
front door) plus the runtime libraries it needs (`module-a.so`, `module-b.so`,
`libsprout-native.so`), and `bin/sproutd`, the front command users run. The
daemon finds its runtime next to itself, so the directory can live anywhere.

`bin/sproutd` (`scripts/sproutd`, POSIX sh) is what the installer links to
`~/.local/bin/sproutd`. For `serve` and `build` it compiles each Wrangler
project whose source changed with the kit into
`PROJECT/.sproutboat/build/sproutd/`, keyed by a hash of the source and the kit,
then runs `../sproutd`; apps compiled already are served with no Bun. Every other
command goes to the daemon unchanged. It is written in sh, so serving prebuilt apps
needs nothing but the release.

The kit runs on Bun. The release does not ship one: `scripts/install.sh` downloads
Bun from Bun's own GitHub release (`oven-sh/bun` `bun-v1.4.5`, `bun-linux-x64.zip`),
checks it against the SHA-256 pinned in the script (`BUN_SHA256`, as Bun's
`SHASUMS256.txt` gives it) and puts it in `<version>/bun/bun`, off `PATH`;
`bin/sproutd` compiles with it. To move to another Bun, change `BUN_VERSION` and
`BUN_SHA256` together, after checking the hash against that release's
`SHASUMS256.txt`, and the `bun-version` the workflows build the kit with.
`--no-bun` installs serve-only; `--use-system-bun` compiles with the `bun` on
`PATH` (1.4.5 or later). The installer needs `curl`, `tar` and `unzip` (`unzip` unpacks
Bun's zip, so `--no-bun` does without it; busybox's `unzip` also works). With no `unzip`, it
stops before downloading anything and names the install command for the distribution
(`/etc/os-release`).

```sh
./sproutd-${VERSION}-linux-x64/bin/sproutd serve /path/to/your/app   # a project, a folder of projects, or apps compiled already
```

### Trying a release before the tag

A practice release from a private scratch repository (a throwaway tag, its own
`KIT_PRIVATE_NAMES` placeholder, the attestation step skipped on a private repo),
installed on a fresh Linux x86-64 VM with `SPROUTD_VERSION=<tag date>`,
`SPROUTD_DOWNLOAD_BASE=<a local copy of the assets>` and the test hatch
`SPROUTD_ALLOW_HTTP=1`, then: `sproutd serve ./visits` (compile, `curl` twice),
a restart (no compile), an edit (a compile), `sproutd build` and `sproutd serve`
of the output with no Bun at all, a deliberate compile error, `--use-system-bun`
with an old Bun refused, and a tampered Bun zip (`SPROUTD_BUN_DOWNLOAD_BASE`)
refused with nothing installed.
Delete the tag, the release, the branch and the secret afterwards.

The tarball is also attested: the build records SLSA provenance with
`actions/attest-build-provenance`, and `gh attestation verify` checks a
download against it:

```sh
gh attestation verify "sproutd-${VERSION}-linux-x64.tar.gz" --repo sproutboat/sproutd
```

## What a release contains

- The release is the **open-mode** binary: `sproutd serve` runs the open sandbox
  provider (rlimits only; no per-app uids, cgroups, Landlock or seccomp). The
  hardened multi-tenant provider ships separately and is not part of the release.
- The daemon never compiles: `bin/sproutd` runs the compile kit, a separate
  tarball of the same release, before it starts the daemon.
