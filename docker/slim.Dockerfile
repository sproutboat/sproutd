# sproutd, serve only: the daemon and its runtime libraries on a distroless glibc base (the nossl variant: the daemon links no libssl, its TLS is
# BearSSL, built in). No shell, no compiler, no Bun.
# It serves apps that are compiled already (`sproutd build --out DIR`, or a project built with the full image).
#
#   docker/build.sh slim DIST VERSION x64|arm64        (builds this file; DIST holds the release's tarballs)
#
# Layout: /opt/sproutd/daemon (the release tarball, without bin/), /apps (the folder of apps to serve, read-only is fine),
# /data (state: KV, D1, R2, Durable Objects, queues, logs; the only place it writes, besides /tmp). Runs as uid 65532.
# docs/container.md says how to run it.

# Both bases are pinned by the digest of their multi-arch index. Bump them together with the full image (docker/full.Dockerfile).
ARG DEBIAN=debian:bookworm-slim@sha256:e67eeead736ff7bbe258ef088bff683635c561b1fcfefad0806c1df4ab49ce0e
ARG DISTROLESS=gcr.io/distroless/base-nossl-debian12:nonroot@sha256:be40c00dfabd86576d92666e87e406714d5618342de1a0c213ad232de255172e

# The tarball is unpacked on the build machine's own architecture: only tar and mkdir run here, the files are copied across.
FROM --platform=$BUILDPLATFORM ${DEBIAN} AS prep
ARG SPROUTD_TARBALL
COPY ${SPROUTD_TARBALL} /tmp/sproutd.tar.gz
RUN set -eu; \
    mkdir -p /out/opt/sproutd/daemon /out/data /out/apps; \
    tar -xzf /tmp/sproutd.tar.gz -C /out/opt/sproutd/daemon --strip-components=1; \
    rm -rf /out/opt/sproutd/daemon/bin; \
    test -x /out/opt/sproutd/daemon/sproutd

FROM ${DISTROLESS}
ARG VERSION=unknown
ARG REVISION=unknown
LABEL org.opencontainers.image.title="sproutd (serve only)" \
      org.opencontainers.image.description="sproutd, the Workers-compatible runtime that serves compiled apps, without the compiler" \
      org.opencontainers.image.url="https://github.com/sproutboat/sproutd" \
      org.opencontainers.image.source="https://github.com/sproutboat/sproutd" \
      org.opencontainers.image.documentation="https://github.com/sproutboat/sproutd/blob/main/docs/container.md" \
      org.opencontainers.image.licenses="Apache-2.0" \
      org.opencontainers.image.version="${VERSION}" \
      org.opencontainers.image.revision="${REVISION}"
COPY --from=prep /out/opt/ /opt/
COPY --from=prep --chown=65532:65532 /out/apps/ /apps/
COPY --from=prep --chown=65532:65532 /out/data/ /data/
# SPROUTD_STATE is where the client commands (sproutd list, status, health) look for the daemon's state.
ENV PATH=/opt/sproutd/daemon:/usr/local/bin:/usr/bin:/bin \
    SPROUTD_STATE=/data
USER 65532:65532
WORKDIR /data
VOLUME ["/data"]
EXPOSE 8787
# The daemon is PID 1 (the pid-1 smoke in CI covers it) and drains on SIGTERM: it serves for --shutdown-delay-ms (5 s), then finishes
# the requests in flight and exits. `docker stop` waits 10 s by default; --stop-timeout raises that.
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 CMD ["/opt/sproutd/daemon/sproutd", "health"]
ENTRYPOINT ["/opt/sproutd/daemon/sproutd"]
CMD ["serve", "--listen", "0.0.0.0:8787", "--data-dir", "/data", "/apps"]
