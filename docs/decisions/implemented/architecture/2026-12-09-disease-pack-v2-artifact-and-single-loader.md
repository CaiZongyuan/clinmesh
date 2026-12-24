# Agent Note: 专病包制品格式 v2、安全归档读取与单一加载器

Status: implemented

## Problem

v1 专病包采用平铺目录并把整包 `fingerprint` 写回 `manifest.json`，无法统一目录与单文件 `tar.gz` 分发或承载 Ed25519 签名与声明算子；`hospital-catalog`、`pharmacy` 与 `cds` 存在第二套独立加载器及进程级冻结缓存，多版本切换或禁用 `clinical-evidence` 时易状态漂移；字符串级正则代码扫描既会在合法医学文案中误杀，也无法替代严格 schema 与安全边界；生产构建未随 `apps/server/dist/` 交付内置官方包；触发器缺少显式锚点（`anchors`）与标准化算子契约。本决策延续[专病包纯数据格式、三层叠覆与受控运行时](2026-11-24-disease-pack-format-and-runtime.md)，落定 v2 制品格式、纯内存安全读取、单一加载器与平台算子契约。

## Decision

1. **统一专病包制品格式 v2**：目录与 `tar.gz` 归档使用一致布局，顶层仅允许 `manifest.json`、`checksums.json` 与可选 `signature.json`，业务数据收归 `data/*.json`，可选预编译单文件算子置于 `operators/*.js`。`manifest.json` 固定 `formatVersion: 2`，携带 `publisher`、`signingKeyId`（内置官方包为 `null`）、`platformVersionRange`、`terminologyDependencies`、`referenceDataDependencies` 与 `operators`；整包内容标识为 `contentHash = sha256(canonicalJson({ manifest, files }))`，签名载体为 `{ manifest, files: [{ path, sha256 }] }`。
2. **纯内存安全归档读取与边界门禁**：`apps/server/src/modules/clinical-evidence/infra/disease-pack-artifact-reader.ts` 以纯内存读取 `tar.gz` 与目录，拒绝符号链接、硬链接、设备/FIFO、绝对路径、路径穿越、未列于 `checksums.json` 的散落文件、重复路径、`operators/` 之外脚本、未声明算子、包内医院叠覆文件及单文件 4 MiB / 解压总量 32 MiB / 512 文件数 / 16 MiB 压缩包超限（返回 `422 PACK_ARCHIVE_REJECTED`）；文件 SHA-256 不一致返回 `422 PACK_SIGNATURE_INVALID`。服务端加载器永不 `import` 或执行包内脚本，由 `scripts/verify/verify-package-boundaries.ts` 守卫。
3. **单一加载器与按内容寻址缓存**：移除 `hospital-catalog/infra/disease-pack-asset-loader.ts`，所有消费方（`pharmacy`、`cds`、目录接口与临床事实总账）统一经端口读取 `clinical-evidence` 的 `DiseasePackRegistry`，缓存以 `(packId, version, contentHash)` 为键；禁用 `clinical-evidence` 时 `pharmacy` 仅返回医院基线组套。
4. **严格 `.strict()` 校验、显式触发锚点与平台算子契约**：移除 `packages/core/src/disease-pack.ts` 中的字符串正则代码扫描，为 `data/*.json` 强制 `.strict()` 校验并要求每条触发规则具备显式或确定性提取的 `anchors`；在 `packages/contracts/src/disease-pack-operators.ts` 定义 `ScorableFact`、`PlatformOperatorInput`、`PlatformOperatorResult`、`PlatformOperator` 与 `id@version` 不可变锁协议。
5. **官方包随生产构建交付**：内置官方专病包（`trustLevel: 'builtin'`，仓内零私钥）随 `apps/server/vite.config.ts` 输出至 `apps/server/dist/disease-packs/`，并由 `scripts/verify/verify-production-artifacts.ts` 验收脱离源码树加载能力。

## Alternatives considered

- **保留 v1 平铺目录与 `manifest.fingerprint` 自引用字段，仅在外部包装 `tar.gz`**：无法统一目录与归档的 `contentHash` 计算，也难以按文件声明与签名覆盖 `operators/*.js`，因此放弃。
- **调用系统 `tar` 解压到临时目录后再校验**：引入路径穿越、符号链接落地、解压炸弹与跨平台差异风险；纯内存 USTAR/PAX 解析加 `gunzipSync` 上限可确保失败时零落盘。
- **保留 `pharmacy` 与 `cds` 直接读盘兜底**：会在禁用 `clinical-evidence` 或多版本切换时绕过单一真相源导致状态分裂，因此改为端口注入并取消读盘兜底。

## Consequences

- `pharmacy`、`cds`、目录接口与 `clinical-evidence` 读取同一 `(packId, version, contentHash)` 快照；后续声明新节与只读端口见[专病包声明新节与跨模块只读声明端口](2026-12-09-disease-pack-declarations-and-read-port.md)，算子执行见[专病包算子沙箱与宿主运行时](2026-12-09-disease-pack-operator-sandbox-and-host-runtime.md)，安装持久化见[不可变版本与文件发布](2026-12-11-disease-pack-install-and-immutable-versions.md)。
- 若新增数据段文件名，须同步更新 `DISEASE_PACK_DATA_SECTION_FILENAMES` 与对应 `.strict()` schema；`diseasePackSummarySchema` 为兼容前端仍回填 `fingerprint = contentHash`。
