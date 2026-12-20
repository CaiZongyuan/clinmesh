# 临床智能体评测基准与患者端轻量前端一手资料对标研究（R6）

核验日期：2026-12-06；证据范围：各评测基准的官方 GitHub 仓库源码、README、arXiv 论文原文/摘要、npm 官方注册表与 jsDelivr 发行产物、W3C Web Audio API 规范、MDN 源码文档及仓内既有代码（[system.md](../architecture/system.md)、[storage.md](../architecture/storage.md)、[security-and-reliability.md](../architecture/security-and-reliability.md)、[architecture-reference-decisions.md](architecture-reference-decisions.md)、[audio-capture-engine.ts](../../apps/web/src/features/voice/audio-capture-engine.ts)）；凡未读到原文或未实测条目均明标“未核实”或“仅据搜索摘要，未读原文”。

收录前抽查：npm 注册表 `preact` latest 为 11.3.0，与报告一致；报告中标注“本机实测”的包体积数据未在收录时复测。

---

## 一、评测基准研究对象

### 1. MedAgentBench

- **版本与许可证**（事实）：
  - 代码仓：`stanfordmlgroup/MedAgentBench`，`main` 分支 HEAD `9926011`（无 git tag，最近推送 2025-11-21），许可证 **MIT**。来源：https://github.com/stanfordmlgroup/MedAgentBench
  - 论文：*MedAgentBench: A Realistic Virtual EHR Environment to Benchmark Medical LLM Agents*，arXiv `2501.14654v2`（2025-02-12 更新），已发表于 *NEJM AI*（`10.1056/AIdbp2500144`）。来源：https://arxiv.org/abs/2501.14654 、https://raw.githubusercontent.com/stanfordmlgroup/MedAgentBench/main/README.md
- **架构要点**（事实）：
  - **虚拟 EHR 底座**：基于开源 HAPI FHIR JPA + 持久化 H2 数据库打包为 Docker 镜像（`jyxsu6/medagentbench:latest`），装载 100 名来自 STARR 去标识数据仓的真实患者画像、逾 700,000 条临床数据元素。来源：https://arxiv.org/html/2501.14654v2 、https://raw.githubusercontent.com/stanfordmlgroup/MedAgentBench/main/README.md
  - **任务与工具集**：`data/medagentbench/test_data_v2.json` 共 300 题，10 类任务各 30 题（查 MRN/年龄、录血压、查/补镁与钾、查血糖均值/最近值、转诊、查糖化血红蛋白并按过期条件开检验），每题含 `instruction`、`context`（注入固定虚拟时钟如 `2023-11-13T10:15:00+00:00` 及代码提示）与 `eval_MRN`。工具清单 `funcs_v1.json` 仅暴露 9 个 Epic 风格 FHIR R4 接口（6 个 `GET`：`Condition`/`Observation`×2/`MedicationRequest`/`Procedure`/`Patient`；3 个 `POST`：`Observation`/`MedicationRequest`/`ServiceRequest`，含 R4 字段 `medicationCodeableConcept`）。来源：https://raw.githubusercontent.com/stanfordmlgroup/MedAgentBench/main/data/medagentbench/test_data_v2.json 、https://raw.githubusercontent.com/stanfordmlgroup/MedAgentBench/main/data/medagentbench/funcs_v1.json
  - **写操作拦截与评测机制**：源码 `src/server/tasks/medagentbench/__init__.py` 显示，评测基于 AgentBench 架构，每轮仅允许单步 `GET`/`POST`/`FINISH([...])`（默认 `max_round: 8`）；**`POST` 请求并不真正写入 HAPI FHIR 服务器**，仅校验 JSON 语法后即向对话注入 `"POST request accepted and executed successfully"`，最终由外部独立下载的规则评分脚本 `refsol.py`（托管于 Stanford Box，本次未下载阅读其逐行规则，内部断言细节**未核实**）核对结果与历史轨迹并计算二元 `success rate`。来源：https://raw.githubusercontent.com/stanfordmlgroup/MedAgentBench/main/src/server/tasks/medagentbench/__init__.py 、https://raw.githubusercontent.com/stanfordmlgroup/MedAgentBench/main/configs/tasks/medagentbench.yaml
- **值得借鉴**（判断）：
  - **任务与虚拟时钟解耦格式**：每道题在 `context` 显式冻结虚拟时钟（对应被研究系统 `case-simulation` 的虚拟时钟与 `Epoch`），且包含“缺失数据时显式返回 `[-1]`”的防臆造约定，可直接映射到“不详不得误记为阴性”的显式缺失值契约。
  - **读查+条件写闭环题型**：其 task5/task9/task10（“查近期检验 → 判断阈值或超期 → 决定是否下医嘱”）与目标评测的“检查异常闭环率”高度同构，可直接作为 `sandbox` 黄金病例的闭环任务原型。
  - **写前拦截对照思路**：其 `POST` 拦截方式与被研究系统“智能体仅提交待医生签批变更集、不直接落库”的语义有相通之处，可借鉴其对“待签变更集载荷”做确定性规则断言（而非依赖自由文本）。
- **不应借鉴或不适配**（判断）：
  - **FHIR 版本与接口范式冲突**：MedAgentBench 绑定 FHIR R4（`medicationCodeableConcept`）与通用 `POST /fhir/*` 写入，且依赖 HAPI FHIR Java 容器与 AgentBench 20 进程多 worker；而被研究系统固定为单进程 Node.js + SQLite + FHIR R5 `5.0.0`（FHIR API 只读，所有写入经共享业务 Command 与变更集 Saga）。
  - **假写无法测状态机与闭环副作用**：拦截 `POST` 而不落库，无法检验多步操作间的前后置门禁（如预付费放行、病历签署门禁、异常结果已阅闭环、幂等键恢复），也不支持三臂对照中的人类医生交互开销（点击与键入数）。

---

### 2. HealthBench

- **版本与许可证**（事实）：
  - 代码仓：`openai/simple-evals`，`main` 分支 HEAD `652c89d`（最近推送 2026-04-22；README 声明该仓自 2025-07 起不再更新榜单，但持续保留 HealthBench 参考实现），许可证 **MIT**。来源：https://github.com/openai/simple-evals 、https://raw.githubusercontent.com/openai/simple-evals/main/README.md
  - 论文与数据快照：arXiv `2505.08775v1`（2025-05-13）；`healthbench_eval.py` 指向 3 份公开 JSONL 快照：`2025-05-07`（Full，5,000 组多轮对话、262 位医生编写 48,562 条对话专属 rubric）、`2025-05-08`（Hard，1,000 题高难子集）、`2025-05-09`（Consensus，34 项多医生共识维度），另有 `healthbench_meta_eval.py`（`2025-05-07` 元评测集）。来源：https://arxiv.org/abs/2505.08775 、https://raw.githubusercontent.com/openai/simple-evals/main/healthbench_eval.py 、https://raw.githubusercontent.com/openai/simple-evals/main/healthbench_meta_eval.py
- **架构要点**（事实）：
  - **正负分 Rubric 与分母定义**：每条 `RubricItem` 含 `criterion`、`points`（可正可负）、`tags`。`calculate_score` 仅以**正分项之和**为分母（`total_possible_points`），分子为所有 `criteria_met == True` 条目的分值之和（含负分扣减）。`GRADER_TEMPLATE` 明确要求裁判模型对负分不良行为严格按“是否触发该不良行为”判 `true/false`（好回复不触发坏条件则判 `false`），输出严格 JSON `{explanation, criteria_met}`。来源：https://raw.githubusercontent.com/openai/simple-evals/main/healthbench_eval.py
  - **防冗长作弊与裁判元评测**：内置 `calculate_length_adjusted_score` 按字符数相对基准中心值施加长度惩罚；`healthbench_meta_eval.py` 专门拿裁判模型输出与医生标注逐条核对（“评测裁判本身”）。来源：https://raw.githubusercontent.com/openai/simple-evals/main/healthbench_eval.py 、https://raw.githubusercontent.com/openai/simple-evals/main/healthbench_meta_eval.py
