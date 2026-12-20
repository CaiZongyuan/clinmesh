# Agent Note: 专病包制品格式 v2、安全归档读取与单一加载器

Status: proposed

## Problem

在 Preview W5 专病包插件化落地前，现有 v1 专病包格式与加载路径存在五类结构性阻碍：第一，目录结构采用平铺 JSON 且把整包 `fingerprint` 写回 `manifest.json`，既不支持统一的单文件 `tar.gz` 分发与按文件校验，也无法承载后续第三方 Ed25519 签名、版本依赖声明与预编译纯算子；第二，`hospital-catalog`、`pharmacy` 与 `cds` 存在第二套独立加载器（`disease-pack-asset-loader.ts`）以及进程级冻结缓存（`orderSetTemplates` 顶层快照与 `cachedLegacyPciStentFingerprint` 永久缓存），在多版本切换或禁用 `clinical-evidence` 模块时会产生状态漂移与越界读盘；第三，原有字符串级代码扫描（匹配 `=>`、`function(` 等子串）既会在合法医学描述中误杀，也无法替代严格数据 schema 与加载器安全边界；第四，生产构建未将官方专病包随 `apps/server/dist/` 一同交付，脱离源码树运行时无法加载内置官方包；第五，触发器缺少显式锚点（`anchors`）与标准化算子契约，导致下游 W5-2a 沙箱算子与 W5-3 签名安装流水线缺乏稳定接口。本提案延续[专病包格式与运行时](../../implemented/architecture/2026-11-24-disease-pack-format-and-runtime.md)、[专病智能体平台](2026-11-24-disease-specific-agent-platform.md)及[混合验证专病包与蒸馏管线](2026-12-06-hybrid-verified-disease-pack-and-distillation-pipeline.md)，先在 W5-1a 冻结 v2 制品格式、安全归档解析、单一加载器与算子契约，待 W5 整条插件线闭环后于 W5-15 统一归档为 `implemented`。

## Proposal

1. 统一专病包制品格式 v2：目录与 `tar.gz` 归档使用完全一致的布局，顶层为 `manifest.json`、`checksums.json`、可选 `signature.json`，业务数据段收归 `data/*.json`，可选预编译单文件算子置于 `operators/*.js`。`manifest.json` 固定 `formatVersion: 2`，携带 `publisher`、`signingKeyId`（内置官方包为 `null`）、`platformVersionRange`、`terminologyDependencies`、`referenceDataDependencies`、`operators`（含 `safety-threshold` 的 `tightenDirection` 或 `localization` 参数声明）等字段；整包内容标识改为 `contentHash = sha256(canonicalJson({ manifest, files }))`，签名载体结构定型为 `{ manifest, files: [{ path, sha256 }] }`。
2. 纯内存安全归档读取与边界门禁：在 `apps/server/src/modules/clinical-evidence/infra/disease-pack-artifact-reader.ts` 中提供纯内存 `tar.gz` 与目录读取器，拒绝符号链接、硬链接、设备/FIFO 文件、绝对路径、路径穿越、未列于 `checksums.json` 的散落文件、重复路径、`operators/` 之外的脚本、未声明算子、包内夹带的医院叠覆文件，以及超过 4 MiB 单文件 / 32 MiB 解压总量 / 512 文件数 / 16 MiB 压缩包的归档（返回 `PACK_ARCHIVE_REJECTED`，HTTP 422）；文件 SHA-256 不一致返回 `PACK_SIGNATURE_INVALID`（HTTP 422）。服务端加载器永不 `import` 或执行包内脚本，并由 `scripts/verify/verify-package-boundaries.ts` 持续守卫。
3. 收敛至单一加载器并消除进程级冻结缓存：删除 `hospital-catalog/infra/disease-pack-asset-loader.ts`，所有消费方（`pharmacy` 医嘱组套、`cds` 指南专题、目录接口与临床事实总账）统一通过端口读取 `clinical-evidence` 的 `DiseasePackRegistry`，缓存严格以 `(packId, version, contentHash)` 为键；当 `clinical-evidence` 模块未启用时，`pharmacy` 仅返回医院基线组套且绝不读取专病包目录。
4. 以严格 schema 校验替代字符串级代码扫描，并落定触发锚点与平台算子契约：移除 `packages/core/src/disease-pack.ts` 中的字符串正则代码扫描，为所有 `data/*.json` 数据段强制 `.strict()` 校验；为每条触发规则要求显式或确定性提取的 `anchors`，无法提取的通配触发直接报错；在 `packages/contracts/src/disease-pack-operators.ts` 中定型 `ScorableFact`、`PlatformOperatorInput`、`PlatformOperatorResult`（含 `score`、`quantity`、`classification`、`trend`、`lesion-correspondence`、`unavailable`）、`PlatformOperator` 及 `id@version` 不可变锁协议。
5. 转换官方包并纳入生产构建与产物门禁：将三个官方专病包（`coronary-cad`、`t2dm-renal-care`、`familial-hypercholesterolemia`）及测试夹具迁移至 v2 目录布局（`trustLevel: 'builtin'`，仓内零私钥），在 `apps/server/vite.config.ts` 中随 `dist/disease-packs/` 打包交付，并由 `scripts/verify/verify-production-artifacts.ts` 校验完整性与脱离源码树可加载性。

