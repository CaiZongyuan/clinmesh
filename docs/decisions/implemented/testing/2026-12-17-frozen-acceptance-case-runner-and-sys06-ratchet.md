# Agent Note: 冻结验收用例运行器与 SYS-06 待交付递减清单

Status: implemented

## Problem

1. 既有预问诊与门诊验证脚本多由实现者同轮编写，容易与实现假设耦合，缺少独立于实现者的冻结验收基线与防篡改门禁（`SYS-04`）。
2. 里程碑一的 30 条确定性验收用例（`PF`、`DR`、`SYS`）分布在多张并行执行票中依次交付：若 `SYS-06` 在首张票合入时即对全部 30 条编号做无豁免阻断，并行票将无法合入；若彻底推迟 `SYS-06` 上线，则已交付票新增或改动的测试编号在合入期间失去自动守护。
3. 需要真实模型的预问诊验收用例（`PV-01` 至 `PV-35`）既需要在本地按 `gpt-5.6-luna`（思考档 `medium`）每条连跑 3 次并按通用判定规则 `G1–G8` 产出结构化差异报告，又必须严守“CI 零实模调用、一次运行失败即停、不在同次运行内重试/改参/扩载、凭据仅由服务端管理”的工程底线。患者请求无法指定服务端模型，缺少服务端配置时智能体会保留原话，可能导致验收误判。

## Decision

1. **冻结用例原样入库与 `SYS-04` 字节级哈希门禁**：
   - 将冻结验收用例原样逐字节入库至 [acceptance-cases.json](../../../../data/manifests/acceptance-cases.json)（72 条用例，SHA-256 固定为 `416e7fc7fb4480a557f831996bf59c2ed63608aac12507a59e90a46a90cd8f78`），由 [verify-acceptance-cases.ts](../../../../scripts/verify/verify-acceptance-cases.ts) 与运行器加载入口 [schema.ts](../../../../apps/server/src/acceptance/schema.ts) 双重校验原始字节哈希，任意内容、换行或编码改动均立即失败。
2. **`SYS-06` AST 测试名扫描与“只减不增”待交付清单机制**：
   - [verify-acceptance-cases.ts](../../../../scripts/verify/verify-acceptance-cases.ts) 使用 TypeScript AST 解析仓内全部 `*.test.{ts,tsx}` / `*.spec.{ts,tsx}` 文件，仅提取活跃 `it` / `test`（含 `.each` / `.for` / `.concurrent` / `.serial`）调用的标题文本，显式忽略注释、`describe` 与 `.skip` / `.todo` / `.fixme` 跳过项及其后代，并按编号边界匹配全部 `mode: 'deterministic'` 用例。
   - 尚未交付执行票的确定性编号登记在 [acceptance-cases-pending.json](../../../../data/manifests/acceptance-cases-pending.json)（每项记录 `id` 与负责票号 `tickets`），并在 [verify-acceptance-cases.ts](../../../../scripts/verify/verify-acceptance-cases.ts) 中读取 `origin/issue-683-outpatient` 的第一父提交链上历次清单的交集（无远端跟踪分支时依次使用同名本地分支、`HEAD`，读取失败则阻断），施加三条硬不变量：
     - 清单外任意确定性编号缺少活跃测试即失败；
     - 清单内任意编号一旦已有活跃测试仍留在清单中即失败，迫使对应实现票顺手从清单中删除该编号；
     - 清单只允许删减、禁止将已交付编号重新加回清单。
   - 在 [.github/workflows/ci.yml](../../../../.github/workflows/ci.yml) 使用完整 Git 历史运行独立无实模 CI 作业 `acceptance-cases`（运行 `pnpm verify:acceptance-cases`），并纳入 [ci.ts](../../../../scripts/ci/ci.ts) `verifyResults` 的全计划必跑汇总，与 `pnpm check` 保持一致。