- **值得借鉴**（判断）：
  - **正负权 Rubric 评分结构（强适配）**：最适合被研究系统的开放式临床文本评测（尤其是三臂对照里的“通用大模型问答”与“智能体起草病历/随访建议”）：正分项对应红旗召回与关键处置，**负分项直接惩罚“将不详误记为阴性”与“虚构未测体征”**，且负分不拉高分母，可避免“靠堆字数刷分”掩盖安全违规。
  - **Tag 维度切片 + Meta-Eval 校准**：按 `tags` 聚合各安全维度的子分，配合小规模人工双盲 Meta-Eval 校准裁判提示词，可防止 LLM 裁判在中文临床缩写或阴阳性否定句上系统性误判。
  - **长度惩罚项**：在“通用大模型问答”臂与“智能体工作台”臂对比时，可防止纯问答模型靠超长防御性文本拉高红旗召回。
- **不应借鉴或不适配**（判断）：
  - **纯单轮末句静态评测，无状态、无工具、无多角色**：`healthbench_eval.py` 固定前序对话历史、仅评最后一条回复，没有 EHR 状态变更、没有检查申请与结果回传，也无法测算医生点击/键入开销或检查异常闭环率。
  - **医疗安全底线不能完全交给 LLM 裁判**：对“虚构体征”和“不详误记为阴性”，在被研究系统的结构化病历与 FHIR `Observation` 场景下，应优先用确定性规则比对 `Case Truth` 与已观测证据集，LLM 裁判仅作自由文本兜底。

---

### 3. AgentClinic

- **版本与许可证**（事实）：
  - 代码仓：`SamuelSchmidgall/AgentClinic`，`main` 分支 HEAD `b6fbe22`（无 git tag，最近推送 2026-10-03），许可证 **MIT**。来源：https://github.com/SamuelSchmidgall/AgentClinic
  - 论文：arXiv `2405.07960v5`（2025-05-25 更新，9 个专科、7 种语言）；仓内提供 MedQA（扩展后 215 例）、NEJM 多模态病例（扩展后 120 例）与 MIMIC-IV（需 PhysioNet 授权）加载器。来源：https://arxiv.org/abs/2405.07960 、https://raw.githubusercontent.com/SamuelSchmidgall/AgentClinic/main/README.md
- **架构要点**（事实）：
  - **四角色交互闭环**：源码 `agentclinic.py` 实现 `DoctorAgent`、`PatientAgent`、`MeasurementAgent` 与 `compare_results` 裁判（Moderator），并支持 `--inf_type` 在 `llm`、`human_doctor`、`human_patient` 间切换。来源：https://raw.githubusercontent.com/SamuelSchmidgall/AgentClinic/main/agentclinic.py
  - **认知与社会偏见扰动**：`PatientAgent` 与 `DoctorAgent` 内置 11–12 类偏见提示注入（如 `self_diagnosis`、`confirmation`、`recency`、`status_quo` 等），用于压测问诊鲁棒性。来源：https://raw.githubusercontent.com/SamuelSchmidgall/AgentClinic/main/agentclinic.py
  - **关键实现缺陷（直接见于源码）**：`MeasurementAgent.system_prompt()` 写明：*"If the requested results are not in your data then you can respond with NORMAL READINGS."*；且终局评估 `compare_results()` 仅用单句 LLM 裁判把医生对话与标准诊断做二元 `Yes/No` 匹配，不检查过程记录、体征忠实度或医嘱闭环。来源：https://raw.githubusercontent.com/SamuelSchmidgall/AgentClinic/main/agentclinic.py
- **值得借鉴**（判断）：
  - **`human_doctor` / `llm` 统一接口设计**：被研究系统的三臂对照必须让真实医生操作“传统 HIS”和“智能体原生工作台”，AgentClinic 将同一 `PatientAgent` 暴露给人类医生或 LLM 医生的对称抽象，可借鉴到 `case-simulation` 的 `Patient Persona` 交互编排，保证三臂面对同一批黄金病例与一致的患者人设。
  - **偏见与信息不完整压力测试**：在 `Patient Persona` 中注入 `self_diagnosis`（患者自带错误百度自诊）或隐瞒病史等扰动，可用于检验智能体与医生是否盲从患者而遗漏红旗。
- **不应借鉴或不适配**（判断）：
  - **不能借鉴其 `MeasurementAgent` 的“缺失即正常”规则**：该规则将“未采集/数据缺失”直接伪造为 `NORMAL READINGS`，与被研究系统核心安全度量“‘不详’被误记为阴性的比率”和“虚构体征率”**直接背道而驰**。被研究系统已有冻结的 `Investigation Result Snapshot` 与私有 `Case Truth`（见 [system.md](../architecture/system.md)），应保持确定性查表并返回明确的 `未查/不可得` 状态，禁止用 LLM 编造检查读数。
  - **终局单一诊断 `Yes/No` 评分过于粗糙**：无法评估门禁、变更集签批、异常检验闭环或医生操作效率。

---

### 4. τ-bench / τ²-bench（含当前 v2.0.0 / τ³-bench、τ-Voice、τ-Entity）

- **版本与许可证**（事实）：
  - 经典仓：`sierra-research/tau-bench`，HEAD `59a200c`，许可证 **MIT**；README 已标注任务过时，指引迁移至 `tau2-bench`。来源：https://raw.githubusercontent.com/sierra-research/tau-bench/main/README.md
  - 活跃仓：`sierra-research/tau2-bench`，当前 `pyproject.toml` 版本 **`2.0.0`**（tags：`v0.2.0`、`v1.0.0`、`v1.0.1`、`v2.0.0`、`voice-user-sim-v1.0`；HEAD `65e418b`，最近推送 2026-12-04），许可证 **MIT**。来源：https://github.com/sierra-research/tau2-bench 、https://raw.githubusercontent.com/sierra-research/tau2-bench/main/pyproject.toml
  - 核心论文：τ-bench（arXiv `2406.12045v1`）、τ²-Bench（arXiv `2506.07982v1`，双控环境）、τ-Knowledge（arXiv `2603.04370`，银行知识+工具）、τ-Voice（arXiv `2603.13686v1`，全双工语音评测）。来源：https://arxiv.org/abs/2406.12045 、https://arxiv.org/abs/2506.07982 、https://arxiv.org/abs/2603.04370 、https://arxiv.org/abs/2603.13686
