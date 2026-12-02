#!/usr/bin/env bash
# Resolve the CPU architecture for an environment from cdk.json and print it as
# key=value lines (suitable for appending to $GITHUB_OUTPUT).
#
# Usage: scripts/github/resolve-arch.sh <dev-test|prod>
#
# ecs.cpuArchitecture defaults to ARM64 when unset, the same default as
# lib/utils/cpu-architecture.ts. Keep the two in step.
#
# Output:
#   arch=ARM64|X86_64
#   platform=linux/arm64|linux/amd64   docker build --platform value
#   suffix=-arm64|(empty)              appended to the pre-built image tags
set -euo pipefail

ENV_TYPE="${1:?usage: resolve-arch.sh <dev-test|prod>}"
CDK_JSON="$(dirname "$0")/../../cdk.json"

ARCH="$(jq -r --arg env "$ENV_TYPE" '.context[$env].ecs.cpuArchitecture // "ARM64"' "$CDK_JSON")"

case "$ARCH" in
  ARM64)  PLATFORM="linux/arm64"; SUFFIX="-arm64" ;;
  X86_64) PLATFORM="linux/amd64"; SUFFIX="" ;;
  *) echo "Invalid ecs.cpuArchitecture for $ENV_TYPE: $ARCH (use ARM64 or X86_64)" >&2; exit 1 ;;
esac

echo "arch=$ARCH"
echo "platform=$PLATFORM"
echo "suffix=$SUFFIX"
