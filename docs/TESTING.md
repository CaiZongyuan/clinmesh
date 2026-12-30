# 测试策略

本文定义 ClinMesh 的测试层级、检查选择、浏览器验证与各领域合同矩阵。可执行脚本名称以根目录 `package.json` 为准。

## 层级

### Unit

`pnpm test:unit` 通过 Turborepo 运行各包 Vitest 测试并运行根脚本测试；`pnpm test` 同时包含浏览器合同与 Web E2E。单元测试覆盖边界、拒绝路径与核心不变量，不以行覆盖率数字代替行为断言：

- Zod schema、FHIR 引用格式与错误分类。
- 临床状态转换、确定性风险算子、专病组套禁忌预筛、定点金额／数量、权限与药事安全纯函数。
- TanStack Query key、cache updater 与无平台依赖的 API client。
- 内置 `pi-durable` 临床助手黑名单默认放行策略、工具投影、语音契约、外观主题 CSS 净化与业务本体跨模型校验。

### Adapter

HTTP、FHIR、SSE、WebSocket（语音代理）、SQLite、文件持久卷与浏览器 `sessionStorage` 均属于 adapter。测试通过公开接口驱动真实 adapter，mock 仅停留在外部网络、时钟或独立进程边界：

- **Server HTTP 与 SQLite 持久化边界**：路由测试严格解析响应 schema；SQLite 合同使用真实临时文件验证 `BEGIN IMMEDIATE` 事务回滚、`(workspace_id, epoch)` 复合外键、WAL 锁竞争、幂等键与 `expectedVersions` 条件写、outbox 租约回收与重启恢复、在线备份还原合并门诊号高水位，以及非空旧库前向迁移保真与归属歧义原子回滚。非认证常规业务 HTTP 测试与 Web E2E 后端通过 `apps/server/tests/fixtures/test-runtime.ts` 在每个 worker 内构建只读模板 SQLite 快照并按用例 `copyFileSync` 到独立临时文件（配合显式测试专用快速密码哈希器与临时库 `synchronous=OFF`）加速冷启动；生产入口及认证／CSRF／Origin／迁移生命周期专项测试保持 `createClinMeshRuntime()` 默认行为（标准 `scrypt` 与完整持久性校验，不注入测试覆盖）。
- **内置临床助手与语音代理边界**：覆盖 `pi-durable` 会话生命周期、SSE 推送、高危工具 Park 挂起与人类审批确认、`@ui-sdk/react` UI 桥接结果回传、黑名单硬拦截（`auth.*`、`agent.*`）、以及百炼 Paraformer STT / Sambert TTS 协议与错误分类（无真实外网调用）。
- **Medical Spatial 可选侧车与临床只读 CT 桥接边界**：服务端集成测试（`apps/server/tests/medical-spatial-integration.test.ts`）以可注入假侧车与回环 HTTP Core 覆盖默认 `503 MODULE_DISABLED`、`PLUGIN_NOT_INSTALLED`、人类专属鉴权与 Agent Capability Grant Bearer 拦截、`DeploymentPolicyGuard`、同源白名单 Core 代理（路径白名单、导出策略拦截与跨账号/跨租约阻断）、研究租约续期／释放／跨用户／跨 Epoch 隔离、Zone 2 目录隔离与零 Operational SQLite 写入、未配置／缺失产物／缺 Python Worker 降级，以及胸部 CT `.dcm` SHA-256 核验与服务端内部无头导入后签发严格 `readOnly: true` 租约；前端单测与边界／首屏预算单测守卫原生 MPR/WebGL2 渲染、`sessionToken` 零浏览器暴露、`onFrameShown` 单次触发、迟到事件隔离、M1–M6 科研工作台与设置集成及主入口／患者端零泄漏；配置 `CLINMESH_MEDICAL_SPATIAL_ROOT` 时另跑真实侧车 Playwright E2E（`apps/web/e2e/medical-spatial.spec.ts`）验收真实无头 Core + Python 3.12 Worker 下的 M1–M6 全链路科研闭环与 LIDC-IDRI 胸部 CT 只读三维 MPR 及写操作 HTTP `403` 拒止。
- **跨层异常与脱敏边界**：Server 注入未知 HIS/FHIR 异常断言结构化响应、`X-Correlation-Id` 与脱敏日志；Web HTTP adapter 覆盖超时、取消、非 JSON 与 schema 失配分类；Web composition 让子树抛出渲染异常断言 Error Boundary 恢复；CLI 子进程断言 correlation ID 不改变退出码、`retryable` 或 `ambiguous_outcome` 恢复语义。
- **Agent CLI 六重互补 seam**：Catalog 映射拥有 operation/route/schema/Skill 分类，Identity HTTP 拥有 Grant 哈希／单岗位 allowlist／过期矩阵，CLI 子进程拥有 `argv/stdin/stdout/stderr/exit`（含人工财务命令缺少 `--yes` 返回 `confirmation_required/definitely_not_sent` 不发请求，而 Agent Grant 不受人工确认标志阻塞），HIS 场景套件拥有业务状态机，Skill 套件将命令示例交给真实 parser 校验标志与版本，ambiguous 套件在写响应丢失后凭原 `operationId + idempotencyKey` 查询公开 receipt 证明唯一 Effect。
- **无源码专病包考卷与隔离语音适配器**：发布前制品门禁（`pnpm verify:release-artifacts`，由 CI `release-artifacts` 作业在主线 `push` 与 `full` 计划强制执行并纳入 `verify` 汇总）在不含源码、Git、十例基线或病例原文的隔离目录，使用真实构建入口、独立生产依赖和自含合成制品，实际核对 QuickJS 正确、错误、超时及非法输出，并在同一隔离产物边界验证内建 FunASR / CosyVoice 语音适配器的协议、断连与拒绝路径。HTTP 查询验证候选精确版本与判断时点，正式临床状态哈希前后不变；考场从专用干净内存母版克隆，连续、交错及失败后均隔离并关闭。仓库命令另验源码扫描、官方算子锁与十例实时回归，未执行项不能以零差异冒充通过。取舍见[制品考卷与仓库审计分离](decisions/implemented/testing/2026-12-10-artifact-exam-and-repository-audit.md)。
- **CI 裸环境门诊冒烟**：全量计划在新检出安装依赖后，在仅启用回环接口的网络命名空间内运行开发建库和服务入口。安装与运行共用显式 CI／pnpm 虚拟存储设置并保留用户环境路径，依赖校验固定为 `error`。真实 HTTP 检查内置参考发布、指南核验等级与官方包目录，并走通挂号到完诊。失败时上传服务端日志。
- **跨岗位临床、专病内核与支付 DRG 联合 HTTP 合同**：从固定 PCI 来源及五例心肾专病 `Authored Case Pack` 出发，在真实临时 SQLite 与单岗位 Grant 链路上零实模走通门诊独立检查预付费放行、多费用合并收款与逐分配原款退款、品规级甲乙丙混合处方医保结算、双层事中质控 `409` 越权留痕、住院医嘱发药与护士按采血管合管送检／集中给药／健康教育／PRN、多支造影与同台转 PCI 及耗材预留／核实／更正、未知收款门禁恢复、病案归档冻结、CHS-DRG 预分组／术后核查／医保办核定及结算后财务与医保补偿，全程断言零 `Case Truth` 泄漏且后续账务更正不改写原费用、首次结算、冻结分组或临床状态。默认 CI 使用自编有限规则包（hook 10 秒、用例 15 秒）；显式提供 `CLINMESH_TEST_REFERENCE_DATABASE`、`CLINMESH_TEST_REFERENCE_RELEASE_ID` 与 `CLINMESH_TEST_DRG_RULES_DIRECTORY` 时复制完整参考库快照与完整 v2 条件程序联跑（60 秒预算），对照依据见[DRG 条件核验](research/2026-10-25-drg-condition-verification.md)、[PCI 部署核验](research/2026-10-27-pci-drg-demo-enablement.md)及[从零旅程分层决策](decisions/implemented/testing/2026-10-27-pci-from-zero-journey.md)。

