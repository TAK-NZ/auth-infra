# syntax=docker/dockerfile:1

# The official authentik LDAP outpost with two interim patches (see patches/README.md):
# a DN index in the cached searcher, and a parallel directory sync. Stage 2 compiles
# cmd/ldap from the OFFICIAL goauthentik/authentik source at the release tag we run
# (version/${AUTHENTIK_VERSION}) with the patches in patches/ applied, using the Go
# toolchain image and the build flags of upstream's lifecycle/container/ldap.Dockerfile
# at that tag. Stage 3 is the unmodified official LDAP image with only /ldap replaced and
# the bind probe added. When no patch is needed any more, delete patches/ and stage 2 and
# revert to: FROM ghcr.io/goauthentik/ldap:${AUTHENTIK_VERSION}
ARG AUTHENTIK_VERSION=2026.8.7

# --- Stage 1: health-check probe ---------------------------------------------
# Binds to the outpost as the TAK service account (see bindprobe/main.go). The runtime
# image has no shell or ldap tools, so the probe is a static binary.
FROM golang:1.25-alpine AS bindprobe
WORKDIR /src
COPY bindprobe/ ./
RUN CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o /out/ldap-bind-probe .

# --- Stage 2: build the patched outpost binary ---------------------------------
# Toolchain image and digest match upstream lifecycle/container/ldap.Dockerfile at
# version/2026.8.7. Keep in sync when bumping AUTHENTIK_VERSION.
FROM docker.io/library/golang:1.27-trixie@sha256:1896654cfc5c2b5ad74c07f29cb36f5d2d1cbed42e3054070fbfe444e521e83c AS builder
ARG AUTHENTIK_VERSION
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
# must not reach an image.
RUN --mount=type=cache,target=/go/pkg/mod \
    --mount=type=cache,target=/root/.cache/go-build \
    go test ./internal/outpost/ak/ ./internal/outpost/ldap/...
# Same flags as upstream's ldap.Dockerfile (FIPS runtime, cgo enabled).
RUN --mount=type=cache,target=/go/pkg/mod \
    --mount=type=cache,target=/root/.cache/go-build \
    CGO_ENABLED=1 GOFIPS140=latest \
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
