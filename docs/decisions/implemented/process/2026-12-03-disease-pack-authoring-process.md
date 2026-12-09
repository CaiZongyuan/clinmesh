# Agent Note: 专病包由开发 Agent 按手册制作、以草稿随版本发布并经审批启用

Status: implemented

## Problem

新增专病包没有成文流程，只能靠熟悉代码的人手工完成。医院内网部署不能联网，内置临床助手查不到指南、也没有仓库写权限；同时 `manifest.status` 为 `active` 的包在服务启动时考卷通过即生效，`admin.disease-packs.exam.run` 与 `admin.disease-packs.activate` 的 `packDir` 又接受任意服务器路径，启用审批可以被绕过。

## Decision

专病包在可联网的开发环境由开发 Agent 按[专病包制作手册](../../../guides/disease-pack-authoring.md)制作，经 PR 审查后随版本发布；医院内网只做考卷与启用。

- 手册进版本库并由根 `AGENTS.md` 指向，每步写明产出、验证命令与人工确认点（定范围、确认证据与规则、PR 审查、内网启用审批）。
- 新包以 `draft` 发布，管理员岗位的内置临床助手调用 `high-risk-write` 的 `admin.disease-packs.activate` 时弹出审批卡，人工批准后平台重跑考卷门禁才启用。
- `packDir` 只接受随版本发布的包目录（运行时选项 `diseasePackDirRoot`，默认 `apps/server/disease-packs/`），其他路径返回 `400 PACK_DIR_NOT_ALLOWED`。
- `pnpm disease-pack:check <pack-id>` 通过 v2 加载器校验逐文件校验和并计算整包 `contentHash`。当前平台版本基线按包 ID 判断新增包，未登记的包须为 `draft`。知识引用须在锁定指南库中且文件指纹一致。通过静态检查后用临时库跑全部包考卷、公共陷阱与冻结基线。
- 开发 Agent 产出的知识只到 `auto-verified`（试用版），不产出 `approved` 概念映射；触发条件直接列出数据中出现的全部编码。考卷病例在包内写病人与事实，不新增固化病例文件，加包保持平台代码零改动。

## Alternatives considered

- 内置临床助手在内网在线起草包：内网不能联网，且平台保持零在线写知识 Agent 工具（见[概念词表、知识主张与离线治理流水线决策](../architecture/2026-11-25-concept-vocabulary-and-knowledge-claims.md)）。
- 只做本机开发 Skill：`.agents/skills/` 不纳入 Git，换机器或换 Agent 即丢失。
- 新包沿用 `active` 发布：启动即生效，绕过人工启用审批。
- 考卷引用新增的固化病例文件：可引用的固化病例在考卷服务中固定登记，新增病例文件须改平台代码。

## Consequences

加包的 PR 只改包文件夹，由 `disease-pack:check` 与 CI 证明考卷全过、已有包零回退。正式版知识与 `approved` 映射需要登记的临床审核人，属架构预留。指南库缺少所需来源时须先单独变更指南库。使用平台版本基线后，解压的源码包也能运行制作检查。
