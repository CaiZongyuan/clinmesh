# PR #875／Issue #841：CI 修复复核

本轮仅在 `/root/project/clinmesh.worktrees/issue-841-w5-3c-pack-install` 工作，未使用子代理。已执行 `git fetch origin` 和 `git merge --no-edit origin/preview/integration`；集成基线为 `fd74ff73b4ae4534154aedfdf133f7765d84f44c`，merge 返回 `Already up to date`，没有机械冲突或业务语义冲突。修改前工作区干净，原 PR head 为 `c57f7283`。

## CI 失败核对

通过 `gh pr checks 875` 确定失败任务，再逐个执行 `gh run view --job <id> --log`，仅提取失败段落进行核对。原始日志和本地诊断保留在被忽略的 `.data/issue-841-ci/`。

| 分片 | Job ID | 失败与处理 |
| --- | --- | --- |
| e2e 2/7 | 149917546746 | `dsap-pack-popover.spec.ts` 的孕妇胸痛用例在官方包预装阶段报 `PACK_EXAM_FAILED`；已通过整文件 8 项回归。 |
| e2e 3/7 | 149917546660 | `inpatient-drg.spec.ts` 同样在预装阶段失败；已通过整文件回归。 |
| unit 1/2 | 149917546682 | 管理员 Skill 操作计数由 39 补齐为实际的 41。 |
| unit 2/2 | 149917546658 | 人类专用高危操作集合补入 `admin.disease-packs.install`，保留身份、风险和 Agent 禁用断言。 |
| unit-server 1/4 | 149917546730 | 临床提示卡、台内用药和会话崩溃恢复均受预装失败影响；CLI 另有 30 秒长用例超时，已拆分独立职责并整文件复验。 |
| unit-server 2/4 | 149917546717 | 冠心病迁移、造影、旧住院申请、患者自报事实与接入评估的错误均发生在同一预装考卷调用链。 |
| unit-server 3/4 | 149917546638 | 表归属清单补齐已有真实归属的 `disease_pack_version`；合并收费回归受预装失败影响。 |
| unit-server 4/4 | 149917546596 | 材料预计、收费策略与并发安装受考卷失败影响；审批断言另需准确保留官方预装产生的系统激活记录。 |
| verify | 149922738435 | 汇总上述失败分片，没有独立业务错误。 |

原 CI 失败的服务端整文件包括：

```text
agent-his-execution-and-approval.test.ts
cli-process-http.test.ts
clinical-prompt-cards-http.test.ts
dsap-coronary-migration-http.test.ts
inpatient-angiography-http.test.ts
inpatient-legacy-request-http.test.ts
inpatient-material-estimate-http.test.ts
inpatient-surgery-medications-nursing-http.test.ts
kernel-module-host.test.ts
outpatient-multi-charge-collection-http.test.ts
reported-facts-http.test.ts
w2-15-integration-assessment-and-probe.test.ts
w2-5-payment-gate-and-direct-intake.test.ts
w5-3c-pack-install-http.test.ts
w5-9b-session-recovery.test.ts
```

共享契约的失败文件是 `packages/contracts/tests/his-operations.test.ts` 与 `packages/contracts/tests/agent-capabilities.test.ts`。

## 根因与修改

### 官方预装考卷

使用 Node 24.16.0、干净临时数据库和未注入全量参考资料的条件复验。首次安装测试整文件 28 项通过，说明“没有全量资料”本身不足以触发问题。随后 17 个相关文件联合运行时，在材料预计和自报事实文件中实际复现 3 次失败。补充诊断后，错误明确定位到官方 `coronary-cad@2026-12-11.r1` 的 `coronary-pci-preop-creatinine-gate` 病例，失败的是 `ldl-comparison@1` 的真实算子执行，而非兼容性拒绝。

考场此前为每次算子调用新建 `DiseasePackRuntimeService` 及其沙箱，导致字节码缓存失效、反复冷编译。现在考场复用有容量上限、按包 ID／版本／内容哈希／算子版本绑定的沙箱字节码缓存；每次执行仍新建并销毁 QuickJS 客体。数据库、事实、回执和算子降级状态继续按考场隔离，不缓存考卷通过结论。新增回归先观察到缓存命中序列 `[false, false]` 而失败，修复后为 `[false, true]`，同时以客体全局计数验证两次执行都从全新状态开始。

