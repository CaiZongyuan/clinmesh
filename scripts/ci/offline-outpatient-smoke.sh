#!/usr/bin/env bash
set -euo pipefail

if [[ -e .env || -L .env || ( -d .data && -n "$(find .data -mindepth 1 -print -quit)" ) ]]; then
  echo '裸环境冒烟要求没有 .env 且 .data 为空' >&2
  exit 1
fi

mkdir -p .data/offline-smoke
server_log=.data/offline-smoke/server.log
export NODE_ENV=development
export CLINMESH_HOST=127.0.0.1
export CLINMESH_PORT=51868
export pnpm_config_verify_deps_before_run=error

pnpm --filter @clinmesh/server guidelines:anchors --check 2>&1 | tee -a "$server_log"
pnpm --filter @clinmesh/server db:prepare >> "$server_log" 2>&1
node --import tsx apps/server/src/index.ts >> "$server_log" 2>&1 &
server_pid=$!
trap 'kill "$server_pid" 2>/dev/null || true; wait "$server_pid" 2>/dev/null || true' EXIT
if node --import tsx scripts/ci/offline-outpatient-smoke.ts "$server_pid"; then
  exit 0
else
  status=$?
  cat "$server_log" >&2
  exit "$status"
fi