3. **冻结用例运行器、单点每轮输出适配层与失败即停规则**：
   - [comparator.ts](../../../../apps/server/src/acceptance/comparator.ts) 以零 I/O 纯函数实现 `G1–G7` 与 `G8`（3 次稳定性聚合，调试单次仅报告该次差异），直接复用 [visit-facts.ts](../../../../packages/contracts/src/visit-facts.ts) 的 `latestVisitFacts` 与 `visitFactDisplayName`。
   - [turn-output-adapter.ts](../../../../apps/server/src/acceptance/turn-output-adapter.ts) 按预问诊任务合同读取实际开场的生成模式、逐轮展示内容和交接包。初始视图的固定问法不能证明模型参与，上传回执也不能证明当前核验状态，故驱动按患者页面发起开场并通过临床证据端口按就诊回读资料状态。未核验的初诊会话仍不可查看患者历史资料。验收使用开发服务端的启动配置和计量服务。启动时先校验配置，意外降级立即停止，自测只在提供方 HTTP 边界使用本地桩。
   - [预问诊任务端口](../../../../apps/server/src/modules/previsit/ports.ts)接收创建方提供的就诊上下文，和挂号卡一起保存在任务内。回答人、初复诊及可见记录进入本任务的模型输入，引用按类型和记录标识校验。隐藏诊断与专病包仅用于服务端守卫，患者视图不返回私有上下文。比对器独立使用冻结用例核对授权范围。
   - [driver.ts](../../../../apps/server/src/acceptance/driver.ts)、[runner.ts](../../../../apps/server/src/acceptance/runner.ts)、[report.ts](../../../../apps/server/src/acceptance/report.ts) 与 [acceptance-runner-cli.ts](../../../../apps/server/src/acceptance-runner-cli.ts) 在临时 SQLite 上经 `createClinMeshRuntime`（`previsit-only` 装配）与真实患者通道 HTTP 接口驱动预问诊任务，将“单次运行遇首个失败或异常立即停止、保留已跑结果与失败用例完整每轮输出／`VisitFacts`／`PrevisitHandoff` 诊断快照、禁止同次运行内重试／改参／扩载”硬编码进运行器，并输出 Markdown 与 JSON 两份差异报告至被 Git 忽略的 `.data/acceptance-reports/<timestamp>/`。

## Alternatives considered

- **用简单正则全文搜索替代 AST 扫描测试名**：实现更短，但会被注释、`describe` 标题或 `it.skip` 欺骗，造成假覆盖；复用仓库已依赖的 TypeScript 编译器做 AST 提取能精确区分活跃测试调用与非活跃代码。
- **在 GitHub CI 里通过 API 实时查询 Issue 开关状态校验待交付清单**：会引入外网与令牌依赖，违背 CI 离线可复现原则；改为“已提交基线只减不增 + 已有测试滞留清单即失败”的纯本地闭环，无需网络即可保证清单单调收敛至空集。
- **允许运行器提供 `--continue-on-failure` 或自动重试参数**：会在失败后继续消耗模型调用并掩盖偶发不稳定；将失败即停固化在 `runAcceptanceSuite` 控制流中，确保每次真实模型运行严格遵守 `R5-3` 与项目站立指令。

## Consequences

- 每次 PR 与主线 push 均强制运行 `acceptance-cases` 作业，任何对 [acceptance-cases.json](../../../../data/manifests/acceptance-cases.json) 的改动、已交付确定性测试编号丢失、或未同步清理待交付清单均会在合入前阻断。
- 后续交付确定性用例的执行票（`T09`、`T10`、`T12`、`T14`–`T19`、`T22`）新增含编号的测试后，必须在同一提交中从 [acceptance-cases-pending.json](../../../../data/manifests/acceptance-cases-pending.json) 删除对应编号，直至清单清空。
- 运行器经患者通道产生实际就诊事实和交接包。本地桩与真实模型共用同一条服务端执行路径，测试无需自行写入事实。