## Alternatives considered

- **保留 v1 平铺目录与 `manifest.fingerprint` 自引用字段，仅在外部包装 tar.gz**：需要单独维护归档校验逻辑，无法统一目录与归档的 `contentHash` 计算，也难以对 `operators/*.js` 实施按文件声明与签名覆盖，因此放弃。
- **通过系统 `tar` 命令解压到临时目录后再校验**：容易引入目录遍历、符号链接落地与解压炸弹风险，且跨平台行为不一致；改用纯内存 USTAR/PAX 解析与 `gunzipSync` 上限控制可确保失败时不向磁盘落盘任何字节。
- **保留 `pharmacy` 与 `cds` 的直接读盘兜底**：会在禁用 `clinical-evidence` 或多版本切换时绕过单一真相源，导致同一请求内不同模块看到不同专病包版本；改为端口注入并取消读盘兜底后边界更清晰。

## Acceptance criteria

1. 三个官方专病包以 v2 格式加载成功，目录与 `tar.gz` 归档计算的 `contentHash` 完全一致，全部触发器具备显式 `anchors`，且 `pnpm disease-pack:check` 通过全部考卷、7 类公共陷阱与 10 例冻结基线。
2. 针对恶意归档（符号链接、硬链接、设备/FIFO、绝对路径、路径穿越、未列文件、重复路径、越界脚本、包内叠覆文件、超限单文件/解压总量/文件数/压缩体积）的自动化测试均返回 `PACK_ARCHIVE_REJECTED`（422），篡改校验和返回 `PACK_SIGNATURE_INVALID`（422），含合法 `=>` / `function(` 文本的数据包正常通过，含额外未声明字段的数据段以 `PACK_SCHEMA_INVALID` 拒绝。
3. 同一运行时内 `pharmacy`、`cds`、目录接口与 `clinical-evidence` 读取相同版本与 `contentHash`，切换包版本后缓存立即更新；禁用 `clinical-evidence` 时仅保留医院基线组套。
4. 生产构建输出 `apps/server/dist/disease-packs/` 并通过 `pnpm verify:prod-artifacts`，脱离源码树环境可直接加载全部官方包。
5. `packages/contracts/src/disease-pack-operators.ts` 通过契约单元测试，`pnpm verify:boundaries`、`pnpm typecheck`、`pnpm lint`、`pnpm doc-sync` 全部通过。

## Risks

- 下游 W5-1b（清单适用条件/包关系/槽位声明、四类声明新节与跨模块只读端口 `DISEASE_PACK_DECLARATION_READ_PORT`，已落盘并记录于[专病包声明新节与跨模块只读声明端口](../../implemented/architecture/2026-12-09-disease-pack-declarations-and-read-port.md)）、W5-2a（QuickJS 算子沙箱）与 W5-3（Ed25519 公钥签名验签与安装持久化）直接依赖本票定型的 v2 布局、签名载体格式与算子结果联合类型；若后续扩展新增数据段文件名，需同步更新 `DISEASE_PACK_DATA_SECTION_FILENAMES` 与对应严格 schema。
- 现有接口 `diseasePackSummarySchema` 为兼容前端现有字段仍同步回填 `fingerprint = contentHash`，需在后续前端迁移完成后评估是否移除冗余字段。
- `apps/server/tests/` 中测试直接调用 `listGuidelineTopicDefinitions` 时现在需显式传入 `DiseasePackRegistry` 实例，后续新增测试需遵循该端口契约。
