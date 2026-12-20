## PR #833 E2E 修复

关联：PR #833、Issue #821（W4-3a）。

根因：本机运行指定 E2E 文件复现门诊 A→B→A 用例失败，`[data-agent-section="diagnosis"] summary` 在 10 秒断言期限内找不到元素。浏览器文字快照显示“诊断”页签已选中，但正文为空。普通患者建档、挂号且无合成病例来源时不会创建 `Consultation` 聚合；`CaseDetail` 原先仅在存在该聚合的诊断分支中挂载风险面板，导致该真实入口漏渲染。面板实际位置仍是“诊断”页签的 `tabpanel`，折叠标题为“专病风险评估与临床评分”。

改法：将风险面板移出依赖 `detail.consultation` 与诊断目录加载状态的条件分支，沿用原有只读判定、提交禁用、患者标识与风险读写接口。E2E 通过 `getByRole('tabpanel', { name: '诊断', exact: true })` 限定目标区块后定位原折叠标题。保留全部患者隔离、保存重读、不详回显与零模型调用断言；未增加任意等待或调整超时，悬浮问诊保持现行基线。

换基：已执行 `git fetch origin preview/integration` 与 `git -c rebase.autoStash=true rebase origin/preview/integration`。提交前再次 fetch 发现集成分支已更新，随后无冲突换基到最新远端 `2ae43785f3de6cbb65907b92cea14d27c584865a`（内置最小参考种子与引文锚点核验）；下列最终验证均在该新基线上重跑。

复现与最终 E2E 使用同一命令，从仓库根目录运行，由 fixture 自动构建生产 Web 产物并为每例启动真实 Hono 服务和独立临时 SQLite：

```sh
pnpm_config_verify_deps_before_run=error pnpm exec playwright test apps/web/e2e/specialist-clinical-kernel.spec.ts --workers=1 --project=web
```

修复后首次运行 3/3 通过（54.2 秒）。宿主默认 Node 22 低于项目要求，最终通过 PATH 选择本机已安装的 Node 24.16.0，使用 pnpm 11.17.0 重新完成指定验证：

| 检查 | 实际命令 | 结果与耗时 |
| --- | --- | --- |
| 类型检查 | `pnpm_config_verify_deps_before_run=error pnpm typecheck` | 通过，171.085 秒；10 个包任务成功（1 个默认 Turbo 缓存命中），浏览器与 CI TypeScript 检查通过 |
| Lint | `pnpm_config_verify_deps_before_run=error pnpm lint` | 通过，0.636 秒 |
| 受影响 web 单测 | `pnpm_config_verify_deps_before_run=error pnpm --filter @clinmesh/web exec vitest run src/features/cds/clinical-scores-panel.test.tsx src/features/outpatient/responsive-layout.test.tsx src/shell/role-workspaces-doctor-clinical-pharmacy.test.tsx --maxWorkers=2` | 3 个文件、29/29 通过，Vitest 41.09 秒，命令 42.027 秒 |
| 指定 E2E 文件 | 上述单文件、单 worker、`web` 项目命令 | 3/3 通过：门诊隔离 8.1 秒、住院隔离 4.7 秒、专病临床内核综合回归 16.4 秒；Playwright 总计 48.3 秒，命令 49.317 秒 |

改动仅涉及门诊风险入口实现、同文件测试定位与本报告。未运行其他 E2E、全量检查或 perf；未推送。
