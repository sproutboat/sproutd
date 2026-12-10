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

### Changed

### Deprecated

### Removed

### Fixed

- A Durable Object woken from hibernation whose constructor awaits only promises in `blockConcurrencyWhile()` (the Alchemy Effect bridge) now starts at once. The dispatch shim ran the promise jobs of a handler that answered synchronously, such as the hibernation wake, only at the next timer or I/O, so the object's gate stayed shut until the quiet tick (about 4 s) and the broadcast it then sent reached no socket. Needs a new generation.

### Security
