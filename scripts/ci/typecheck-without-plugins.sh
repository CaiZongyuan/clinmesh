#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../.."
root=$PWD
copy=$(mktemp -d)
trap 'rm -rf -- "$copy"' EXIT

# 只复制编译输入，复用已安装的依赖。声明与增量缓存均写入副本。
cp tsconfig.base.json "$copy/"
mkdir "$copy/data"
mkdir -p "$copy/scripts/verify"
cp scripts/verify/browser-contract.ts "$copy/scripts/verify/"
cp -R data/manifests "$copy/data/"
ln -s "$root/node_modules" "$copy/node_modules"
for app in apps/server apps/web; do
  mkdir -p "$copy/$app"
  cp -R "$app/src" "$app"/tsconfig*.json "$app/package.json" "$copy/$app/"
  ln -s "$root/$app/node_modules" "$copy/$app/node_modules"
done
cp apps/server/performance-baselines.json "$copy/apps/server/"
cp -R apps/web/{widget-runtime,vite.config.ts,vitest.config.ts} "$copy/apps/web/"
for plugin in drg-cn remote-distribution voice fhir-interop collaboration-canvas imaging-viewer lakehouse agent-mirage medical-spatial; do
  rm -rf -- "$copy/apps/server/src/modules/$plugin"
done
rm -rf -- "$copy/apps/web/src/plugins"

# 服务端插件集成测试依赖完整装配，此处检查宿主源码。Web tsconfig 同时覆盖宿主测试。
node apps/server/node_modules/typescript/bin/tsc -p "$copy/apps/server/tsconfig.src.json" \
  --outDir "$copy/declarations" --tsBuildInfoFile "$copy/server.tsbuildinfo"
node apps/web/node_modules/typescript/bin/tsc -p "$copy/apps/web/tsconfig.json" --noEmit
