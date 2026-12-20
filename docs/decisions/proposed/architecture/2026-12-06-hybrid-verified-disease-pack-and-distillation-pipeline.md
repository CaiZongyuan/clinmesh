# Agent Note: 编译期可插拔临床算子注册表（ClinicalOperatorRegistry）、纯数据专病包演进与双管线资料萃取架构

Status: proposed

## Problem

在扩展跨专病深度能力（如冠心病血脂跨期达标、糖肾多时点指标斜率、甲状腺结节跨期超声比对）以及将医院非结构化诊疗手册和患者外院单据接入系统时，现行设计存在三项核心瓶颈：

1. **平台算子注册表封闭导致单病种字段泄漏或表达受限**：现行 `PLATFORM_FORMULA_REGISTRY` 仅硬编码 6 个心肾公式，导致冠心病随访血脂比对（`followUpLdlSummary`）被迫写死进 `@clinmesh/contracts` 通用运行时结构（注：`clinical-scores.ts` 中的 `killipClass` 属 `grace-acs@1` 平台公式合法输入，予以保留）；同时 `core/disease-pack.ts` 对普通字符串用 `/=>/` 正则扫描脚本会误伤常规医学表达。而若改为在 `disease-packs/*` 数据目录直接放置未打包 `.ts` 脚本，则会击穿 Vite 构建、生产无 TS 加载器、静态边界门禁、`canonicalJsonHash` 指纹、`HospitalOverlay`“只收紧”可判定性及同进程运行安全六道防线。
2. **医院非结构化手册缺乏规模化制包工具链**：医院提供的数十页 PDF／Word 诊疗手册含大量二维三线表与流程图，纯手写 8 个 JSON 文件成本高昂，而普通文本切块会破坏表格行列语义。
3. **患者外院原始单据解析与身份防错配要求极严**：外院拍照单据存在异构单位、同名异人／误传家属单据及潜在文档内嵌提示注入风险，绝不能与离线手册萃取混用同一套宽松摘要逻辑。

### 与既有决策的演进及取代关系

- 延续并加固[纯数据专病包格式与受控运行时决策](../../implemented/architecture/2026-11-24-disease-pack-format-and-runtime.md)的“数据包纯 JSON 不含可执行脚本”原则，将复杂专科代码扩展收口至编译期 `ClinicalOperatorRegistry`；
- 复用并对齐[临床事实总账与本地源接入决策](../../implemented/architecture/2026-11-24-clinical-fact-ledger-and-local-ingestion.md)的多标识身份核验与 `local_ingestion_quarantine` 隔离区；
- 部分更新[标准化专病智能体平台目标架构提案](./2026-11-24-disease-specific-agent-platform.md)的公式／算子扩展槽、离线制包流水线与远期 `SpecialtyModelPort` 预留边界。

## Proposal

1. **「100% 纯 JSON 专病包 + 编译期可插拔 `ClinicalOperatorRegistry` + 预留 `SpecialtyModelPort`」架构**：
   - **数据包保持纯 JSON**：`apps/server/disease-packs/<pack-id>/` 继续仅存放声明式 JSON（增量支持可选 `care-protocols.json` 与 `operatorRefs` 参数配置），从通用 `DiseasePackRuntimeEntry` 剥离 `followUpLdlSummary` 改为泛化算子输出结构；修复文本字段 `/=>/` 误报且不放松脚本扩展名与注入拦截。
   - **编译期类型化算子注册表（先置于 `@clinmesh/core/clinical-operators` 遵守共享包双消费者原则）**：
     - 每个算子静态显式注册 `id@version`、输入事实类别、最大输入规模上限、参数 Zod Schema（区分安全阈值参数与本地化参数）、单调收紧校验器 `verifyTightening(baseParams, overlayParams)`（配性质测试）及无副作用确定性纯函数实现（静态边界门禁禁止算子目录使用 `Date.now`、`Math.random` 或任何 I/O，`asOf` 显式传入）；
     - 算子按概念编码参数化而不感知包 ID，病灶比对类算子输出 Schema 显式包含 `uncertain`（不确定）态，严禁无依据确认同一病灶；
     - 建立 `id@version → 实现源码哈希` 锁校验，CI 拦截“改算子实现未升版本号”的静默漂移，且历史已引用算子版本永不注销以保障 `asOf` 重放；
     - 部署方私有交付（Layer 3）通过编译期向运行时注入私有算子包扩展能力；开源构建遇到未注册私有算子引用时返回 `OPERATOR_NOT_REGISTERED` 并将该包优雅降级（复用 `startupDemotionReasons`），绝不拖垮整机启动。
   - **远期预留 `SpecialtyModelPort`**：针对 `PathJX` 病理辅助等外部专业模型仅作架构端口预留（不纳入当前 `Preview` MVP 必做范围）；未来启用须显式立项反转“DICOM／全切片像素不进入模型输入”的现行约束并履行独立合规审查。
