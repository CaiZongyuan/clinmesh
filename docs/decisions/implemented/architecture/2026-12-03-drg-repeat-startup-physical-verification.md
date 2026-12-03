# Agent Note: DRG 离线资料重复启动采用物理全校验快路径

Status: implemented

## Problem

`clinmesh.drg-compact.v1` 离线参考快照被锁文件冻结并作为离线核对资料登记在参考库中（`runtimeEnabled=false`）。此前的准备入口在每次重复启动（`pnpm dev:server`、`pnpm dev:lan`、`pnpm start`）都会先执行 `inspectOfflineInventory`，将精简存储里的 2,335 个逻辑文件全部无损解码回原始文本并对几十万行 JSONL 逐行 `JSON.parse` 与递归 Zod 校验（开发机实测约 45 秒），最后查库发现同一快照早已不可变登记便跳过写入，导致日常后端重启绝大部分时间耗在重复的逻辑表重算上。

## Decision

在保留物理完整性、旧格式拒绝与不可变锁绑定边界的前提下，将重复准备与全量逻辑核验分层（部分演进[DRG 只维护当前精简格式](../simplification/2026-10-25-drg-current-format-only.md)与[DRG 离线资料分发、无损精简物理储存与完整有序条件分组程序](2026-10-25-drg-condition-program.md)的重复准备核验细则，现行合同归[DRG 离线资料储存合同](../../../architecture/drg-reference-storage.md)与[部署指南](../../../guides/deployment.md)）：

1. **物理全校验快路径**：非 `--check`、非 `--full-verify` 的重复准备先跨分页校验参考库中全部已有登记的精简格式与 `contentHash`（任意旧格式或篡改记录仍立即失败关闭、不修改数据库）。确认已存在与当前离线锁全部权威字段（`schemaVersion`、`inventoryId`、`createdAt`、`scheme`、`storage.manifest.path/sha256` 及每个 package 的清单/校验和哈希与隔离原因）完全匹配的不可变登记后，对本地或已安装目录执行 `verifyCompactPhysicalInventory`：核验 `index.json` SHA-256、锁定来源清单的完整逻辑文件覆盖，以及全部物理对象的流式字节数、SHA-256 与无链接防穿越；全部通过即离线复用返回，不再重复解码派生逻辑表或逐行跑 Zod。
2. **全量逻辑核验保留入口**：首次安装登记、锁文件任意字段变更、物理校验失败触发下载与原子修复，以及维护者显式调用 `drg:prepare --check`、`drg:prepare --full-verify` 或 `reference:sync -- --check`，一律强制执行完整 `inspectOfflineInventory` 逻辑重建与逐行语义核验。

## Alternatives considered

- **继续在每次 `pnpm dev:server` 全量解码并逐行 Zod 校验几十万行冻结数据**：每次重复启动固定增加约 45 秒 CPU 消耗，而物理对象与锁定索引不变时不会产生新的数据事实。
- **在磁盘写入跨运行信任标记文件或仅检查文件存在／mtime**：弱化物理防篡改边界，无法在单字节损坏或符号链接替换时立即触发自动下载修复。
- **在 `pnpm dev:server` 中跳过 `runDrgReferenceSync`**：会丧失自动修复、锁升级感知及旧格式登记拦截能力，且仍需维护额外启动入口。

## Consequences

重复启动的 DRG 离线核验从全量逻辑重建降为全物理对象 SHA-256 + 锁定索引覆盖 + 全分页库登记校验（实测由 ~45s 降至 < 1s），物理文件单字节损坏、路径越界、锁漂移及历史旧格式登记仍会在启动阶段即时失败关闭或自动修复；若修改内建派生编解码器实现或排查数据库已登记摘要与逻辑源一致性，需通过 `drg:prepare --check`、`drg:prepare --full-verify` 或相关单元测试执行全量重建核验。
