# Agent Note: 按阅读任务拆分文档 owner

Status: implemented

## Problem

系统架构混合当前合同、参考项目评估、测试和实现状态；工程记忆持续累积不同场景的经验。单文件过长使按需读取困难，入口、需求规格和决策记录的重复又增加了事实漂移的机会。

## Decision

保留 `docs/ARCHITECTURE.md`（原小写 `docs/architecture.md` 已按顶层八文档全大写规范收敛）与 `docs/memory/memory.md` 两个入口，详细架构按事实职责拆分，低频经验按操作场景拆分。架构中的外部参考进入研究目录，测试要求回到测试 owner。公开入口 route 保留，新增详细 owner 经现有 manifest 发布。

文档归属由 [docs/AGENTS.md](../../../AGENTS.md)统一说明；正式需求与拆票由 [GitHub Issue](../../../engineering/agents/issue-tracker.md) 拥有（见 [恢复 GitHub Issue 为正式需求规格与自包含子票](2026-11-11-github-issue-canonical-specs.md)），当前合同与实现描述已交付行为，本目录保留决策理由，不再在仓库内保留平行的需求规格目录。工程记忆入口拥有稳定协作偏好，场景主题保留可操作经验和来源。后续针对临床流程单文件膨胀、工程记忆累积、决策演进链与外部调研语料的进一步收敛见 [精简全库文档体系、拆分临床合同与收敛历史决策语料](2026-11-20-documentation-context-consolidation.md)。

公开文档站（现由 Rspress 2 交互门户白名单 `apps/docs/public-manifest.ts` 取代历史 VitePress 清单 `apps/docs/docs.ts`，演进决策见 [三上下文词汇表、解耦业务本体套件与交互式文档门户](../architecture/2026-11-29-interactive-docs-ontology-portal.md)）统一发布现行架构与演示手册（含 `drg-reference-storage.md` 与 `pci-demo.md`），退役与现行架构冲突的首期 `demo-architecture.md` 并将其备份／恢复边界并入存储、仿真与部署 owner。`scripts/verify/verify-docs.ts`（原根目录 `scripts/verify-docs.ts` 已归位；早期与已退役 VitePress 共享的自定义标题锚点插件随 Rspress 2 迁移结束）沿用 GFM 兼容的 `slugifyHeading` 校验 Markdown 标题锚点，避免数字编号章节产生 `#_1-4-...` 漂移；文档校验同时检查相对路径与 `#anchor` 片段，Agent Note 校验禁止空生命周期子目录、非模板二级标题及指向本仓库 `docs/` 的 GitHub 分支／提交 URL。

## Alternatives considered

- 只补导航：能修复入口遗漏，仍要求每个任务读取过长且混杂的单文件。
- 照搬参考项目的全部 owner 与 ADR 目录：会产生与现有 Agent Notes 竞争的归属，也增加没有实际阅读需求的层级。
- 无差别删除所有历史决策或研究文档：会丢失尚无其他 owner 的真实替代方案、外部合规核验和仍在使用的引用。

## Consequences

维护时从短入口按任务读取详细文档，一个事实只维护一份详细 owner；新增场景经验不再无差别追加到同一长文件。移动或删减内容须同步路径、标题锚点、manifest 和侧栏；`pnpm doc-sync` 自动拦截相对文件断链、章节 `#anchor` 失效、Agent Note 章节漂移和公开投影不一致。未完成的需求边界不因整理而改变，现有文档外的业务、安全和发布权限合同继续由各自 owner 管理。