### Application composition

多空间 `AppRail`、外观主题引擎、`@ui-sdk/react` 交互原语与 Agent-Ready 契约（`agent-ready.test.tsx`）、临床工作台、路由接线、持久写意图、批量私稿隔离与内置临床助手抽屉在 `apps/web` 与 `packages/ui` 验证。同一产品行为只在一个最低可行层维护完整输入矩阵：Server 持有权限、并发、计算与错误矩阵，组件与浏览器合同持有可访问交互、多主题对比度、字号缩放、容器响应与迟到响应隔离。

### End-to-end

E2E 从真实入口驱动并仅通过外部可观察事实（重读业务／FHIR 接口、SQLite 投影、页面状态与审计链）断言成功，不以 Agent 自报成功为准：

- **Web 生产构建旅程（`pnpm test:e2e`）**：每个用例启动独立真实 Hono listener、临时 file-backed SQLite 与隔离浏览器 context（系统分配端口，不读取开发 `.env`、既有会话或真实模型），覆盖登录与岗位切换、多空间导航轨与外观主题引擎（`step35-shell-themes.spec.ts`）、从零准备到跨岗位门诊／住院 PCI 闭环、独立检查开立计费到阅片已阅、跨患者连续办理具名队列（点击下一位仅导航不自动提交）、跨岗位交接及未知资金／丢回执刷新恢复。
- **CLI 真实子进程旅程**：先构建真实 CLI bin，再启动 Node listener 与文件 SQLite，由不同单岗位 Capability Grant 子进程串联完整门诊与住院关键路径，并验证响应丢失后凭原 `operationId + idempotencyKey` 查询 receipt 无重复 Effect。

## 测试设计

每个新增或修改的测试必须对应一个明确的目标回归，并能在该回归出现时失败。先选择拥有行为语义的最低层级，再为上层保留接线、平台集成、可访问性和长用户旅程；上层不重复下层的完整输入矩阵：

