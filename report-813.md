# Issue #813 W4-1b 执行报告

## 换基与迁移改号

- 分支：`issue-813-w4-1b-duty-roster`，关联 PR #845；换基基线为 `origin/preview/integration` 的 `818bd1fb`，包含 #833 与 #849。原有三项提交已按原顺序重放，后两项修复的补丁保持一致。
- 值班迁移顺延为 `apps/server/drizzle/0155_duty-roster-entry.sql`；SQL 与原迁移逐字节一致。末尾迁移顺序为 `0154_bedside-questionnaire-subject-kinds.sql`、`0155_duty-roster-entry.sql`。
- 21 份冲突测试按语义合并两侧迁移清单，保留床旁问卷重建后再创建值班表的顺序；逐文件核对确认测试正文与原分支一致，仅清单增加集成分支迁移并改号。值班迁移测试、存储合同与 Agent Note 引用同步至 `0155`。
- `TABLE_OWNERSHIP_MANIFEST` 保留 `duty_roster_entry` 的唯一属主 `identity`；`rebuildReferences` 保留 #833 的床旁 `0154`，值班 `0155` 仅创建新表，无需列入表重建清单。历史岗位重建测试中的值班引用表与升级后空表清单均保留。
- 床旁迁移测试分两步验证：先以连续迁移前缀执行目标 `0154`，保留逐列、索引、约束及完整状态哈希不变断言；再精确断言后续应用 `0155`，随后验证最新版备份与恢复。没有放宽断言、排除权威表或跳过用例。
- 当前工作区原无 `report-813.md`，本报告创建于用户指定 worktree 内；未修改其他工作区。

验证使用本机 Node `24.16.0`、pnpm `11.17.0`；所有 pnpm 命令均设置 `pnpm_config_verify_deps_before_run=error`，所有 Vitest 命令均使用 `--maxWorkers=2`。

| 实际运行的检查 | 结果 |
| --- | --- |
| `pnpm install --frozen-lockfile --prefer-offline` | 通过；依赖与锁文件无变更 |
| `pnpm typecheck` | 通过；10 个工作区包，以及浏览器和 CI TypeScript 配置检查全部成功，进程退出码 0 |
| `pnpm lint` | 通过 |
| `pnpm verify:boundaries` | 通过，检查 1337 个文件 |
| 服务端迁移清单整文件及值班、访问裁决、操作目录测试 | 39 个文件、380 项测试通过；Vitest 耗时 432.62 秒，无用例名称筛选 |
| `pnpm --filter @clinmesh/contracts exec vitest run tests/agent-capabilities.test.ts tests/his-operations.test.ts --maxWorkers=2` | 2 个文件、46 项测试通过 |
| `pnpm --filter @clinmesh/cli exec vitest run tests/skill-commands.test.ts --maxWorkers=2` | 1 个文件、62 项测试通过 |
| `pnpm --filter @clinmesh/web exec vitest run src/shell/step3-agent-ui.test.tsx --maxWorkers=2` | 1 个文件、8 项测试通过；JSDOM 输出 canvas/navigation 未实现提示，退出码 0 |
| `pnpm doc-sync` | 通过：263 份 Markdown、158 份 Agent Note，本体校验 0 硬错误、0 阶段警告 |
| `pnpm verify:docs`（加入本报告后） | 通过，检查 264 份 Markdown |
| `pnpm --filter @clinmesh/docs exec vitest run src/components/views/decisions-timeline.test.tsx --maxWorkers=2` | 1 个文件、6 项测试通过，包含 #849 的精简投影合同与小于 500 KiB 预算 |
| `git diff --check`、迁移 SQL 字节与冲突文件完整内容核对 | 通过 |

服务端检查覆盖以 `rg -l 'applied.*toEqual|applied: \[' apps/server/tests --glob '*.test.ts'` 检出的全部 36 份迁移清单测试文件，另加 `w4-1b-duty-roster.test.ts`、`w3-4b-access-control-and-fhir.test.ts`、`his-operation-catalog.test.ts`；实际运行显式逐文件传参，整文件执行，共 39 份。所有成功批次合计 44 个文件、502 项测试。

验证限制与已处理过程问题：用户指定的 `apps/web/tests/agent-capabilities.test.ts` 在当前分支及集成分支均不存在；实际执行对应命令返回 `No test files found`、退出码 1，未以允许空测试参数绕过。已补跑实际存在的 contracts 能力契约测试与 Web 能力清单消费测试。初次安装使用环境默认 Node `22.23.3` 时有版本警告，初次类型检查被 60 秒工具时限中断；清理本工作区相关检查进程并切换本机既有 Node `24.16.0` 后重新安装与完整验证，上表仅以完成批次作为成功证据。首轮冲突处理曾错误截断测试内容，已撤销该轮结果并从原始提交重新换基；最终逐文件内容核对与全部整文件测试确认测试内容完整。

本机未运行全量测试、浏览器、E2E 或 perf；未推送。
