# Changelog

Changes to sproutd are recorded here. Versions are dates in `YYYY.MM.DD` form (`YYYY.MM.DD.N` for a later release the same day), one per release; a release candidate adds `-rc.K` and is not a release; only the newest release is supported (see [SECURITY.md](SECURITY.md)).

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/). Entries are grouped under `Added`, `Changed`, `Deprecated`, `Removed`, `Fixed` and `Security`, and the newest release comes first.

```markdown
## [2026.12.15]

### Added

### Changed

### Removed

### Fixed

### Security
```

## [Unreleased]

### Added

- Release candidates. A tag `vYYYY.MM.DD[.N]-rc.K` (for example `v2026.12.10.3-rc.1`) is built and published like a release, as a GitHub pre-release that is never the latest; the final release is tagged on the same commit as its last candidate. `scripts/install.sh` (`SPROUTD_VERSION`), `sproutd --version`, the compile kit and the release workflow accept the `-rc.K` suffix, and `latest` never installs a candidate. After a release is published, a new `gate` job in `release.yml` installs it from the public assets on a clean runner and compiles and serves real apps with it (`test/release-gate.sh`: a KV Worker, and the `cloudflare/templates` vite-react and durable-chat examples and the `honojs/examples` durable-objects example at pinned commits); a failure fails the run. The flow is in RELEASING.md.
- `sproutd serve --verbose` (or `SPROUTD_VERBOSE=1`) prints what a start used to print without being asked: the kit's compile notes, the notes about each app, the state directory, the admin API socket, the isolation report and the open provider's notice, and a line before each compile and for an app that is up to date.

### Changed

- `sproutd serve` prints little, as workerd does. By default it prints one line for each app it compiled (`sproutd: compiled chat in 11 s`), `sproutd: serving N app(s) on http://127.0.0.1:8787`, and one line for each app and its hostnames, then what the apps print and any error. Errors and refusals are printed as before. The serving line no longer carries the isolation report; `sproutd isolation` and `--verbose` give it. Needs a new generation. `sproutd serve --help` says that `sproutd serve` compiles a project whose source changed.

### Deprecated

### Removed

### Fixed

- A Durable Object woken from hibernation whose constructor awaits only promises in `blockConcurrencyWhile()` (the Alchemy Effect bridge) now starts at once. The dispatch shim ran the promise jobs of a handler that answered synchronously, such as the hibernation wake, only at the next timer or I/O, so the object's gate stayed shut until the quiet tick (about 4 s) and the broadcast it then sent reached no socket. Needs a new generation.

### Security