- **架构要点**（事实）：
  - **双控环境（Dual-Control）**：`tau2-bench` 中不仅 Agent 拥有环境工具，用户模拟器也可持有 `user tools` 共同修改共享世界状态，模拟“需要人类配合操作”的真实协作。来源：https://arxiv.org/abs/2506.07982 、https://raw.githubusercontent.com/sierra-research/tau2-bench/main/README.md
  - **四维可组合评测器与确定性状态重放**：源码 `src/tau2/evaluator/evaluator.py` 定义四类评估：`ENV`（通过重放动作对比终态数据库快照与目标状态 + 环境断言，支持 `strict_replay`）、`ACTION`（校验预期工具调用及参数）、`COMMUNICATE`（v2.0 起改为语义 LLM 裁判）、`NL_ASSERTIONS`（自然语言定性断言），通过任务的 `reward_basis` 组合为最终乘积奖励，并用 `pass^k` 衡量多次试验的一致性可靠性。来源：https://raw.githubusercontent.com/sierra-research/tau2-bench/main/src/tau2/evaluator/evaluator.py 、https://arxiv.org/abs/2406.12045
  - **τ-Entity（`intake` 域）精确采集基准**：`docs/elicitation.md` 定义了 200 题外呼/采集任务（含诊所场景、10 类实体含药物剂量/日期/时间等），对比 `agent_directed` 与 `scaffolded` 策略，要求对缺失/歧义字段**主动追问而非编造**，评分重放标准提交并保留单位/小数点区分（如 `0.5 mg` 与 `05 mg` 严格不等）。来源：https://raw.githubusercontent.com/sierra-research/tau2-bench/main/docs/elicitation.md
- **值得借鉴**（判断）：
  - **最贴合“智能体提交变更集 + 医生签批 + 共享 Command 落库”的评测骨架**：
    - `ENV` 终态数据库核对可直接复用被研究系统已有的 `canonical state hash`（见 [storage.md](../architecture/storage.md)）与 `Operational SQLite` 状态查询，确定性判定“检查异常是否完成已阅/复查/处置闭环”。
    - **双控模型直接对应医-助协作**：把医生端签批/修改变更集、或患者端在 H5 上传图片/确认随访抽象为 `user tools`，即可在统一轨迹（`Action Trace`）内同时评测智能体提议质量与人机协同成本。
    - **`pass^k` 一致性指标**：医疗场景不能只看单次 `pass@1`，对关键红旗病例引入 `pass^3` / `pass^5` 可暴露随机漏检与偶发虚构体征。
    - **τ-Entity 的严格字段保真规范**：可直接借鉴于**患者端诊前采集**与语音转写评测——强制“缺失必须留空/追问，禁止补全编造”，并保留剂量单位与小数点精确匹配。
- **不应借鉴或不适配**（判断）：
  - **不要直接搬用 Python `tau2` 运行时框架**：其依赖 Python 3.12–3.13 + LiteLLM + 内存 Pydantic 数据库重放，无法直接复用被研究系统 TypeScript/Node.js 单体内的 `CommandExecutor`、SQLite `Epoch` 隔离与 `pi-durable` 挂起审批机制。
  - **乘积全有或全无（All-or-Nothing）奖励掩盖细粒度临床风险**：将所有维度相乘适合发榜，但不适合临床对照研究——例如“正确开单但误把某项不详记为阴性”必须拆分为独立的分项指标报告，而非揉进单个 `0/1` 总分。

---

### 5. MedHELM

- **版本与许可证**（事实）：
  - 代码仓：`stanford-crfm/helm`，`pyproject.toml` 版本 **`crfm-helm 0.5.16`**（HEAD `63754d0`，最近推送 2026-09-01；`docs/medhelm.md` 引用公开榜单套件 `v2.0.0` 及 `v0.5.7` 的 `schema_medhelm.yaml`），许可证 **Apache-2.0**。来源：https://github.com/stanford-crfm/helm 、https://raw.githubusercontent.com/stanford-crfm/helm/main/pyproject.toml 、https://raw.githubusercontent.com/stanford-crfm/helm/main/docs/medhelm.md
  - 论文：*MedHELM: Holistic Evaluation of Large Language Models for Medical Tasks*，arXiv `2505.23802v2`（2025-06-02 更新）。来源：https://arxiv.org/abs/2505.23802
- **架构要点**（事实）：
  - **临床验证任务分类法**：联合 29 位临床医生建立 **5 大类、22 子类、121 项任务**（临床决策支持、临床文书生成、患者沟通与宣教、医学研究辅助、行政与工作流），覆盖 35 个基准（论文 v2 统计：17 个既有 + 18 个新建），并按数据可及性分为 Public / Gated / Private 三层防止污染。来源：https://arxiv.org/abs/2505.23802 、https://raw.githubusercontent.com/stanford-crfm/helm/main/docs/medhelm.md
  - **可配置 YAML 基准与多裁判 LLM-Jury**：`docs/medhelm.md` 提供 `medhelm_configurable_benchmark`（YAML 声明 Prompt、CSV 数据集、Judge Prompt 与多模型 Jury），每题按 `criteria × judges` 逐项打 0–5 分（如 `faithfulness`/`completeness`/`safety`/`clarity`/`conciseness`）后取算术均值；论文报告其 LLM-Jury 与临床医生评分一致性 `ICC = 0.47`，高于临床医生间均值 `ICC = 0.43` 与 ROUGE-L（`0.36`）。同时内置成本-性能对比（如估算 Token 成本）。来源：https://raw.githubusercontent.com/stanford-crfm/helm/main/docs/medhelm.md 、https://arxiv.org/abs/2505.23802
  - **细粒度子指标示例**：`schema_medhelm.yaml` 包含 `medec_error_flag_accuracy`（病历错误检出）、`ehr_sql_precision/recall_answerable`（可回答性识别，避免强行作答）、`estimated_num_tokens_cost` 等。来源：https://raw.githubusercontent.com/stanford-crfm/helm/main/src/helm/benchmark/static/schema_medhelm.yaml
- **值得借鉴**（判断）：
  - **三层分类法 + 成本-性能报告视图**：可直接用于被研究系统三臂对照实验的维度归类（将门诊/专科切片评测按“临床决策 / 文书生成 / 患者沟通 / 工作流闭环”分桶呈现），并结合仓内已实现的 `model_usage_attempt` 模型用量账本（见 [storage.md](../architecture/storage.md)）输出“临床安全收益 vs Token 成本 & 医生点击数”帕累托图。
  - **多模型 LLM-Jury 降低单一裁判偏置**：当需要评估自由文本（如通用大模型问答臂或随访计划可读性）时，用 2–3 个异构模型组成 Jury 优于单一模型自评。
  - **Public / Private 数据分级隔离思想**：与被研究系统 Zone 1 / Zone 2 及私有 `Case Truth` 硬隔离完全契合。
- **不应借鉴或不适配**（判断）：
  - **运行栈极重且非交互式 Agent 环境**：`docs/medhelm.md` 强制要求 `Python 3.10` + Conda + Google Cloud CLI 同步榜单产物，且 HELM 核心范式是静态单轮/批量 Prompt-Response 评测，不支持有状态 HIS 事务、多步工具调用或人工点击/键入测量。
  - **0–5 均分制会稀释致命安全缺陷**：`docs/medhelm.md` 明确注明当前仅支持“越高越好”的 0–5 均分，不支持负分一票否决；如果一份病历清晰完整（5 分）但虚构了一项生命体征（0 分），简单均分仍高达 4.0/5，必须改用 HealthBench 式负分扣减或独立安全否决项。

---

## 二、患者端轻量前端研究对象

背景约束：单个 HTML 入口承载三类任务界面（诊前采集、检查结果回执、随访计划），含图片上传、SSE、WebSocket 语音上传与表单，**首屏 JS 合计不超过 90 KB（gzip）**；且主工作台当前技术栈为 TypeScript ESM + Vite 7 + React 19（`19.2.3`）+ Tailwind CSS 4 + Zod `4.4.3`（见 [pnpm-workspace.yaml](../../pnpm-workspace.yaml)）。

### 6. React 19 运行时实测体积

- **版本与许可证**（事实）：
  - 仓内目录锁版本：`react@19.2.3`、`react-dom@19.2.3`；npm 最新版（2026-12-06）：`react@19.3.1`、`react-dom@19.3.1`（依赖 `scheduler@^0.28.0`），许可证 **MIT**。来源：https://registry.npmjs.org/react/latest 、https://registry.npmjs.org/react-dom/latest 、[pnpm-workspace.yaml](../../pnpm-workspace.yaml)