- 通过公开 interface 驱动行为，断言可观察结果、拒绝路径或不变量，不复述实现步骤。
- 只在网络、时钟、平台进程、真实支付或其他昂贵、非确定边界使用 mock；同进程 owner 尽量使用真实实现。
- 一个测试覆盖一个清晰行为分支；只有共享 setup 能显著降低理解成本时才合并场景。慢测试保留全部断言与现有超时，通过原生 Node 执行完整静态校验、精简视图夹具和按行为阶段拆分控制执行成本，见[慢测试执行成本决策](decisions/implemented/testing/2026-12-10-slow-test-execution-cost.md)。
- Coverage 用于发现未执行路径，不代替场景正确性；不得降低 threshold、缩窄 source scope 或为迁就旧测试将原型已改 UI 退回旧样。
- 只被无生产消费者 API 使用的测试不是保留该 API 的理由；删除或收窄行为前先确认公开合同或 Agent Note。

## 可观察测试证据

写测试或运行检查前，Agent 先向用户说明目标验收行为与回归、测试层级与关键断言，以及无需扩大运行集合的原因。长命令运行期间提供简短阶段状态，已经通过且未被后续修改波及的检查不因 commit、review 或 push 重复执行。完成后报告每条实际命令的结果和耗时、新增或修改用例，以及未运行检查的原因；失败时保留原始命令、失败用例和关键错误，禁止凭推测归因环境差异。

## 检查命令

```sh
pnpm verify:boundaries        # 包依赖方向与禁止跨边界导入检查
pnpm verify:acceptance-cases  # 冻结验收用例哈希（SYS-04）与确定性用例测试名覆盖（SYS-06）检查
pnpm verify:prod-artifacts    # 生产产物隔离检查及职工／患者端真实入口硬门禁，需 Playwright Chromium
pnpm verify:release-artifacts # 隔离专病包考场（QuickJS 考卷）与隔离语音适配器发布前验收
pnpm verify:staff-entry       # 单独运行职工端首屏 JS 预算与冷启动旅程
pnpm verify:patient-entry     # 单独运行患者端 H5 真实入口旅程
pnpm perf:ci                  # 短性能结构与查询计划硬门禁（预算见 apps/server/performance-baselines.json）
pnpm typecheck             # 全工作区、浏览器与 CI TypeScript 类型检查
pnpm lint                  # oxlint 零警告检查
pnpm lint:ui-consistency   # 语义 Token 与 UI 样式一致性检查
pnpm test                  # unit + browser contracts + web E2E
pnpm test:unit             # Vitest 单元、组件、adapter 与脚本测试
pnpm test:boot-matrix      # 六套装配×带/不带助手真实进程启动矩阵（SYS-01/SYS-05）与禁用发布者装配测试
pnpm test:browser          # Playwright Web 浏览器合同（--project=contracts）
pnpm test:e2e              # Playwright Web 真实入口旅程（--project=web）
pnpm doc-sync              # Markdown 链接与 Agent Note 格式校验
pnpm verify:ontology       # 业务本体 YAML 与跨模型绑定校验
pnpm docs:check            # 公开交互式文档门户投影与构建校验
pnpm acceptance:run        # 本地运行冻结自然语言验收用例（不入 CI，详见下方“冻结自然语言验收用例运行器”）
pnpm check                 # 全量主检查集合
```

开发期间优先运行窄目标包检查（如 `pnpm --filter @clinmesh/core test`、`pnpm --filter @clinmesh/cli test`、`pnpm --filter @clinmesh/server typecheck`、`pnpm verify:ontology`、`pnpm docs:check`）；跨包接口、构建配置、文档投影或发布 workflow 变化时运行 `pnpm check`。

## GitHub CI 的检查选择与并行

PR 与主线 push 由 [`scripts/ci/ci.ts`](../scripts/ci/ci.ts) 校验候选合并提交并按完整净改动分流（主线 push 及影响范围无法精确识别的改动固定选择 `full` 全量）：

| PR 净改动范围 | 执行计划 |
| --- | --- |
| 仅根 `README.md` 或 `docs/` 普通说明文档（不含 `AGENTS.md`、`docs/engineering/agents/` 与运行时 `apps/cli/skills/`） | `docs`：运行 `doc-sync` 与 `boot-matrix` 启动矩阵（所有计划必跑） |
| 仅修改已有独立测试入口（可含普通文档，不含新增／删除／重命名或共享 fixture） | `boot-matrix` 真实进程装配启动矩阵 + 定向运行该入口全部用例（零用例即失败）、所属包 `typecheck` 与定向 `lint`（含文档追加 `doc-sync`） |
| 明确的普通前端展示与共享 `ui` 源码（排除鉴权、API/Agent/Bridge/Session、写意图恢复等协议边界） | `frontend`：全局类型／lint／UI 一致性／边界／短性能／文档／构建、`boot-matrix` 启动矩阵、前端组件测试，以及完整 Playwright `contracts` 与 `web` |
| 仅 `packages/data-foundation/src/**` 或 `packages/agent-mirage/src/**` 的纯后端数据／探索包源码（可含普通文档及对应后端测试，不含删除、配置变更或混合前端改动） | `backend-packages`：全局 `checks`、`boot-matrix` 启动矩阵、`unit-server` 4 分片、受影响包单测（触及文档路径时并入 `@clinmesh/docs` 与文档门户脚本单测），以及按依赖图关联的定向 E2E（`packages/data-foundation` 关联 `settings-data-governance.spec.ts`；纯 `packages/agent-mirage` 跳过无关 E2E 与 `browser`） |
| 服务端代码、跨包协议、配置或混合改动 | `full`：完整覆盖全套检查、`boot-matrix` 启动矩阵、单元测试、浏览器合同与 E2E |