2. **离线「医院手册与专病资料 → 专病包」四阶萃取流水线**：
   - **版面保真切片**：完整保留章节树、二维三线表行列关系、流程图分支与原件页码坐标解析受控源语料（私有手册隔离在受控／私有层）。
   - **中间规则表（IR）与三色分流**：先萃取「适用条件—建议动作—例外—逐字引文」中间表并对齐概念码；明确阈值转声明式 JSON，复杂多指标／跨期计算产出标准化**平台算子需求单**，模糊经验条款硬性拦截仅作右栏原文参考展示（严禁硬猜阈值）；自动反向生成正负例考题草稿，导出 1–2 页《科室临床规则与随访确认单》经科主任审签并通过考卷后锁版。
3. **在线「患者外院单据 → 事实总账」安全提取管线**：
   - 独立上游提取服务输出指标／病灶原值、原单位与原图 `bbox` 坐标，单据全文按不可信纯数据硬隔离防提示注入；提取以 PaddleOCR 确定性管线为主，Qwen-VL 只处理难件，调用时不开放任何工具并强制输出 schema；
   - **原图与坐标存储**：患者端上传前压缩并去除 EXIF；原图经既有 `BlobStorePort` 存入 `.data/blobs/`，签批后或超时按策略清理；SQLite 只存原图引用与 `bbox`，坐标统一为 0–1000 的归一化整数，屏蔽不同提取引擎的坐标格式差异；
   - **多维身份核验门禁（严禁仅凭姓名匹配）**：综合核对姓名、性别、出生日期／年龄、证件或病案号及报告机构日期——多维一致按真实来源机构与日期正常入账，关键身份项遮挡模糊入人工核对，性别／出生日期或证件冲突（含同名异人）直接入既有 `local_ingestion_quarantine` 物理拒入总账；
   - **确定性单位换算**：模型仅提取原面值与原单位，跨单位归一与衍生评分 100% 由平台确定性换算表执行。

## Alternatives considered

- **在专病包目录内放置裸 `.ts` 文件运行时动态加载**：无法兼容服务端打包产物与离仓安全约束，脱离 `tsconfig` 与边界门禁扫描，且破坏 `HospitalOverlay` 只收紧可判定性。
- **维持封闭的 6 个固定公式枚举**：每新增一个专科指标趋势或病灶对比场景都被迫污染通用核心契约。
- **仅凭患者姓名三桶分流外院单据**：原理上无法拦截同名异人错单（违反总账安全铁律）。

## Acceptance criteria

- `DiseasePackRuntimeEntry` 不再含单病种专有字段；新增算子若修改实现未升版本号则被锁校验拦截；引用未注册私有算子的包在开源环境被安全降级且不影响其他包与服务启动。
- 外院单据测试集覆盖“同名不同出生日期硬隔离入 `local_ingestion_quarantine`”、“异构单位确定性换算”与“跨期超声结节输出不确定态”。
- 落地转 `implemented` 时同步更新或交叉链接 `2026-11-24` 相关决策记录。

## Risks

- PDF 内嵌复杂跨页合并单元格表格或低清拍照流程图可能出现版面解析偏差，离线萃取必须保留原图页码对照并经人工确认单签收，禁止无人值守直发生产。