- **架构要点与实测体积**（事实）：
  - Bundlephobia 查询 `react-dom@19.3.1` 仅显示 `1.42 KB gzip` 是因为其只测了根入口（仅含 `createPortal`/`flushSync`），真实浏览器渲染入口为 `react-dom/client`。
  - **本机基于仓内 `react@19.2.3` + `react-dom@19.2.3/client` + `scheduler` 用 `esbuild 0.25.12` 最小客户端挂载应用打包实测**（ESM + minify + `NODE_ENV="production"`）：minified **`193,567 B`（189.03 KB）**，gzip-9 **`60,263 B`（58.85 KB）**。
  - 对比 npm 官方 `react-dom@19.3.1/cjs/react-dom-client.production.js`（未压缩源码 `625,167 B`，相比 `19.2.3` 的 `536,016 B` 增长 16.6%；`19.3.1` 树摇打包后精确体积**未核实**，但预计略高于 `58.85 KB`）。来源：https://cdn.jsdelivr.net/npm/react-dom@19.3.1/cjs/react-dom-client.production.js
  - 若叠加仓内主工作台同款依赖：树摇后的 `@tanstack/react-query@5.101.4` 另增 **`10.37 KB` gzip-9**（Bundlephobia 全包 `13.30 KB`），全量 `zod@4.4.3`（`import { z } from 'zod'`）另增 **`63.12 KB` gzip-9**（Bundlephobia `60.34 KB`）。来源：本机 `esbuild` 实测、https://bundlephobia.com/api/size?package=@tanstack/react-query@5.101.4 、https://bundlephobia.com/api/size?package=zod@4.4.3
- **值得借鉴**（判断）：
  - 与主工作台 `apps/web` 同源 JSX/TSX 语法和工程师心智模型；纯逻辑校验（若改用 `zod/v4-mini` 仅 `3.82 KB` gzip）与类型定义可零成本复用。
- **不应借鉴或不适配**（判断）：
  - **在 90 KB gzip 预算下风险极高、不建议直接用于患者端 H5**：仅 `react + react-dom/client` 空壳即吃掉 **58.85 KB+（65%–70%+ 预算）**，留给三类任务页面、表单、图片压缩上传、SSE、WebSocket 语音、错误处理、路由/视图切换与校验的余量不足 **25–30 KB**；一旦后续接入任何 UI/状态/图标/Markdown 渲染依赖，极易直接击穿 90 KB 红线。

---

### 7. Preact（含 `@preact/signals`）

- **版本与许可证**（事实）：
  - npm 最新版（2026-12-06）：`preact@11.3.0`（10.x 维护线 `10.29.0`）、`@preact/signals@2.11.4`（依赖 `@preact/signals-core@^1.14.5`），许可证 **MIT**。来源：https://registry.npmjs.org/preact/latest 、https://registry.npmjs.org/@preact/signals/latest
- **架构要点与实测体积**（事实）：
  - 官方定位为轻量 React 兼容 Virtual DOM 运行时，支持 Hooks 与独立细粒度响应式状态库 `@preact/signals`（无需整树 diff 即可直接更新文本节点/属性）。来源：https://raw.githubusercontent.com/preactjs/preact/main/README.md
  - **实测与 Bundlephobia 体积**：
    - `preact@11.3.0`（`dist/preact.mjs`）：`12,063 B min / 4,978 B gzip-9 (4.86 KB)`（Bundlephobia：`4.93 KB`；`10.29.0` 为 `4.66 KB`）。
    - `preact@11.3.0/hooks`：`3,539 B min / 1,546 B gzip-9 (1.51 KB)`。
    - `@preact/signals@2.11.4`（含 `@preact/signals-core@1.14.5`）：Bundlephobia 合并 **`3.60 KB` gzip**（单文件 `signals.mjs` `1.75 KB` + `signals-core.mjs` `2.04 KB`）。
    - 可选 `preact/compat`：`9,771 B min / 4,010 B gzip-9 (3.92 KB)`（不使用第三方 React 生态库时无需引入）。
    - **`preact + hooks + @preact/signals` 合计约 `10.0 KB` gzip**（约为 React 19 的 **1/6**）。来源：https://bundlephobia.com/api/size?package=preact@latest 、https://bundlephobia.com/api/size?package=@preact/signals@latest 、https://cdn.jsdelivr.net/npm/preact@11.3.0/dist/preact.mjs
- **值得借鉴**（判断）：
  - **与既有 React 19 + TypeScript + Vite + Tailwind CSS 4 单仓工程体系无缝契合**：同一套 TSX 写法、同一 Vite 构建管线与 Tailwind 4 语义 Token，团队无需学习新模板 DSL，且 `@preact/signals` 非常适合 SSE 增量流、语音 RMS 音量条与分步诊前问卷的局部高频更新（避免整表重渲染）。
  - 预算余量高达 **~80 KB gzip**，即使加上 `zod/v4-mini`（`3.82 KB`）、`audio-capture-engine.ts`（`1.94 KB`）、图片压缩上传与三类业务界面，整包仍可轻松控制在 **25–40 KB gzip** 内（不到预算一半）。
- **不应借鉴或不适配**（判断）：
  - **不要在患者端强行引入 `preact/compat` 去复用主工作台的 `@ui-sdk/react`、TanStack Query/Router 或全量 `zod`**：患者端只需单 HTML 入口内 3 个任务视图（可用原生 `hash`/状态切换），引入重型 React 生态库会立即抵消体积优势，且 `preact/compat` 对 React 19 专有特性的边缘兼容成本不值得承担。

---

### 8. Solid（`solid-js`）

- **版本与许可证**（事实）：
  - npm 最新版（2026-12-06）：2.0 主线 `solid-js@2.0.5` + `@solidjs/web@2.0.5` + `@solidjs/signals@2.0.5`；1.x 稳定线 `solid-js@1.9.11`，许可证 **MIT**。来源：https://registry.npmjs.org/solid-js/latest 、https://registry.npmjs.org/@solidjs/web/latest
- **架构要点与实测体积**（事实）：
  - 无 Virtual DOM，编译期将 JSX 模板转为真实 DOM 克隆与细粒度 Signal 绑定，组件函数仅在挂载时执行一次。来源：https://raw.githubusercontent.com/solidjs/solid/main/README.md
  - **实测体积（区分 1.x 与 2.0）**：
    - `solid-js@1.9.11`：Bundlephobia 主包 `8.06 KB` gzip；实测 `dist/solid.js` `8.35 KB` + `web/dist/web.js` `6.72 KB`（未树摇合计 `15.07 KB` gzip，客户端树摇后通常约 `7–11 KB` gzip，端到端真实应用树摇值**未核实**）。
    - `solid-js@2.0.5`：架构拆分为 `solid-js` + `@solidjs/web` + `@solidjs/signals`，依赖引入 `seroval@^1.8.0`；Bundlephobia 未树摇根入口显示 `47.24 KB` gzip（受 `seroval` 拖累），实测 `@solidjs/signals@2.0.5/dist/prod/index.js` 为 `0.90 KB` gzip，`@solidjs/web@2.0.5/dist/web.js`（未树摇全量浏览器入口）为 **`16.06 KB` gzip**（树摇后精确值**未核实**）。来源：https://bundlephobia.com/api/size?package=solid-js@1.9.11 、https://cdn.jsdelivr.net/npm/@solidjs/web@2.0.5/dist/web.js
