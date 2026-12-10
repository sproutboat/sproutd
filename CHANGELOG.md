# Changelog

Changes to sproutd are recorded here. Versions are dates in `YYYY.MM.DD` form, one per release; only the newest release is supported (see [SECURITY.md](SECURITY.md)).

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

- `sproutd serve --verbose` (or `SPROUTD_VERBOSE=1`) prints what a start used to print without being asked: the kit's compile notes, the notes about each app, the state directory, the admin API socket, the isolation report and the open provider's notice, and a line before each compile and for an app that is up to date.

### Changed

- `sproutd serve` prints little, as workerd does. By default it prints one line for each app it compiled (`sproutd: compiled chat in 11 s`), `sproutd: serving N app(s) on http://127.0.0.1:8787`, and one line for each app and its hostnames, then what the apps print and any error. Errors and refusals are printed as before. The serving line no longer carries the isolation report; `sproutd isolation` and `--verbose` give it. Needs a new generation. `sproutd serve --help` says that `sproutd serve` compiles a project whose source changed.

### Deprecated

### Removed

### Fixed

- A Durable Object woken from hibernation whose constructor awaits only promises in `blockConcurrencyWhile()` (the Alchemy Effect bridge) now starts at once. The dispatch shim ran the promise jobs of a handler that answered synchronously, such as the hibernation wake, only at the next timer or I/O, so the object's gate stayed shut until the quiet tick (about 4 s) and the broadcast it then sent reached no socket. Needs a new generation.

### Security