安装考卷失败现在附带精确包版本、病例 ID 和失败原因。原有 50 ms 冷编译／执行兜底、确定性指令预算、内存限制、结果断言和考卷阈值保持原值，没有重试放行或跳过考卷。三份官方包仍在真实考卷通过后才登记；缺少的可选术语／参考资料如实写入 `missingOptionalDependencies`，最小种子不冒充全量发行版。空患者库、sandbox／live 预装、原证据重启恢复等现有整文件断言均通过。

### Codex P2 ①：审核人配置

新增 `published` 与 `clinician-reviewed` 两个真实 HTTP 回归。修改前，即使 Runtime 已配置审核人，也返回 `400 PACK_UNVERIFIED_PUBLICATION`，与应成功安装的断言相反。

Runtime 的独立考卷适配器现在将 `registeredClinicianReviewers` 与信任库一起传给隔离考场注册表。已登记审核人的两个状态均可通过安装；未知审核人仍拒绝，且不登记版本。考场数据库继续隔离。

### Codex P2 ②：无安装行的历史算子锁

新增回归以两个 `diseasePackDirs` 目录加载旧版本，并使第一版不再是当前项，同时确保它没有安装行。修改前，上传复用旧算子 ID／版本但实现字节不同的新包会错误返回 200。

新增注册表的只读 `assertLoadedIdentityAndLocks` 检查，在正式安装的考卷前、文件发布前和提交事务内核对已加载历史身份与算子锁。冲突现在返回 `409 PACK_OPERATOR_VERSION_CONFLICT`，没有发布制品文件、登记安装行或加入精确版本集合；相同实现的合法升级仍通过，当前生效项保持原选择。

旧目录入口已有执行期锁冲突降级合同保持原行为。最初将安装预检扩到目录注册时，补充的算子宿主整文件暴露了该语义差异；已收窄回正式安装路径，保留原宿主断言并整文件复验通过。

### 清单与其余独立失败

- 表归属清单显式断言 `disease_pack_version` 属于 `clinical-evidence`。
- HIS 模块归属清单显式加入安装和版本查询两个操作，管理员 Skill 计数精确更新为 41；安装仍是管理员、人类专用、高危写操作，对 Agent 的硬禁用断言保持完整。
- 审批测试准确断言预装系统激活记录在等待／拒绝审批时保持不变；批准后必须由新的激活署名替换系统署名，草稿／激活状态与原清单不可变断言均保留。
- CLI 超时用例原先同时串行验证 PCI 准备幂等、数据目录同步与丢响应写入恢复。将前两组独立职责拆到单独用例，复用隔离的真实 CLI 登录夹具；原文件 54 处 `expect` 调用全部保留，用例从 3 个变为 4 个，原恢复用例的 30 秒超时不变。拆分后整文件 4 项通过。

## 验证结果

所有本轮 pnpm 命令均使用 `pnpm_config_verify_deps_before_run=error` 和 Node 24.16.0。重任务经 `/home/jh1/cm-orch/bin/heavy.sh`；服务端定向整文件使用 `--maxWorkers=2`，全量使用 `--maxWorkers=4`，两份失败 E2E 分别使用 `--workers=1 --project=web`。以下时间为命令墙钟，包含可能的全局锁等待。

