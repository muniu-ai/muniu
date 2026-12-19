#!/usr/bin/env bash
# SPDX-License-Identifier: Apache-2.0
# For the repository's single-node Kind fixture. Keep image bytes in a bounded pipe.
set -euo pipefail
cluster="${1:-}"
if [[ "$#" -lt 2 || ! "$cluster" =~ ^muniu-[a-z0-9-]+$ ]]; then
  echo "需要专用 Kind 集群和镜像列表" >&2
  exit 2
fi
shift
target="${cluster}-control-plane"
for image in "$@"; do
  [[ -n "$image" && "$image" != -* && "$image" != *[[:space:]]* ]] || exit 2
  owner="$(docker inspect --format '{{index .Config.Labels "io.x-k8s.kind.cluster"}}' "$target")"
  if [[ "$owner" != "$cluster" ]]; then
    echo "Kind 节点归属不匹配" >&2
    exit 1
  fi
  case "$image" in
    */*) reference="$image" ;;
    *) reference="docker.io/library/$image" ;;
  esac
  docker image save "$image" | docker exec -i "$target" ctr --namespace=k8s.io images import --all-platforms --digests --snapshotter=overlayfs -
  docker exec "$target" ctr --namespace=k8s.io images list --quiet | grep -Fx -- "$reference" >/dev/null
  printf '已核对镜像 %s\n' "$reference"
done