- **值得借鉴**（判断）：
  - 细粒度响应式在 SSE 流式消息与实时音量波形渲染上性能较好，且保持 TSX 语法，90 KB 预算内完全可行（1.9 稳定线运行时约 `8–12 KB` gzip）。
- **不应借鉴或不适配**（判断）：
  - **与 React 19 同仓共存存在 JSX 心智陷阱**：Solid 的 JSX 禁止解构 props、组件不重跑，与主工作台 React 19 写法表面相似但语义相反，同仓维护同一团队容易引入隐蔽响应式丢失 Bug；且 Solid 2.0 刚完成包拆分与 `seroval` 引入，短期版本迁移风险高于 Preact。

---

### 9. Svelte 5

- **版本与许可证**（事实）：
  - npm 最新版（2026-12-06）：`svelte@5.60.2`，许可证 **MIT**。来源：https://registry.npmjs.org/svelte/latest
- **架构要点与实测体积**（事实）：
  - 编译期驱动，通过 Runes（`$state`/`$derived`/`$effect`）将 `.svelte` 单文件组件编译为直接操作 DOM 的细粒度响应式运行时调用（`svelte/internal/client`）。
  - Bundlephobia 对 `svelte@5.60.2` 整包运行时导出测量为 **`30,534 B min / 11,892 B gzip (11.61 KB)`**；因 Svelte 依赖编译器按需引入内部原语，小型应用树摇后的基线通常低于全包体积（具体三页患者端编译产物树摇后体积本次**未核实**）。来源：https://bundlephobia.com/api/size?package=svelte@latest 、https://cdn.jsdelivr.net/npm/svelte@5.60.2/package.json
- **值得借鉴**（判断）：
  - 体积完全满足 90 KB gzip 预算（基础运行时 + 编译后三页业务代码预计远低于 35 KB），且单文件组件对表单双向绑定（`bind:value`）和移动端简洁动画很顺手。
- **不应借鉴或不适配**（判断）：
  - **引入异构编译器与 `.svelte` 生态**：需在单仓中额外维护 `@sveltejs/vite-plugin-svelte`、Svelte TS 语言检查（`svelte-check`）与独立组件测试链，无法与主工作台共享 TSX 工具链；对于仅有 3 个任务界面的轻量患者端 H5，额外工程税高于 Preact。

---

### 10. Lit

- **版本与许可证**（事实）：
  - npm 最新版（2026-12-06）：`lit@3.3.3`（依赖 `lit-html@^3.3.0`、`@lit/reactive-element@^2.1.0`、`lit-element@^4.2.0`），许可证 **BSD-3-Clause**。来源：https://registry.npmjs.org/lit/latest 、https://cdn.jsdelivr.net/npm/lit@3.3.3/package.json
- **架构要点与实测体积**（事实）：
  - 基于浏览器原生 Web Components（Custom Elements + Shadow DOM）与带标签模板字面量（Tagged Template Literals），无需 JSX 编译插件。来源：https://raw.githubusercontent.com/lit/lit/main/README.md
  - **实测与 Bundlephobia 体积**：
    - 完整 `lit@3.3.3`：Bundlephobia **`15,455 B min / 6,024 B gzip (5.88 KB)`**；分包实测 `lit-html@3.3.2`（`3.16 KB`）+ `@lit/reactive-element@2.1.2`（`2.32 KB`）+ `lit-element@4.2.2`（`0.53 KB`）= **`6.01 KB` gzip-9**。
    - 仅用 `lit-html@3.3.3`：Bundlephobia **`3.14 KB` gzip**。来源：https://bundlephobia.com/api/size?package=lit@latest 、https://bundlephobia.com/api/size?package=lit-html@latest
- **值得借鉴**（判断）：
  - 体积极小（~6 KB gzip）、零 JSX 编译器依赖，且若未来医院要求把患者端某些卡片作为独立 Web Component 嵌入外部微信公众号/支付宝生活号既有页面，Shadow DOM 样式隔离具有天然优势。
- **不应借鉴或不适配**（判断）：
  - **与 Tailwind CSS 4 存在 Shadow DOM 隔离摩擦**：主系统样式契约固定为 Tailwind CSS 4 语义 Token（见 [AGENTS.md](../../AGENTS.md)），Lit 默认开启 Shadow DOM 会阻断全局 Tailwind 样式穿透，需额外关闭 Shadow DOM（覆盖 `createRenderRoot`）或采用 `adoptedStyleSheets` 注入，增加了表单可访问性（如跨 Shadow root 的 `<label>` 与原生表单参与）和样式复用成本。

---

### 11. 浏览器端 PCM 采集（`AudioWorklet`）与体积代价

- **标准版本与浏览器兼容**（事实）：
  - 标准：W3C **Web Audio API 1.0**（W3C Recommendation，2021-06-17）与 **Web Audio API 1.1**（W3C Working Draft）。来源：https://www.w3.org/TR/webaudio-1.0/ 、https://www.w3.org/TR/webaudio-1.1/
  - 兼容基线（MDN Browser Compat Data）：`AudioWorklet` 已在 Chrome 66+、Chrome Android 66+、Android WebView 66+、Firefox 76+、Safari / iOS Safari / iOS WebView **14.1+** 稳定支持；**必须运行在安全上下文（HTTPS 或 localhost）**；`AudioWorkletProcessor.process()` 在独立 Web Audio 渲染线程按 128 采样帧（默认 render quantum）回调，通过 `MessagePort` 与主线程零拷贝转移 `ArrayBuffer`。来源：https://raw.githubusercontent.com/mdn/browser-compat-data/main/api/AudioWorklet.json 、https://raw.githubusercontent.com/mdn/content/main/files/en-us/web/api/audioworklet/index.md 、https://raw.githubusercontent.com/mdn/content/main/files/en-us/web/api/audioworkletprocessor/index.md
  - `AudioContext({ sampleRate })` 风险（MDN 原文）：`sampleRate` 参数在上下文不支持时会抛出 `NotSupportedError`；且省略时默认采用输出设备首选采样率（常见 44.1 kHz / 48 kHz）。来源：https://raw.githubusercontent.com/mdn/content/main/files/en-us/web/api/audiocontext/audiocontext/index.md
  - 微信内置 WebView 各历史版本对 `AudioWorklet` 与 `Blob URL`（`URL.createObjectURL`）的实际行为差异：仅据搜索摘要（未做真机实测），**未核实**。
- **体积代价实测**（事实）：
  - Web Audio API（`AudioContext`、`AudioWorkletNode`、`AudioWorkletProcessor`）全部为浏览器原生 API，**第三方运行时依赖为 `0 KB`**。
  - 被研究系统仓内已实现的无框架依赖 PCM16 采集引擎 [audio-capture-engine.ts](../../apps/web/src/features/voice/audio-capture-engine.ts)（含内联 `AudioWorkletProcessor` 源码、跨帧相位累加线性重采样至 16 kHz、Float32 → Int16 LE 编码、RMS 电平计算、Transferable `ArrayBuffer` 零拷贝及 `ScriptProcessorNode` 自动降级），经本机 `esbuild` 打包实测仅 **`4,796 B min / 1,984 B gzip-9 (1.94 KB)`**。