`.github/workflows/ci.yml` 按 PR 启用 `concurrency.cancel-in-progress`（主线 `push` 不取消），并在独立 runner 上并行执行 `checks`（含 `perf:ci` 短性能门禁与 `verify:prod-artifacts` 职工／患者端真实入口制品验收）、`boot-matrix`（所有计划含纯文档必跑，且永不复用同一 PR 成功记录，每次合入均实际运行 `pnpm test:boot-matrix`，以真实服务入口独立 Node 子进程与隔离临时库、系统分配端口验证 `full-hospital`、`specialist-lite`、`p-01`、`p-02`、`p-03`、`previsit-only` × 带助手／不带助手 12 组合的启动与 `/api/his/v1/operations` 目录读取（`SYS-01`）、不配置任何模型环境变量启动全部六套装配（`SYS-05`），以及全部声明 `subscribesHooks` 模块在发布者禁用时的最小合法切片装配与反向负例）、`acceptance-cases`（所有计划含纯文档必跑，零真实模型调用，运行 `pnpm verify:acceptance-cases` 校验冻结用例文件字节级 SHA-256（`SYS-04`）与全部确定性用例测试名覆盖及待交付递减清单（`SYS-06`））、`unit-server`（`@clinmesh/server` 独占 `1/4`..`4/4` 分片，Vitest 按[历史耗时权重](../scripts/ci/server-shards.ts)从重到轻分配到当前最轻的分片，新文件使用默认权重）、`unit`（`full` 与 `frontend` 走 `1/4` 至 `4/4`，每台 runner 串行运行各包且 Vitest 只用一个 worker。全量计划中 `agent-mirage` 与 `ontology` 在末片各完整运行一次，根脚本测试按四片分配。前端计划需要门户脚本时仅首片运行）、`browser`（`1/2`、`2/2` 分片运行 `test:browser` 合同套件）、`e2e`（每台 runner 通过 `PLAYWRIGHT_WORKERS: 1` 只运行 1 个 worker。`full` 与 `frontend` 计划的 `1/13` 至 `12/13` 用 `--shard=1/12` 至 `--shard=12/12` 配合 `--grep-invert=@dedicated-e2e` 划分常规集合，`13/13` 仅用 `--grep=@dedicated-e2e` 串行运行 `@surgery-flow` 手术全程与 `@pci-flow` 冠脉全流程。定向 E2E 保持 `1/1`）、`offline-smoke`（全量计划的裸环境门诊闭环）及 `release-artifacts`（主线 `push` 与 `full` 计划必跑，构建 `@clinmesh/server` 并执行 `pnpm verify:release-artifacts` 验证隔离专病包考场与隔离语音适配器，结果由 `verify` 强制汇总）。`checks` 在构建前核对官方包的指南锚点指纹。PR 计划同时按与 `.github/workflows/docs.yml` `on.pull_request.paths` 单一口径的路径清单分流（涵盖设计系统提取器扫描的 `apps/web/src/features/outpatient/**`，由 `scripts/ci/ci.spec.ts` 严格校验一致）：未触及任一文档路径的纯业务 PR 在 `checks` 跳过 `@clinmesh/docs`／`@clinmesh/ontology` 构建并在 `unit` 跳过 `@clinmesh/docs` 与文档门户脚本单测（`full` 改跑 `test:scripts:core`），触及任一文档路径的 PR（含 `full`、`frontend` 与 `backend-packages`）及主线 `push` 均完整纳入文档站／本体包构建、`@clinmesh/docs` 单测与 `test:scripts:docs`／`test:scripts`（本地 `pnpm check` 与 `pnpm test:scripts` 保持全量不变）；`turbo.json` 声明根级 `globalDependencies`、移除 `test` 的 `^test` 串行依赖并关闭 `test` 与 `@clinmesh/docs#build` 的任务缓存。`.turbo/cache` 仅在 `pull_request` 的 `checks` 作业通过 GitHub Actions 缓存持久化（加速 `typecheck` 与各包构建，主线 `push` 永不读写 `.turbo/cache`）；按 `@playwright/test` 锁定版本、OS 与架构隔离的 `~/.cache/ms-playwright` 经共享 action 在 `browser`/`e2e` 未命中 `ci-success` 时及文档工作流恢复（Chromium 缓存命中且存在目录时跳过下载，仅执行 `playwright install-deps chromium`）；浏览器及系统依赖安装最多尝试三次，失败后间隔 10 秒，最终失败仍阻断作业，测试命令不重试。同一 PR 内除 `boot-matrix` 外的各执行组与分片按包含 Git 树、Tailwind 扫描候选类与运行环境的精确输入指纹（`v2`：`browser` 排除纯后端源码的 blob 哈希并仍扫描其 Tailwind 候选类，`unit-server` 不编译 CSS 并隔离无关测试文件改动；`boot-matrix` 永不复用或保存成功记录）恢复成功记录，最终由仅依赖 Node 内建能力的 `verify` 汇总全部分片状态（设计理由见[选择性并行 CI 与分片复用决策](decisions/implemented/testing/2026-10-25-selective-parallel-ci.md)、[CI 五组扩容分片、持久化缓存与服务端测试模板快照隔离](decisions/implemented/testing/2026-12-03-ci-sharding-caching-and-server-test-snapshot.md)、[CI 文档站与本体构建按路径分流及生产启动解耦](decisions/implemented/testing/2026-12-07-ci-docs-portal-path-split-and-startup-decoupling.md)与[真实进程装配启动矩阵与边界静态门禁恢复](decisions/implemented/testing/2026-12-17-real-process-boot-matrix-and-boundary-gates.md)）。

