# sproutd with its compiler: the daemon, the compile kit and the Bun it runs on, on Debian slim. It compiles a Wrangler project
# the way the installer's sproutd does (`sproutd serve ./app`, `sproutd build ./app --out DIR`) and serves it.
#
#   docker/build.sh full DIST VERSION x64|arm64        (builds this file; DIST holds the release's tarballs)
#
# Layout, as the installer's: /opt/sproutd/{daemon,kit,bun}, with the front command at /usr/local/bin/sproutd.
# /apps (apps to serve), /data (state) and /cache (Zig, the kit's cache and the compiled builds) are volumes. Zig is not in the image: the
# first compile downloads it (about 55 MB) into /cache, as the installer's sproutd downloads it into ~/.cache/sproutd; /cache keeps it.
# Runs as uid 65532.

ARG DEBIAN=debian:bookworm-slim@sha256:e67eeead736ff7bbe258ef088bff683635c561b1fcfefad0806c1df4ab49ce0e

# What goes into /opt/sproutd, assembled on the build machine's own architecture (tar, curl and unzip are the only programs run).
FROM --platform=$BUILDPLATFORM ${DEBIAN} AS prep
ARG SPROUTD_TARBALL
ARG SPROUTD_KIT_TARBALL
# The Bun the kit compiles with: the same version and SHA-256 as scripts/install.sh (docker/build.sh reads them from it).
ARG BUN_VERSION
ARG BUN_ZIP
ARG BUN_SHA256
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl unzip && rm -rf /var/lib/apt/lists/*
COPY ${SPROUTD_TARBALL} /tmp/sproutd.tar.gz
COPY ${SPROUTD_KIT_TARBALL} /tmp/sproutd-kit.tar.gz
RUN set -eu; \
    mkdir -p /out/opt/sproutd/daemon /out/opt/sproutd/kit /out/opt/sproutd/bun /out/data /out/cache /out/apps; \
    tar -xzf /tmp/sproutd.tar.gz -C /out/opt/sproutd/daemon --strip-components=1; \
    tar -xzf /tmp/sproutd-kit.tar.gz -C /out/opt/sproutd/kit --strip-components=1; \
    curl -fsSL -o /tmp/bun.zip "https://github.com/oven-sh/bun/releases/download/bun-v${BUN_VERSION}/${BUN_ZIP}"; \
    echo "${BUN_SHA256}  /tmp/bun.zip" | sha256sum -c -; \
    unzip -q /tmp/bun.zip -d /tmp/bunzip; \
    install -m 0755 "/tmp/bunzip/${BUN_ZIP%.zip}/bun" /out/opt/sproutd/bun/bun; \
    test -x /out/opt/sproutd/daemon/sproutd; test -f /out/opt/sproutd/kit/compile

FROM ${DEBIAN}
# xz-utils unpacks the Zig archive, ca-certificates lets the first compile fetch it. The front command and the kit's driver need
# only what Debian slim has (sh, tar, sed, find, sha256sum, mktemp).
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates xz-utils \
 && rm -rf /var/lib/apt/lists/* \
 && groupadd --system --gid 65532 nonroot \
 && useradd --system --uid 65532 --gid 65532 --no-create-home --home-dir /nonexistent --shell /usr/sbin/nologin nonroot \
 && ln -s /opt/sproutd/daemon/bin/sproutd /usr/local/bin/sproutd
# One layer each for Bun, the kit and the daemon, so an upgrade that keeps the Bun pin does not pull Bun again. Each is a --link
# copy (its digest depends on its files and not on the layers below it), and none has --chmod (that would defeat --link): the modes come from prep.
# docker/build.sh clamps file times (SOURCE_DATE_EPOCH), so the same files give the same layer in every build.
COPY --link --from=prep /out/opt/sproutd/bun/ /opt/sproutd/bun/
COPY --link --from=prep /out/opt/sproutd/kit/ /opt/sproutd/kit/
COPY --link --from=prep /out/opt/sproutd/daemon/ /opt/sproutd/daemon/
COPY --link --from=prep --chown=65532:65532 /out/apps/ /apps/
COPY --link --from=prep --chown=65532:65532 /out/data/ /data/
COPY --link --from=prep --chown=65532:65532 /out/cache/ /cache/
# The release's version and commit come after every layer-making step above: a build argument is part of the cache key of every RUN that follows
# it, so placed before the apt-get step it would make a new apt layer in every release.
ARG VERSION=unknown
ARG REVISION=unknown
LABEL org.opencontainers.image.title="sproutd" \
      org.opencontainers.image.description="sproutd, the Workers-compatible runtime, with the compiler it needs to build a project" \
      org.opencontainers.image.url="https://github.com/sproutboat/sproutd" \
      org.opencontainers.image.source="https://github.com/sproutboat/sproutd" \
      org.opencontainers.image.documentation="https://github.com/sproutboat/sproutd/blob/main/docs/container.md" \
      org.opencontainers.image.licenses="Apache-2.0" \
      org.opencontainers.image.version="${VERSION}" \
      org.opencontainers.image.revision="${REVISION}"
# XDG_CACHE_HOME is where the front command keeps the compiled builds and the kit's cache (Zig); SPROUTD_STATE is where the client
# commands (sproutd list, status, health) look for the daemon's state.
ENV XDG_CACHE_HOME=/cache \
    HOME=/cache \
    SPROUTD_STATE=/data
USER 65532:65532
WORKDIR /data
VOLUME ["/data", "/cache"]
EXPOSE 8787
# The daemon is PID 1 (the front command execs it) and drains on SIGTERM: it serves for --shutdown-delay-ms (5 s), then finishes the
# requests in flight and exits. `docker stop` waits 10 s by default; --stop-timeout raises that.
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 CMD ["/opt/sproutd/daemon/sproutd", "health"]
ENTRYPOINT ["/opt/sproutd/daemon/bin/sproutd"]
CMD ["serve", "--listen", "0.0.0.0:8787", "--data-dir", "/data", "/apps"]
