# syntax=docker/dockerfile:1

# The official authentik LDAP outpost with two interim patches (see patches/README.md):
# a DN index in the cached searcher, and a parallel directory sync. Stage 2 compiles
# cmd/ldap from the OFFICIAL goauthentik/authentik source at the release tag we run
# (version/${AUTHENTIK_VERSION}) with the patches in patches/ applied, using the Go
# toolchain image and the build flags of upstream's lifecycle/container/ldap.Dockerfile
# at that tag. Stage 3 is the unmodified official LDAP image with only /ldap replaced and
# the bind probe added. When no patch is needed any more, delete patches/ and stage 2 and
# revert to: FROM ghcr.io/goauthentik/ldap:${AUTHENTIK_VERSION}
#
# Builds for amd64 or arm64 on any host. Stages 1 and 2 run on the build platform and
# cross-compile for the target (as upstream's ldap.Dockerfile does), so an arm64 image needs
# no emulation: `docker build --platform linux/arm64 ...` works on an x86 machine. Stage 3
# has no RUN step, so nothing executes on the target architecture.
ARG AUTHENTIK_VERSION=2026.11.0

# --- Stage 1: health-check probe ---------------------------------------------
# Binds to the outpost as the TAK service account (see bindprobe/main.go). The runtime
# image has no shell or ldap tools, so the probe is a static binary.
FROM --platform=${BUILDPLATFORM} golang:1.25-alpine AS bindprobe
ARG TARGETOS
ARG TARGETARCH
WORKDIR /src
COPY bindprobe/ ./
RUN CGO_ENABLED=0 GOOS=${TARGETOS} GOARCH=${TARGETARCH} go build -trimpath -ldflags="-s -w" -o /out/ldap-bind-probe .

# --- Stage 2: build the patched outpost binary ---------------------------------
# Toolchain image and digest match upstream lifecycle/container/ldap.Dockerfile at
# version/2026.11.0. Keep in sync when bumping AUTHENTIK_VERSION.
FROM --platform=${BUILDPLATFORM} docker.io/library/golang:1.27-trixie@sha256:f18c3d73a184fb0582828510722e723b63a93f7188d11dd223d9be6f6880e65d AS builder
ARG AUTHENTIK_VERSION
ARG TARGETOS
ARG TARGETARCH
ARG TARGETVARIANT
ARG AUTHENTIK_REPO=https://github.com/goauthentik/authentik.git
WORKDIR /go/src/goauthentik.io
# Fetch only the release tag we build against (shallow).
RUN git init -q . \
    && git fetch -q --depth 1 "${AUTHENTIK_REPO}" "refs/tags/version/${AUTHENTIK_VERSION}" \
    && git checkout -q FETCH_HEAD
# Apply the vendored patches in order. This fails the build if one no longer applies
# cleanly (for example after an AUTHENTIK_VERSION bump), which is the signal to refresh
# or drop it.
COPY patches/ /patches/
RUN for p in /patches/*.patch; do echo "applying $p"; git apply --verbose "$p" || exit 1; done
RUN --mount=type=cache,target=/go/pkg/mod \
    go mod download
# Run the tests of the packages that the patches touch; a patch that compiles but breaks them
# must not reach an image. They run natively on the build platform: GOOS and GOARCH are set
# only on the go build below, never for the whole stage.
RUN --mount=type=cache,target=/go/pkg/mod \
    --mount=type=cache,target=/root/.cache/go-build \
    go test ./internal/outpost/ak/ ./internal/outpost/ldap/...
# Same flags as upstream's ldap.Dockerfile (FIPS runtime, cgo enabled). cgo needs a C
# cross-compiler for arm64, installed only when the target is arm64 and the build host is not.
RUN --mount=type=cache,target=/go/pkg/mod \
    --mount=type=cache,target=/root/.cache/go-build \
    --mount=type=cache,id=apt-cross,sharing=locked,target=/var/cache/apt \
    --mount=type=cache,id=apt-cross-lists,sharing=locked,target=/var/lib/apt/lists \
    if [ "$TARGETARCH" = "arm64" ] && [ "$(dpkg --print-architecture)" != "arm64" ]; then \
        apt-get update && apt-get install -y --no-install-recommends gcc-aarch64-linux-gnu libc6-dev-arm64-cross \
        && export CC=aarch64-linux-gnu-gcc; \
    fi \
    && CGO_ENABLED=1 GOFIPS140=latest GOOS="${TARGETOS}" GOARCH="${TARGETARCH}" GOARM="${TARGETVARIANT#v}" \
    go build -o /go/ldap ./cmd/ldap

# --- Stage 3: official runtime image with the patched binary --------------------
FROM ghcr.io/goauthentik/ldap:${AUTHENTIK_VERSION}
LABEL org.opencontainers.image.source=https://github.com/tak-nz/auth-infra-ldap
LABEL org.opencontainers.image.description="Authentik LDAP outpost for TAK server auth via LDAP"
LABEL org.opencontainers.image.licenses=MIT
# Record which source the outpost was built from; surfaces in the outpost's version string.
ARG AUTHENTIK_VERSION
ENV GIT_BUILD_HASH=version/${AUTHENTIK_VERSION}+ldap-dn-index+parallel-sync
COPY --from=builder /go/ldap /ldap
COPY --from=bindprobe /out/ldap-bind-probe /ldap-bind-probe