浏览器作业（CI 的 `browser`、`e2e` 与 Documentation 的 `build`）固定使用 `ubuntu-24.04`，其余作业继续使用 `ubuntu-latest`。锁定的 Playwright 1.63.0 正式支持 Ubuntu 24.04 与 26.04，两者 Chromium／字体安装包名一致（包含 `libasound2t64`、`fonts-unifont`、`xfonts-cyrillic` 与 `fonts-ipafont-gothic`）；固定版本用于隔离 runner 镜像漂移，不以切换发行版替代源修复。安装系统依赖前，共享安装入口读取 `/etc/os-release` 的 `VERSION_CODENAME`，核对传统 `.list`、deb822 `.sources` 与本地 Mirrorlist 中启用的 Ubuntu 官方源，要求当前发行版及 `-updates`、`-security` 均包含 `main`／`universe`。所有启用的 Ubuntu 本地 Mirrorlist 均可用且源齐全时保留配置；缺失或不完整时写入独立的签名 deb822 源，优先探测 Azure Ubuntu 归档的当前发行版 `InRelease`，不可达时回退 `archive.ubuntu.com`，安全更新使用 `security.ubuntu.com`。引用缺失、不可读或空本地 Mirrorlist 的 Ubuntu 条目先将原文件备份为 `.clinmesh-backup`（已有备份以数字后缀保留），再以 deb822 `Enabled: no` 或注释对应 `.list` 行停用，`/etc/apt/sources.list` 同样处理；其余条目保持原样。随后执行 `apt-get update`，保留致命错误的失败退出；不使用会将第三方源瞬时错误升级为整体失败的 `--error-on=any`，可用索引是否足以安装依赖由后续 Playwright 安装结果把关。日志打印检查、回退与刷新结论；安装输出中的 `Unable to locate package` 会在下一次有限重试前再次自检并刷新索引，缓存命中路径同样执行自检。

## 冻结自然语言验收用例运行器

里程碑一冻结的自然语言验收用例文件原样存放在 [`data/manifests/acceptance-cases.json`](../data/manifests/acceptance-cases.json)（72 条用例，SHA-256 固定为 `416e7fc7fb4480a557f831996bf59c2ed63608aac12507a59e90a46a90cd8f78`，不得改动内容、换行或编码），配套机制见[冻结验收用例运行器与 SYS-06 待交付递减清单](decisions/implemented/testing/2026-12-17-frozen-acceptance-case-runner-and-sys06-ratchet.md)。

- **CI 门禁（零真实模型调用）**：`pnpm verify:acceptance-cases` 由 CI 独立必跑作业 `acceptance-cases` 与 `pnpm check` 执行，包含：
  - `SYS-04`：校验 `data/manifests/acceptance-cases.json` 原始字节 SHA-256 与冻结值完全一致；任意单字节改动即失败。
  - `SYS-06`：以 TypeScript AST 扫描仓内全部活跃 `it`/`test` 标题，校验 30 条确定性用例（`PF`/`DR`/`SYS`）覆盖情况；尚未交付的并行票编号登记在 [`data/manifests/acceptance-cases-pending.json`](../data/manifests/acceptance-cases-pending.json)（跳过的测试组及其子测试不计入覆盖。以集成分支已提交清单为基线，新增或回填编号、已有测试的编号滞留清单均判失败）。
- **本地运行方式（仅限获授权的本地执行会话，不进 CI）**：
  ```sh
  # 默认按冻结配置（gpt-5.6-luna、思考档 medium、每条 3 次）驱动全部 PV 组用例
  pnpm acceptance:run

  # E2E-01、E2E-02 各 3 次，仅验收自动预问诊。全院沙盒按黄金案例挂号，等待两方对话交出后比对交接事实
  pnpm acceptance:run -- --group E2E

  # 单次调试，仅查看本次差异，不能作为 G8 验收证据
  pnpm acceptance:run -- --case PV-29 --runs 1

  # 按用例编号或自定义输出目录定向运行
  pnpm acceptance:run -- --group PV --case PV-01,PV-02 --runs 3 --model gpt-5.6-luna --reasoning medium --mode live --out-dir ../../.data/acceptance-reports/manual-check
  ```