| 实际检查 | 结果 | 耗时 |
| --- | --- | --- |
| 21 个相关服务端文件的定向整文件运行 | 20/21 文件通过；另 1 文件的旧入口语义差异已修复，并在下一行整文件复验通过；原 CI 失败文件均已整文件通过 | 343.85 s |
| 安装、注册表、算子宿主与无源码考卷 4 文件最终复验 | 4 文件、93 项通过 | 116.08 s |
| `pnpm --filter @clinmesh/contracts exec vitest run tests/his-operations.test.ts tests/agent-capabilities.test.ts --maxWorkers=2` | 2 文件、46 项通过 | 1.52 s（Vitest） |
| `pnpm --filter @clinmesh/cli exec vitest run tests/skill-commands.test.ts --maxWorkers=2` | 1 文件、69 项通过 | 4.03 s |
| `heavy.sh pnpm typecheck` | 10 个工作区包及 browser／CI 配置，退出 0 | 165.95 s |
| `pnpm lint` | 退出 0 | 0.57 s |
| `pnpm verify:boundaries` | 退出 0 | 7.03 s |
| `pnpm lint:ui-consistency` | 退出 0 | 0.75 s |
| `pnpm doc-sync` | 退出 0 | 5.62 s |
| `heavy.sh pnpm --filter @clinmesh/server exec vitest run --maxWorkers=4` | 292 文件通过，2919 项通过，1 项既有条件跳过，退出 0 | 1137.77 s |
| `heavy.sh pnpm exec playwright test apps/web/e2e/dsap-pack-popover.spec.ts --workers=1 --project=web` | 整文件 8 项通过，包含孕妇胸痛 | 123.57 s（Playwright 约 1.2 min） |
| `heavy.sh pnpm exec playwright test apps/web/e2e/inpatient-drg.spec.ts --workers=1 --project=web` | 整文件 1 项通过 | 194.88 s（Playwright 24.1 s） |
| `heavy.sh pnpm exec turbo run build --concurrency=2` | Server／Web／CLI／Docs，4 项成功，退出 0 | 35.27 s |
| `heavy.sh pnpm verify:prod-artifacts` | Server 94 文件、Web 18 文件，零禁入内容；隔离制品考卷 8 场景、零模型调用；live 语音隔离通过 | 31.95 s |
| `pnpm --filter @clinmesh/server exec vitest run tests/cli-process-http.test.ts --maxWorkers=2` | 拆分后的整文件 4 项通过 | 68.76 s |

最终 4 文件复验命令为：

```sh
pnpm_config_verify_deps_before_run=error pnpm --filter @clinmesh/server exec vitest run \
  tests/w5-3c-pack-install-http.test.ts \
  tests/w5-3c-pack-registry.test.ts \
  tests/w5-2a1-operator-host-runtime.test.ts \
  tests/w5-3a-artifact-exam.test.ts \
  --maxWorkers=2
```

全量中的 1 项跳过来自既有的 `dsap-t2dm-pack-addition-http.test.ts` 原始包新增提交历史审计：未找到原始 PR 提交时，原 `skipIf` 条件生效。没有新增或修改跳过条件；其他 T2DM 功能测试照常运行。全量在最终产品代码上执行一次；随后只拆分 CLI 测试职责，并以该文件整文件验证覆盖测试变更，没有重复全量。

构建保留既有依赖 PURE 注释和 Web 大 chunk 的非阻断提示，没有放宽门禁。未调用真实模型、未进行压测，没有 `as any`、新增测试跳过或 `--no-verify`。

## 交付边界

本次修复及 CLI 测试拆分均在原工作分支完成。没有推送、修改 PR／Issue／评论、发布或部署；远端 PR 检查仍对应旧 head，不能将本地通过描述为远端 CI 已更新。

## 收尾复核

全工作区 `heavy.sh pnpm typecheck` 已在最终产品代码上通过。其后的修改只有 CLI 测试职责搬移，共 54 处断言保持不变，已按整文件复验 4 项通过。原计划增加一次包级类型复查，但共享重任务锁持续被其他全量验证占用；排队约 24 分钟后取消尚未启动检查的本工作区等待进程，没有运行失败的 TypeScript 检查，也没有将排队或作业超时计为通过。该补充命令未执行，不纳入通过证据；没有重跑仍有效的工作区类型检查或生产构建。

CLI 拆分和报告落盘后的 `pnpm lint`、`pnpm verify:docs` 均退出 0；文档检查覆盖 283 份 Markdown，`git diff --check` 通过。最终差异已由本执行者按工程规范和 Issue 验收范围复核，没有推送或使用子代理。
