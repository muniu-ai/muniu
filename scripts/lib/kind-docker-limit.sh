#!/usr/bin/env bash
# SPDX-License-Identifier: Apache-2.0
# Installed as "docker" only in the temporary PATH of verify-kind-isolated.py.
set -euo pipefail
engine="${MN_KIND_ENGINE:?}"
cluster="${MN_KIND_CLUSTER_NAME:?}"
builder="${MN_KIND_BUILDER:?}"
[[ "$cluster" =~ ^muniu-e63-[a-z0-9]+$ && "$engine" == /* ]] || exit 2
case "${1:-}" in
  build)
    shift
    exec "$engine" buildx build --builder "$builder" --load "$@"
    ;;
  run)
    shift
    memory=""
    for arg in "$@"; do
      case "$arg" in
        "${cluster}-control-plane"|"--name=${cluster}-control-plane") memory=2880m ;;
        scripts/kind-authoritative-gate.mjs) memory=192m ;;
        --memory|--memory=*|--memory-swap|--memory-swap=*) exit 2 ;;
      esac
    done
    if [[ -z "$memory" ]]; then
      echo "拒绝启动与本次 Kind 验收无关的容器" >&2
      exit 2
    fi
    exec "$engine" run --memory="$memory" --memory-swap="$memory" "$@"
    ;;
  *) exec "$engine" "$@" ;;
esac