- **报告输出位置（不入库）**：每次运行同时输出 Markdown 与 JSON 两份逐条、逐次差异报告至 `.data/acceptance-reports/<timestamp>/report.md` 与 `.data/acceptance-reports/<timestamp>/report.json`（`.data/` 已被 `.gitignore` 与公开文档门户双重排除）。
- **硬编码运行规则**：
  - 正式验收默认每例 3 次，要求三次全部成功。单次调试在 JSON 中标记为 `purpose=debug`，单次结果见 `attempts`，正式通过数为零。仅支持 `--runs 1` 和 `--runs 3`。
  - PV 组经临时 SQLite 上的 `createClinMeshRuntime`（`previsit-only` 装配）与真实患者通道 HTTP 接口驱动预问诊任务，读取结构化 `VisitFacts`、交接包 `PrevisitHandoff` 与经 [`apps/server/src/acceptance/turn-output-adapter.ts`](../apps/server/src/acceptance/turn-output-adapter.ts) 适配的每轮输出，按通用规则 `G1–G8` 比对。
  - PV 先读取初始视图，再以该版本发送 `POST open`。第 0 轮记录模型生成、降级或固定问法，按用例要求检查模式、引导和卡片。即使没有患者发言，要求模型可用的用例也必须成功完成模型开场。引导点发保留消息来源，上传状态从本次就诊的服务端资料记录回读，卡片展示按条目核对授权记录。
  - E2E 组经黄金案例 HTTP 入口启动 `chest-a` 和 `chest-b`。按冻结清单检查交接包中的期望与禁止事实、限定及原话出处。缺少患者模型补答、出现降级或中止均判失败。报告范围止于预问诊交出，诊中与完诊另行验收。
  - 运行前按开发服务端的 `readServerStartupConfig` 合同装配计量模型服务。需配置 `CLINMESH_AI_BASE_URL`、`CLINMESH_AI_API_KEY`、`CLINMESH_AI_BRIEF_MODEL` 和 `CLINMESH_AI_INVESTIGATION_MODEL`。预问诊固定使用 `gpt-5.6-luna` 和思考档 `medium`。配置缺失或无效时在首次运行前退出，患者请求不传模型配置，报告不记录服务地址和凭据。
  - 任务创建方按用例提供挂号信息、回答人、初复诊和授权记录。隐藏诊断和专病包仅用于服务端守卫。`setup.model=unavailable` 时关闭模型，其余用例意外降级即判失败。运行器从已交出的任务读取逐轮降级原因，写入诊断快照的 `fallbackReason`。临时部署对开场和普通轮都禁用[瞬时故障自动重试](decisions/implemented/architecture/2026-12-18-previsit-agent.md#瞬时故障与原话降级)，首次故障即保留诊断。
  - 一次运行中任意一条、任意一次出现比对失败或运行异常即刻停止，并在两份报告中完整保留已跑结果与失败用例的每轮输出、`VisitFacts` 和 `PrevisitHandoff` 诊断快照；不在同一次运行内重试、改参或扩载，修复后另起一次运行。
- **运行器自测**：[`apps/server/tests/acceptance-comparator.test.ts`](../apps/server/tests/acceptance-comparator.test.ts) 对 `G1–G7` 每条规则提供纯函数正反例单元测试及 `G8` 稳定性聚合验证；[`apps/server/tests/acceptance-case-runner.test.ts`](../apps/server/tests/acceptance-case-runner.test.ts) 以本机回环地址上的 Chat Completions HTTP 桩验证服务端发出的模型请求、用例前置数据、3 次运行、资料上传、主体更正、失败即停与报告产出。

## 测试数据

- 只使用合成患者、机构、临床、医保和支付数据；敏感字段不得出现在 snapshot、异常信息和 CI 产物中。
- Fixture 的稳定 logical id 使用预分配 ID 或确定性 UUIDv5；真实提交时间、`requestId`、租约和耗时不进入 canonical state hash。
- 每个用例自行创建和清理 Workspace/Epoch，旧世代 callback 不得写入新 Epoch；常规测试仅使用合成 Provider，必须在无 API key、无外网和零付费调用条件下通过。

## 用户界面验证

UI 修改默认使用 Playwright 在真实 Web 入口验证（`agent-browser` 按探索或接管会话需要选用）。`playwright.config.ts` 的 `contracts` 项目覆盖三档语义字号、6 套内置主题深浅切换、长中文文本及宽窄容器响应；`web` 项目在 Vite 构建期切换 `production` 后立即恢复宿主 `NODE_ENV=test`，保持真实 Origin 与 CSRF 校验开启。比较最终几何或触发指针操作前须等待真实浏览器帧及有限 CSS 过渡完成，见[前端浏览器回归与动画采样决策](decisions/implemented/testing/2026-10-02-playwright-frontend-tests.md)。

```sh
pnpm exec playwright install chromium
pnpm test:browser
pnpm test:e2e
pnpm test:e2e --workers=1
```

默认从 Playwright browser cache 解析浏览器（可用 `CHROME_PATH` 覆盖）；常规回归关闭 trace、截图和视频且生成目录不入库。真实去标识影像与切片验证只读取文字树和 canvas 聚合统计，严禁读取像素截图；用户要求演示录屏时在合成隔离场景录制绑定精确 commit 的 3–4 倍速原生 WebM，不替代自动化回归。

## 性能合同

`pnpm verify:patient-entry` 使用生产 H5、真实签发和兑换，在手机微信浏览器模拟环境和候诊平板视口验证合成图片上传、复诊核对、PDF 补件与失效清空。预算见[患者检查结果页](architecture/frontend-architecture.md#患者检查结果页)。职工入口在完成接诊首屏计量后打开外院资料右栏，按版本检视并忽略归档。只断言请求结果、文字和元素数量，禁用截图、录像和跟踪。

职工首屏由 `pnpm test:e2e` 在生产构建和合成会话中采集：门诊病例深链须显示当前患者、诊断页签与当前操作区，全部脚本响应成功且连续 500 ms 没有新脚本请求后，将本次浏览器脚本与同一构建的 Vite 清单、模块归属表对照，按产物路径去重并递归计入静态依赖，按未压缩文件字节数降序报告。新脚本请求打断静默窗口，响应完成后重新计时，持续连接的事件流不参与计时。主脚本与目标控制器必须均被实际请求，缺失归属、未知脚本、其他岗位工作台或未用重型组件回流均失败。新增职工入口复用同一计量器并提供独立控制器、业务就绪断言与 `@staff-entry-budget` 标签。

职工各入口首屏 JS 必须严格小于 **2.5 MB（十进制，2,500,000 B，未压缩）**。`pnpm check` 和 CI `checks` 在构建后通过 `pnpm verify:prod-artifacts` 直接使用本次 `apps/web/dist`。CI 在执行生产检查前准备 Chromium。常规 `pnpm test:e2e` 和独立 `pnpm verify:staff-entry` 执行相同硬门禁。计入实际请求的动态块及其静态依赖，静态闭包只能给出下限。`scripts/verify/staff-entry-budget.spec.ts` 覆盖 2,499,999 B 通过、2,500,000 B 和 2,500,001 B 拒绝，以及动态块补足等号、共享块去重与禁入模块回流。患者端仅有[独立规划目标](ROADMAP.md#规划方向总览)，本门禁不验证患者端。取舍见[职工工作面懒加载与首屏计量](decisions/implemented/architecture/2026-12-13-staff-workspace-loading.md)。

`pnpm check` 内置短性能门禁（`pnpm perf:ci`，预算以 `apps/server/performance-baselines.json` 为准）：在隔离文件 SQLite 上运行 Reference 导入、疾病／药品／检验全文搜索、本院服务查询、轻重 Command、Action Trace 对照与 Scenario install/reset，仅对 SQL 语句／写入次数、写入行数、数据库增长、工作负载前后新增的 Trace 行数／UTF-8 字节数、错误和索引计划设硬门禁；P50/P95/P99 与吞吐随结果输出但不作跨机器 PR 硬门禁。所有 profile 的结果版本为 `schemaVersion: "2"`；`databaseBytes.before/after` 统一表示 SQLite 的 `page_count × page_size`，`growth` 为后减前，包含仍占持久空间的 freelist 页，不包含 WAL/SHM 保留容量或运行期间峰值。采样通过独立只读连接读取已提交页数，不执行 checkpoint，位于计时窗口外且不进入被测 SQL 计数；初始化 WAL 页何时刷回主文件不影响增长。回归验证窗口内自动 checkpoint 后仍精确报告新增页，并通过真实超预算写入验证门禁继续拒绝，现有预算保持不变。计量取舍见[持久分配增长决策](decisions/implemented/testing/2026-12-10-sqlite-persistent-allocation-measurement.md)。影像帧块与病理瓦片读取由 HTTP 合同约束固定只读 SQL 语句数、单块 `<= 2 MiB` 透传、零写入与零审计开销。扩展基准命令如下，取舍见[SQLite 性能工作负载与稳定门禁分离](decisions/implemented/testing/2026-08-28-sqlite-performance-contract.md)：

```sh
pnpm perf:ci
pnpm perf:trajectory
pnpm perf:saturation
pnpm perf:full-import -- --manifest /absolute/path/to/release.json
```

## 影像合同

常规测试使用完全合成的 DICOM 与小型合成 RGB 金字塔切片（含 JPEG／JPEG 2000 瓦片及非组织层），零公网访问覆盖：素材包清单与逐文件哈希、20 倍上限与 10 倍层级生成、单块 `<= 2 MiB` 打包偏移索引、患者头信息剥离、原子安装与离线 `repair`、零像素输入的报告草稿自动一致性核对与人工复核签署发布门禁；病例影像与病理准备的阳性／阴性／冲突手术史／五项受体事实匹配及开始后绑定冻结；放射与病理申请开立、预付费放行、重试、取消、修订、跨类别冲突拦截、只读像素权限边界，以及影像／切片未在人类视口成功显示前拒绝确认已阅。

## 合成病例合同

- Transformation 套件覆盖 Index Encounter 合格性与确定性最后选择、`new-problem`/`follow-up`/`preventive` 推断、Visible Source History 与私有 `Case Truth` 闭包隔离及缺译 warning。
- Persona 套件覆盖严格 schema、隐藏诊断泄漏出口拒绝、不可变修订、显式激活门禁及零凭证日志。
- Direct start、Investigation 与 Epoch replay 套件证明单病例一次性消费原子创建本院 R5 运行资源（不写入来源 R4 历史）、检验服务发布、分阶段（`initial`/`inpatient`/`repeat`/`follow-up`）`Investigation Result Snapshot` 按 `inputHash` 冻结复用，以及新 Epoch 零外部 Provider 调用重放与迟到旧世代 callback 拦截。

<a id="14-测试策略"></a>

## 领域与协议合同矩阵

### 应用与 Web 矩阵

- Hono 与真实临时 SQLite 场景测试覆盖认证、角色 RBAC、门诊与住院闭环、文书签署／修订、共享收款与原款退费三结局、医保待遇、LIS、药房发药、内置 `pi-durable` 助手执行与审批、语音代理及 Epoch 隔离。
- 模型用量、计价与保留期套件在受控 Provider 与受控时钟下验证双层停用、原子请求预占、独立累计起点、单价／汇率快照、缺少硬 Token 上界时的 `MODEL_METERING_UNAVAILABLE` 阻断、管理员 `reconcile`/`reprice`，以及默认 90 天保留期对未决请求的保护与 `model_usage_daily` 长期汇总归并。
- React 组件与 UI 合同测试覆盖认证缓存隔离、多空间壳层、外观主题与 CSS 净化、`@ui-sdk/react` Agent-Ready 属性、岗位接线、加载／空／错误／冲突／无权限状态、分页与长中文文本。

### FHIR 合约测试

- `CapabilityStatement` 与实际资源所有权、interaction 和 SearchParameter 注册表一致。
- HTTP 黑盒测试覆盖 `read`、`vread`、`_history`、白名单 Search、完整同源 `self`/`next` link、`_total=none|accurate` 和弱 `ETag`。
- 跨 Workspace/Epoch 的 current、history、total 和签名 cursor 互不泄漏，cursor 禁止跨查询、资源类型或世代重放。
- 未知资源、未知参数、损坏 cursor 和 generic `PUT` 返回稳定 `OperationOutcome`。
- 当前不设官方 R5 Profile Validator、OperationDefinition、通用 create/update、`If-Match`、tombstone 或 `Prefer` 合约测试，因为服务器不宣告这些能力。

### Repository 合同测试

Repository 合同套件运行于真实临时 SQLite 文件（未来新增数据库 adapter 时必须同时通过同一套外部行为测试）：

- 当前资源 + 历史 + Search 索引原子更新与 `reindex` 重建。
- 事务或约束失败整体回滚、条件 update 零行识别和稳定错误分类。
- 幂等键并发首请求、完成无写重放和不同 payload 冲突。
- `(workspace_id, epoch)` 复合外键、挂号发号、处方和库存条件扣减。
- outbox 租约竞争、过期回收、重复消费、retryable failure、`ambiguous` 和 Epoch `abandoned`。
- `audit_head` 并发推进不分叉，审计与关键业务同事务提交。
- Epoch reset 与迟到 callback 并发时旧世代结果绝不污染新数据。

<a id="144-场景测试"></a>

### 场景测试

每个业务能力均以可执行跨岗位场景验收：门诊轨迹覆盖病例准备、Visible Source History、Persona、direct start、分诊、首诊问诊、首版病历签署与主诊断前置门禁、检查报告已阅、内外延处方与文书修订、完诊、收费与发药结案；住院轨迹覆盖住院证／直接入院、分床、诊断医嘱、按采血管合管送检与集中已阅、同台造影转 PCI 与耗材预留核实、出院结算清床、病案归档冻结与医保办 DRG 核定；故障矩阵覆盖隐藏诊断泄漏拒绝、重复开始、过敏与药事红线拦截、乐观锁冲突、支付拒绝／`ambiguous`、未支付禁发药、已签文书禁覆盖及 reset 隔离。

### Agent 安全测试

- 内置 `Clinician Assistant` 硬黑名单（`auth.*`、`agent.*`、`[data-agent-hidden]`、`[data-agent-secret]`）、高危操作自动 Park 挂起与人类审批确认、取消或会话切患者零副作用、以及隐藏真值零暴露。
- Catalog、Identity、CLI 子进程与 Skill 四重互补 seam 验证 CLI/Operation 映射、Grant 单岗位 allowlist、丢响应回执恢复与 Skill 命令示例真实性。
