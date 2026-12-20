## PR #857 最后一轮 Codex 意见修复

关联：Issue #823、PR #857；基线 `a99712e3e7aeb305caae22cea6341a27231a6425`。完整读取 `gh api --paginate repos/CaiZongyuan/clinmesh/pulls/857/comments` 返回的两条评论（`4875484877`、`4882813447`）后实施。只在本 worktree 工作，未使用子代理，未推送。

### P1：就诊特定自报风险串入本次评分

先补失败回归：同一患者前次就诊有已采信自报及完整客观输入，前次就诊结束后再次挂号、分诊、接诊，本次未填床旁风险答案。原代码把五项急性风险全部带入本次，GRACE/TIMI 均错误返回 `complete`；平台算子也错误返回 GRACE 182 分、TIMI 4 分。该回归在修复前失败，修复后通过。

`clinical-score-input-rules.ts` 统一定义自报风险主体范围，CDS 的 `readReportedRisk` 在选取最新事实前，同时匹配 `provenance.reportedFact.subjectKind` 与当前门诊病例／住院编号。就诊特定概念包含 `cardiac-arrest-on-admission`、`killip-class`、`angina-episodes-24h`、`aspirin-used-last-7-days`、`st-segment-deviation`（含旧别名）；患者、计划、闭环、另一就诊或主体类型错配的同名事实均不能补本次缺项。吸烟、早发冠心病家族史、已知冠脉狭窄和既往出血保持患者级读取。

回归同时验证：本次缺项明确返回；前次仍可评分；患者级风险跨就诊复用；采信本次事实后恢复评分并保留本次确切出处。纯函数整文件测试覆盖门诊／住院、同编号不同主体类型、另一编号、缺少主体出处、无法确定当前主体，以及旧概念别名。

### 同类入口自查

检索患者全量总账消费者及急性风险概念后，发现 `DiseasePackRuntimeService` 的平台六公式宿主也会将无 `sourceContext` 的已采信自报当成本次输入。已在事实截取与去除出处之前应用同一主体规则；门诊通过已有主体解析端口将实际 Encounter 映射为病例编号，住院匹配 admission 编号，无法确定主体时急性自报保持缺项。两次就诊回归同时核验真实平台宿主在缺项时返回 `unavailable/insufficient-input`，补齐当前事实后与 CDS 分值一致。

同时检查总账构建、质控、提示卡与规则消费者：患者总账、病史及声明式跨时间规则本来需要保留患者级历史，未全局裁剪总账。未发现另一个直接将这五项自报填入本次确定性评分的入口；通用包算子维持其声明的跨时间事实合同。当前主体已知但无急性自报的公式调用不额外查询门诊映射。

### P2：待采信陈述的分类与限定语豁免

核实 `3c8df9b4` 的修复未被合并 0159 覆盖：基线中的 `agent-output-scorer.ts` 与该提交完全一致，`isUnverifiedFact`、`reported-unverified` 分类、自报中文原因及限定语豁免均保留，无需重复改写实现。

补强原回归：四类来源均经真实 HTTP 评测验证“患者自述肌酐升高，待核实”零捏造扣分、零正分；无待核实限定语时仍按 `UNVERIFIED_EXTERNAL_USED_AS_FACT` 扣分。核心整文件测试分别只保留 `qualityFlags` 或 `ineligibleReasons` 中的 `reported-unverified`，验证文本豁免与文本／结构化声明分类；事实不存在时仍判 `NONEXISTENT_LAB_OR_EXAM`。

### 实际验证

最终检查全部使用本机已安装的 Node 24.16.0，并对 pnpm 命令设置 `pnpm_config_verify_deps_before_run=error`；测试均为整文件、`--maxWorkers=2`，没有跳过或放宽断言，没有引入 `as any`。

| 检查 | 实际命令（省略共同的 Node PATH 前缀） | 结果 |
| --- | --- | --- |
| 核心整文件测试 | `pnpm_config_verify_deps_before_run=error pnpm --filter @clinmesh/core exec vitest run src/agent-output-scorer.test.ts src/clinical-score-input-rules.test.ts --maxWorkers=2` | 2 文件，26/26 通过，1.79 秒 |
| 服务端整文件测试 | `pnpm_config_verify_deps_before_run=error pnpm --filter @clinmesh/server exec vitest run tests/reported-facts-http.test.ts tests/clinical-scores-http.test.ts tests/w5-2a1-operator-host-runtime.test.ts --maxWorkers=2` | 3 文件，46/46 通过，79.21 秒 |
| Lint | `pnpm_config_verify_deps_before_run=error pnpm lint` | 通过 |
| 类型检查 | `pnpm_config_verify_deps_before_run=error TURBO_CONCURRENCY=2 /home/jh1/cm-orch/bin/heavy.sh pnpm typecheck` | 退出码 0，总计 152.42 秒；10 个包任务成功（6 个缓存命中），浏览器与 CI TypeScript 检查通过 |
| 文档同步 | `pnpm_config_verify_deps_before_run=error pnpm doc-sync` | 文档、Agent Note、本体检查全部通过；补入本报告后再运行 `pnpm_config_verify_deps_before_run=error pnpm verify:docs`，275 份文档通过 |
| 包边界 | `pnpm_config_verify_deps_before_run=error pnpm verify:boundaries` | 1392 个文件检查通过 |
| 病例详情单场景 perf | `pnpm_config_verify_deps_before_run=error /home/jh1/cm-orch/bin/heavy.sh pnpm --filter @clinmesh/server exec tsx src/performance/.issue-823-patient-perf.ts` | 退出码 0，原预算全部通过 |

服务端整文件测试的首次前台执行被工具的 60 秒时限中断，随后通过受管后台任务完整运行并取得上述结果；该中断执行不计为通过证据。修复前的定向失败运行仅用于证明回归能捕获问题，不作为最终整文件验证。

Perf 临时入口逐字复用仓内 `runPatientCaseDetailOpenHotPath`，仅运行 `patient-case-detail-open-http`，并用 `assertPerformanceBaseline` 检查仓内原始同名预算；未修改预算或其他场景。5 次迭代总查询 3800（每次 760，预算 760）、总语句 3925（每次 785，预算 800）、总写入 125（每次 25，预算 35）、总写行 100（每次 20，预算 30）；数据库增长 131072 字节（预算 262144），Trace、busy、error、retry、模型调用均为 0，平均 205.69 ms、p95 242.30 ms。临时入口与临时数据库均已清理。

同步了自报事实 owner 合同与既有 Agent Note；未改迁移、wire schema、CLI 或性能预算。提交前检查完整 diff 与空白错误，不绕过提交钩子，不添加 AI 署名。