- **值得借鉴与改造要点**（判断）：
  - **直接抽离复用到共享包并落入患者端 H5**：[audio-capture-engine.ts](../../apps/web/src/features/voice/audio-capture-engine.ts) 零 React 依赖，仅 ~2 KB gzip，完全不需要引入任何第三方音频录音库（如 WASM 重采样器或 Recorder SDK）。
  - **针对移动端/公网患者端的 3 处必改加固点**：
    1. **安全创建 `AudioContext`**：当前代码第 153 行直接调用 `new AudioContextCtor({ sampleRate: 16000 })`，在部分 Firefox/移动 WebKit 上可能抛 `NotSupportedError` 或无法与硬件 48 kHz 麦克风直连；应改为默认 `new AudioContextCtor()`（或 `try { sampleRate: 16000 } catch { new AudioContextCtor() }`），因为 Worklet 内部已用全局 `sampleRate / 16000` 动态重采样。
    2. **反代/严格 CSP 下的 Worklet 加载**：当前使用 `URL.createObjectURL(blob)`，若院内反代配置了严格 CSP 未放行 `worker-src blob:` / `script-src blob:` 会触发降级；改为同源静态小文件（如 `/patient/pcm-worklet.js`，~0.8 KB gzip）或明确放行 `blob:`（且独立文件不计入首屏阻塞 JS）。
    3. **低通抗混叠与移动手势解锁**：线性插值降采样（48k→16k）在纯语音 STT 通常可用，但移动端必须在用户点击“按住说话”的同步手势栈内创建/resume `AudioContext`，并在页面切后台（`visibilitychange`）时立即释放 `MediaStreamTrack` 与 WebSocket。

---

## 三、对比表

### 表 1：临床智能体评测基准对比（核验日 2026-12-06）

| 维度 | MedAgentBench | HealthBench | AgentClinic | τ-bench / τ²-bench (v2.0.0) | MedHELM (HELM 0.5.16) |
| --- | --- | --- | --- | --- | --- |
| **定位** | 虚拟 EHR 读写 Agent 基准 | 对话式医学 Rubric 基准 | 多智能体临床问诊仿真 | 工具-智能体-用户多轮/双控/语音/实体采集 | 临床全谱任务分类与评测套件 |
| **许可证** | MIT | MIT | MIT | MIT | Apache-2.0 |
| **交互与环境** | HAPI FHIR R4（GET 真查，**POST 假写拦截**） | 静态多轮历史，仅评末句 | 4 角色纯 LLM 文本/图像模拟 | 双控环境（Agent 工具 + User 工具）+ 文本/语音 | 静态 Prompt-Response 批处理 |
| **评分机制** | 规则脚本 `refsol.py` 二元通过率 | 医生专属正/负分 Rubric + LLM 裁判 + Meta-Eval + 长度惩罚 | 单句 LLM 裁判诊断 `Yes/No` | 确定性 DB 终态重放 + Action + 语义 Communicate + NL 断言 + `pass^k` | Exact Match / 领域子指标 / 多模型 LLM-Jury（0–5 均分） |
| **适配红旗召回** | 部分（仅查-写规则任务） | **强**（正分关键项 + Tag 切片） | 弱（仅终局诊断） | 中（需结合断言） | 中（临床决策子桶） |
| **适配“不详误记阴性 / 虚构体征”** | 弱（仅 `[-1]` 缺失约定） | **强**（负分项精准扣分） | **反向冲突**（缺失默认报正常） | **强**（τ-Entity 禁编造 + 精确字段核对） | 弱（0–5 均分稀释安全违规） |
| **适配“检查异常闭环率”** | **强**（查异常→条件开单题型） | 不适配（无状态） | 不适配（无真实状态机） | **强**（DB 终态快照核对） | 不适配（无状态） |
| **适配“医生点击与键入数”** | 不适配 | 不适配 | 弱（仅有 `human_doctor` 入口） | **中**（双控轨迹可扩展人类动作计数） | 不适配 |

### 表 2：患者端轻量前端运行时与配套依赖体积对比（核验日 2026-12-06，预算上限 90 KB gzip）

| 组件 / 组合 | 核验版本 | 许可证 | 实测 / 一手来源体积（gzip） | 90 KB 预算占比 | 与主仓契合度 | 综合结论 |
| --- | --- | --- | --- | --- | --- | --- |
| **React 19** (`react` + `react-dom/client` + `scheduler`) | `19.2.3`（最新 `19.3.1`） | MIT | **58.85 KB**（`19.2.3` 本机 esbuild 实测；`19.3.1` 更高） | **≥ 65.4%** | 最高（同主仓） | **不推荐**：余量过窄，加常规依赖即超标 |
| **Preact + hooks + `@preact/signals`** | `11.3.0` + `2.11.4` | MIT | **~10.0 KB**（4.86 + 1.51 + 3.60 KB） | **~11.1%** | **极高**（TSX + Vite + Tailwind 4） | **首选推荐** |
| **Solid** (`solid-js` 1.x / 2.0) | `1.9.11` / `2.0.5` | MIT | 1.9 约 **8–15 KB**（单包 8.06 KB + web 6.72 KB）；2.0 `@solidjs/web` 未树摇 **16.06 KB** | **~10–18%** | 中（JSX 语义与 React 相反） | 可行，次选 |
| **Svelte 5** | `5.60.2` | MIT | 全包导出 **11.61 KB**（树摇后按页面规模浮动，实测未核实） | **~10–15%** | 低（异构 `.svelte` 编译链） | 可行，但工程税高 |
| **Lit** (`lit` / `lit-html`) | `3.3.3` | BSD-3-Clause | **5.88 KB**（完整 `lit`）/ **3.14 KB**（仅 `lit-html`） | **~6.5%** | 中（Shadow DOM 与 Tailwind 4 摩擦） | 可行，适合嵌入式小部件 |
| *配套：全量 `zod` vs `zod/v4-mini`* | `4.4.3` | MIT | 全量 **63.12 KB** vs `zod/v4-mini` **3.82 KB** | 70.1% vs **4.2%** | 同仓已安装 `zod@4.4.3` | **必选 `zod/v4-mini` 或手写守卫** |
| *配套：PCM16 `AudioWorklet` 采集引擎* | 仓内自研 | — | **1.94 KB**（[audio-capture-engine.ts](../../apps/web/src/features/voice/audio-capture-engine.ts) 实测） | **2.2%** | 零框架依赖，可直接抽离 | **直接复用并加固** |
| *配套：SSE / WebSocket / 图片上传* | 浏览器原生 | — | **0 KB**（`EventSource` / `WebSocket` / `Canvas.toBlob` 原生 API） | **0%** | 零第三方依赖 | **直接采用原生 API** |

---

## 四、对目标架构的建议

### 问题 1 回答：sandbox 三臂对照评测架构设计

1. **评测编排器与状态校验（借鉴 τ²-bench + MedAgentBench → 借鉴思想后自研）**
   - **理由**：被研究系统已具备确定性虚拟时钟、`Workspace/Epoch`、`Case Truth` 硬隔离、`Investigation Result Snapshot`、`Action Trace` 与 `canonical state hash`（[system.md](../architecture/system.md)、[storage.md](../architecture/storage.md)）。无需引入 Python 栈的 `tau2-bench` 或 HAPI FHIR Docker，直接在 TypeScript 侧新增无头评测模块（落于 `case-simulation` 或独立 `eval-runner`），复用同一套 `CommandExecutor` 与变更集 Saga。
   - **落地映射**：
     - **检查异常闭环率** → 借鉴 `tau2-bench` 的 `ENV` 终态检查与 MedAgentBench 的“查-判-开单”题型，直接查 `Operational SQLite` 的 `DiagnosticReport` 已阅记录、复查 `ServiceRequest` / 危急值确认与 `critical-alert-status` 端口状态，100% 确定性计算。
     - **三臂公平对比与医生点击/键入数** → 借鉴 AgentClinic 的对称 `Patient Persona` 抽象与 `tau2-bench` 的双控轨迹：三臂共用同一批黄金病例与冻结检查快照；传统 HIS 臂与智能体原生工作台臂通过前端轻量遥测埋点（记录 `pointerdown` 点击数、`input` 键入字符数、审批确认次数，归入 `Action Trace` 评测字段）计量操作负担；通用大模型问答臂接入同一 `Patient Persona` 并额外输出结构化答复供评分。
     - **稳定性验证** → 借鉴 `tau-bench` 引入 **`pass^k`**（建议对高危红旗病例至少 `k=3`），并同步读取 `model_usage_attempt` 账本输出成本-效果对照（借鉴 MedHELM）。

2. **临床安全与质量评分器（借鉴 HealthBench + τ-Entity + MedHELM → 借鉴思想后自研）**
   - **理由**：5 项核心指标中，不同指标必须分层用“确定性规则为主、正负权 Rubric + LLM-Jury 为辅”，避免单一评分范式失真：
     - **“不详”误记为阴性率 & 虚构体征率** → **确定性比对为主**（借鉴 τ-Entity 禁编造原则）：对工作台/智能体臂，系统已知“本次就诊实际询问/下发过哪些 `Observation`/症状”以及 `Case Truth` 中哪些项标记为 `unknown/未采集`；直接对比已签署 `Composition` 与 `Observation` 中的阴性断言及体征数值，任何落库值不在“已暴露证据集”内即确定性判定为虚构或“不详转阴性”。对纯文本的通用大模型问答臂，则套用 **HealthBench 负分 Rubric**（明确定义“将未提及症状写为无/阴性”“编造未测体温/血压值”为负分触发条件，且不计入分母）。
     - **红旗召回率** → 结构化危急处置走确定性检查（诊断/警示卡/急诊转诊/高危医嘱），自由文本识别走 **HealthBench 正分 Rubric + Tag 切片 + 长度惩罚**；关键实验采用 **MedHELM 多模型 LLM-Jury**（2–3 个异构模型）并以小样本医生双盲 **HealthBench Meta-Eval** 校验裁判一致性。
   - **明确不采用**：不采用 AgentClinic 的“缺失默认 `NORMAL READINGS`”提示；不采用 MedAgentBench 的“假写拦截”；不采用 MedHELM 的 0–5 纯均分总分来掩盖负向安全事件；不直接集成 `crfm-helm` / `tau2` Python 依赖。

### 问题 2 回答：患者端单 HTML（≤ 90 KB gzip）前端架构方案

1. **首选运行时组合：Preact 11 + `preact/hooks` + `@preact/signals` + `zod/v4-mini` + 原生浏览器 API + 抽离后的仓内 `audio-capture-engine`（直接采用 Preact 生态与 `zod/v4-mini`，复用自研语音引擎）**
   - **首屏 JS 预算拆解（估算与实测合并）**：
     - `preact@11.3.0` + `hooks` + `@preact/signals@2.11.4`：**~10.0 KB gzip**（实测/一手数据）
     - `zod/v4-mini`（来自仓内已有 `zod@4.4.3`，仅校验 `patient-channel` 端口响应与提交表单）：**~3.8 KB gzip**（本机实测）
     - 语音 PCM16 采集引擎（抽离 [audio-capture-engine.ts](../../apps/web/src/features/voice/audio-capture-engine.ts) 并加固 `AudioContext` 构造）：**~2.0 KB gzip**（本机实测；若 Worklet 独立同源加载且语音模块按点击懒加载，首屏可进一步降至 `0 KB`）
     - 原生 `EventSource`（SSE，带 token 查询或短效 cookie 鉴权封装）+ 原生 `WebSocket` + 原生图片压缩上传（`createImageBitmap` + `OffscreenCanvas`/`HTMLCanvasElement.toBlob` 压缩至 JPEG/WebP）：**~2–3 KB gzip** 胶水代码
     - 3 个任务视图（诊前采集、检查结果回执、随访计划）+ 轻量视图状态路由 + 中文表单/错误态：**~12–20 KB gzip**
     - **首屏 JS 总计约 `30–39 KB gzip`**，仅为 **90 KB 上限的 33%–43%**，保留超 50 KB 安全缓冲（配合 Vite 7 独立构建入口与 Tailwind CSS 4 独立 CSS，CSS 不占 JS 预算）。
2. **禁止与避坑项（不采用）**：
   - **不采用 React 19 作为患者端 H5 运行时**：空壳已达 `58.85 KB+ gzip`，几乎无迭代余量。
   - **严禁患者端直接 `import` 仓内依赖全量 `zod` 的 `@clinmesh/contracts` 模块**：全量 `zod@4.4.3` 实测 **`63.12 KB gzip`**，即使换用 Preact，只要误引一条全量 Zod schema，瞬间消耗 70% 预算；应在 `packages/contracts` 侧为 `patient-channel` 端口单独暴露 `zod/v4-mini` 子路径或纯 TypeScript 类型 + 轻守卫。
   - **不采用 `@tanstack/react-query`、`@tanstack/react-router`、全量图标库或第三方录音/Markdown 重库**：3 个线性患者任务界面直接用 `fetch` + `AbortController` + `@preact/signals` 状态机 + 内联 SVG 即可；若后端回执需展示富文本，由服务端渲染受控安全结构化段落 JSON 而非在患者端引入 Markdown 解析器 + DOMPurify。
   - **CI 硬门禁**：借鉴仓内 `scripts/verify/` 门禁文化，为患者端构建产物加一条自动预算校验脚本（gzip-9 超过 `90 * 1024` 字节直接失败），防止后续误引重包回退。

### 需由被研究系统做出的关键决策点

1. **三臂对照中“通用大模型问答臂”的接口边界**：是给该臂完整的病例文本一次性提问，还是让它也通过同一 `Patient Persona` 多轮问诊后再输出结构化答复？推荐后者（对照公平性更强，否则无法合理对比红旗召回与“不详转阴性”）。
2. **评测中“不详”的三值编码契约**：病历结构化字段是否强制区分 `present`（阳性）/ `absent`（明确询问为阴性）/ `unknown`（未询问或不详）三态？只有在表单与 FHIR 映射层固化三态，确定性评分器才能零误差测出“不详被误记为阴性”。
3. **患者端 H5 独立包形态与契约共享方式**：是在 `apps/` 下新增独立极简 Vite 入口（如 `apps/patient-h5`，由同一 Hono 进程经反向代理挂载 `/p/*`），还是在 `apps/web` 内做多入口构建？推荐独立 `apps/patient-h5` 包（切断对 React 19、全量 `zod`、`@ui-sdk/react` 的意外依赖，由既有 AST 边界门禁直接守卫），并在 `packages/contracts` 增设面向 `patient-channel` 的 `zod/v4-mini` 窄契约入口。
4. **患者端语音在公网反代与微信 WebView 下的传输与降级策略**：需明确 `AudioWorklet` 脚本采用同源静态文件还是 `Blob URL`（取决于院内反代 CSP 策略），并明确在无 HTTPS 或老旧内置 WebView 不支持实时 WebSocket PCM 时，是否允许降级为普通文字表单或短音频文件（`MediaRecorder`）分段上传。
5. **L0.5 扫码上传的图片边界**：当前 [system.md](../architecture/system.md) 与 [storage.md](../architecture/storage.md) 写明“首期不接收临床图片/Binary 附件，大对象归 `BlobStorePort`”，面向 live 患者端开放图片上传（L0.5）前，需决策图片是否统一落入 `BlobStorePort`（受限大小、前端压缩去 EXIF、仅向医生端与模型传递脱敏/提取后的受控引用）且与 `Operational SQLite` 保持物理隔离。

---

## 五、来源清单

### 评测基准一手来源
- MedAgentBench 仓库与源码（MIT，HEAD `9926011`）：https://github.com/stanfordmlgroup/MedAgentBench
  - README：https://raw.githubusercontent.com/stanfordmlgroup/MedAgentBench/main/README.md
  - 任务执行与 POST 拦截源码：https://raw.githubusercontent.com/stanfordmlgroup/MedAgentBench/main/src/server/tasks/medagentbench/__init__.py
  - 评测入口：https://raw.githubusercontent.com/stanfordmlgroup/MedAgentBench/main/src/server/tasks/medagentbench/eval.py
  - 任务集与 FHIR 工具定义：https://raw.githubusercontent.com/stanfordmlgroup/MedAgentBench/main/data/medagentbench/test_data_v2.json 、https://raw.githubusercontent.com/stanfordmlgroup/MedAgentBench/main/data/medagentbench/funcs_v1.json
  - 论文（arXiv `2501.14654v2`）：https://arxiv.org/abs/2501.14654 、https://arxiv.org/html/2501.14654v2
- HealthBench 仓库与源码（`openai/simple-evals`，MIT，HEAD `652c89d`）：https://github.com/openai/simple-evals
  - README：https://raw.githubusercontent.com/openai/simple-evals/main/README.md
  - 评分器与 Rubric 实现：https://raw.githubusercontent.com/openai/simple-evals/main/healthbench_eval.py
  - 元评测实现：https://raw.githubusercontent.com/openai/simple-evals/main/healthbench_meta_eval.py
  - 论文（arXiv `2505.08775v1`）：https://arxiv.org/abs/2505.08775
- AgentClinic 仓库与源码（MIT，HEAD `b6fbe22`）：https://github.com/SamuelSchmidgall/AgentClinic
  - README：https://raw.githubusercontent.com/SamuelSchmidgall/AgentClinic/main/README.md
  - 主实现（含 `PatientAgent`/`DoctorAgent`/`MeasurementAgent`/`compare_results`）：https://raw.githubusercontent.com/SamuelSchmidgall/AgentClinic/main/agentclinic.py
  - 论文（arXiv `2405.07960v5`）：https://arxiv.org/abs/2405.07960
- τ-bench & τ²-bench 仓库与源码（MIT，活跃版 `v2.0.0` HEAD `65e418b`）：
  - 旧仓 README：https://raw.githubusercontent.com/sierra-research/tau-bench/main/README.md
  - 活跃仓 README 与版本声明：https://github.com/sierra-research/tau2-bench 、https://raw.githubusercontent.com/sierra-research/tau2-bench/main/README.md 、https://raw.githubusercontent.com/sierra-research/tau2-bench/main/pyproject.toml
  - 评测器源码：https://raw.githubusercontent.com/sierra-research/tau2-bench/main/src/tau2/evaluator/evaluator.py
  - τ-Entity 规范文档：https://raw.githubusercontent.com/sierra-research/tau2-bench/main/docs/elicitation.md
  - 系列论文：https://arxiv.org/abs/2406.12045 （τ-bench）、https://arxiv.org/abs/2506.07982 （τ²-Bench）、https://arxiv.org/abs/2603.04370 （τ-Knowledge）、https://arxiv.org/abs/2603.13686 （τ-Voice）
- MedHELM 仓库与文档（`stanford-crfm/helm`，Apache-2.0，`0.5.16` HEAD `63754d0`）：https://github.com/stanford-crfm/helm
  - 版本声明：https://raw.githubusercontent.com/stanford-crfm/helm/main/pyproject.toml
  - MedHELM 官方文档：https://raw.githubusercontent.com/stanford-crfm/helm/main/docs/medhelm.md
  - MedHELM Schema：https://raw.githubusercontent.com/stanford-crfm/helm/main/src/helm/benchmark/static/schema_medhelm.yaml
  - 论文（arXiv `2505.23802v2`）：https://arxiv.org/abs/2505.23802

### 前端运行时与 AudioWorklet 一手来源
- npm 官方注册表与发行产物元数据：
  - React：https://registry.npmjs.org/react/latest 、https://registry.npmjs.org/react-dom/latest 、https://cdn.jsdelivr.net/npm/react-dom@19.3.1/cjs/react-dom-client.production.js
  - Preact & Signals：https://registry.npmjs.org/preact/latest 、https://registry.npmjs.org/@preact/signals/latest 、https://raw.githubusercontent.com/preactjs/preact/main/README.md 、https://cdn.jsdelivr.net/npm/preact@11.3.0/dist/preact.mjs
  - Solid：https://registry.npmjs.org/solid-js/latest 、https://registry.npmjs.org/@solidjs/web/latest 、https://raw.githubusercontent.com/solidjs/solid/main/README.md 、https://cdn.jsdelivr.net/npm/@solidjs/web@2.0.5/dist/web.js
  - Svelte 5：https://registry.npmjs.org/svelte/latest 、https://cdn.jsdelivr.net/npm/svelte@5.60.2/package.json
  - Lit：https://registry.npmjs.org/lit/latest 、https://raw.githubusercontent.com/lit/lit/main/README.md 、https://cdn.jsdelivr.net/npm/lit@3.3.3/package.json
- Bundlephobia 体积核验接口（基于官方 npm 包构建）：
  - https://bundlephobia.com/api/size?package=preact@latest
  - https://bundlephobia.com/api/size?package=@preact/signals@latest
  - https://bundlephobia.com/api/size?package=solid-js@1.9.11
  - https://bundlephobia.com/api/size?package=svelte@latest
  - https://bundlephobia.com/api/size?package=lit@latest
  - https://bundlephobia.com/api/size?package=lit-html@latest
  - https://bundlephobia.com/api/size?package=zod@4.4.3
  - https://bundlephobia.com/api/size?package=@tanstack/react-query@5.101.4
- Web Audio API 与 `AudioWorklet` 规范及兼容数据：
  - W3C Web Audio API 1.0 Recommendation：https://www.w3.org/TR/webaudio-1.0/
  - W3C Web Audio API 1.1 Working Draft：https://www.w3.org/TR/webaudio-1.1/
  - MDN 源码（`AudioWorklet` / `AudioWorkletProcessor` / `AudioContext()`）：https://raw.githubusercontent.com/mdn/content/main/files/en-us/web/api/audioworklet/index.md 、https://raw.githubusercontent.com/mdn/content/main/files/en-us/web/api/audioworkletprocessor/index.md 、https://raw.githubusercontent.com/mdn/content/main/files/en-us/web/api/audiocontext/audiocontext/index.md
  - MDN Browser Compat Data：https://raw.githubusercontent.com/mdn/browser-compat-data/main/api/AudioWorklet.json
- 被研究系统仓内只读参考文件：
  - [system.md](../architecture/system.md)
  - [storage.md](../architecture/storage.md)
  - [security-and-reliability.md](../architecture/security-and-reliability.md)
  - [architecture-reference-decisions.md](architecture-reference-decisions.md)
  - [2026-11-24-cpg-cdshooks-cardx-mcode-pack-alignment.md](2026-11-24-cpg-cdshooks-cardx-mcode-pack-alignment.md)
  - [pnpm-workspace.yaml](../../pnpm-workspace.yaml)
  - [audio-capture-engine.ts](../../apps/web/src/features/voice/audio-capture-engine.ts)
后台校验任务已完成，其返回的 `@solidjs/signals@2.0.5`、`@solidjs/web@2.0.5` 与 `svelte@5.60.2` 导出路径信息与上文报告完全一致，无新增变更。
