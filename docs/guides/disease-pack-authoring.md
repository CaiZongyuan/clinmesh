# 专病包制作手册

本手册供开发 Agent 在可联网的开发环境中新增或修改 `apps/server/disease-packs/<pack-id>/` 下的专病包。交付物是一个只改包文件夹的 PR；包以 `draft` 随版本发布，医院内网由管理员核对制品考卷、正式安装后再按全院或科室启用。包格式与运行时合同见[临床决策支持与质控](../architecture/clinical-decision-support.md#纯数据专病包格式三层叠覆与受控运行时)，字段以 `packages/contracts/src/disease-pack.ts`、`disease-pack-declarations.ts`、`disease-pack-triggers.ts` 与 `knowledge-claims.ts` 中的 schema 为准。

## 边界

- **包与同步清单**：规则写不出来、数据看不见、指南不在锁定库或需要新目录项时，停下向人说明缺口，由人决定是否另开 Issue 改平台、目录或指南库。包 PR 中平台代码、目录与 `apps/server/src/modules/case-simulation/domain/` 保持零改动。
- **知识只到试用版**：主张与专题的 `status` 写 `auto-verified`、`reviewerId` 写 `null`，界面显示“试用版 · 未经医生检查，仅用于仿真”。`clinician-reviewed` 与 `published` 需要登记的临床审核人签发，属架构预留，不由开发 Agent 填写。
- **触发条件直接列编码**：概念映射只有 `approved` 并带审核人时才参与匹配，本流程不产出 `approved` 映射；触发条件、排查项与考卷事实直接写数据中会出现的全部编码，例如同一检验的 LOINC 与本院 WS/T 编码。用药事实以药物概念码（`urn:clinmesh:reference:drug-concept`）记录，同一药物在目录与合成病例中粒度可能不同（如 `CM-DRUG-ATORVASTATIN` 与 `CM-DRUG-ATORVASTATIN-20MG-ORAL-TABLET`），需全部列出。确需概念归并时停下问人。
- **床旁风险事实**：考卷通过 `examSuite.riskFactDeclarations` 声明项目、显示名、类型和可选枚举／单位，在病例 `riskFacts` 中写类型化答案与存在态；通用 `facts` 不接收 `bedside-questionnaire`，不通过自然语言、任意 JSON 或 SQL 传入风险值。考场物化为隔离的合成床旁记录，由真实总账和评分器消费，生产临床录入仍遵循原业务合同。
- 全部病例为合成数据；考卷零模型调用，不运行真实模型。

## 步骤

每步写明完成标准，达到后再进入下一步。标“人工确认”的步骤把材料交给人并等待明确答复。

### 1. 定范围（人工确认）

向人提出并确认：病种、包类型（`recognition` 识别包或 `full` 完整包）、`pack-id`（小写连字符）、`specialty`、适用人群与不适用人群。识别包只做非阻断的识别与转诊提示，完整包另含诊疗阶段、就绪任务、排雷清单与组套。

- `specialty` 不是固定枚举：沿用已有包的取值（如 `cardiology`、`endocrinology`），新科室用小写连字符英文科室名（如 `hematology`）。
- 不适用人群至少包括“已确诊本病”，否则确诊后仍会反复提示。
- 人群可先按指南目录拟定，第 2 步读完原文后在第 4 步一并修订。

完成标准：人确认了以上六项。

### 2. 查证据

1. 在锁定指南库清单 `data/manifests/guideline-release-manifest.json` 中按标题找指南来源，记下 `source.id` 与 `source.sha256`。
2. 运行 `pnpm guidelines:prepare`，原件落在 `.data/guidelines/<发布包 sha256>/originals/<来源 sha256>.pdf`，逐页阅读相关章节。新工作树的 `.data/` 为空且下载失败时，可从已准备好的工作区复制 `.data/guidelines/` 后重跑该命令，它会按锁文件核验。默认用途策略下锁定库正文不可检索，本地核对引用前按[免费指南全文同步](deployment.md#免费指南全文同步)设置 `CLINMESH_GUIDELINE_DEPLOYMENT_POLICY=internal-testing`。
3. 为每条拟写规则摘录证据：原文逐字片段、PDF 物理页码、`sourceId`、`sha256`。
   - 片段取自单个物理页，不跨页拼接；提取文本中英文缩写可能被插入空格，以原件为准。
   - 文本提取可用服务端已安装的 `pdfjs-dist`；流程图常为内嵌图片，需导出图片人工读图。

锁定库中没有所需指南时，先补来源再写包，补来源是对指南库的独立 Issue 与 PR：官方网站的免费指南登记到 `data/manifests/guideline-sources.json` 并用 `pnpm guidelines:sync` 下载核验；学会指南与付费期刊原件由人提供，按 `<sha256>.pdf` 放入原件目录并登记到 `local-guideline-sources.json`，用 `pnpm guidelines:local-sync` 核验（见[免费指南全文同步](deployment.md#免费指南全文同步)）。两类来源都要由维护者打进锁定发布包、出现在 `guideline-release-manifest.json` 后，包才能引用，因为医院部署只携带锁定发布包。

完成标准：每条拟写规则（触发、不适用人群、排查或建议检查、阈值）都有逐字原文片段与页码。

### 3. 核对数据看得见

规则只能读取[临床事实总账](../architecture/clinical-decision-support.md#只读按需的临床事实总账与受审计核实)中的结构化事实（`diagnosis`、`laboratory`、`examination`、`vital-sign`、`medication`、`procedure`、`bedside-questionnaire`）。逐条规则确认：

- **编码**：从已有包的 `data/triggers.json` 与 `data/exam-suite.json`、`apps/server/src/modules/case-simulation/domain/` 的合成病例中找同类事实的编码先例；诊断用 ICD-10，检验列出 LOINC 与本院编码。
- **只在病历文字里的信息**（如“既往无出血史”“无家族史”）：规则看不见，提示卡写成“请核实……”，不写成“已排除”。
- **编码先例要核对目录**：合成病例中的本院编码可能有误（如 [#678](https://github.com/CaiZongyuan/clinmesh/issues/678)），以本院目录的名称与单位为准；检验规则同时写 `unit`，避免同一编码下的错标数据误命中。
- **建议检查能否开立**：按[部署指南](deployment.md)准备 `.env` 与参考库后运行 `pnpm dev:server`，在仓库内用 `pnpm clinmesh <命令>` 调用 CLI，登录见 `apps/cli/skills/clinmesh-shared/SKILL.md`。用 `pnpm clinmesh operations list` 中的 `catalog.*` 与 `reference.*` 查本院目录与参考编码，搜索词至少 3 个字符（“PT”“凝血”等短词改用全称）。目录中没有的项目照常写编码，平台会在提示卡上显示不可开立原因并建议转诊。

完成标准：规则表中每个输入都标明了类别与编码，或标为“只能提醒核实”。

### 4. 确认证据与规则（人工确认）

把规则表交给人逐条确认：每条规则的条件、阈值与编码，对应的原文片段与页码，以及第 5 步要写的考卷病例清单（每例一句话写明病人特征与预期结果）。

完成标准：人逐条确认，或给出修改后再次确认。

### 5. 写包

专病包统一采用 v2 制品目录布局（目录与 `tar.gz` 归档形态完全一致）：顶层仅包含 `manifest.json`、`checksums.json`，数据段统一放在 `data/` 下（按段拆分：`triggers.json`、`stages.json`、`readiness.json`、`clinical.json`、`exam-suite.json`、`recognition-card.json`、`vocabulary.json`、`knowledge.json`、`pre-visit-questions.json`、`follow-up-protocols.json`、`summary-blocks.json`、`safety-declarations.json`），可选 `operators/*.js` 仅限已在 `manifest.operators` 中声明且核验 SHA-256 的预编译单文件算子，可选 `signature.json` 用于外部包签名（内置官方包不带私钥或签名文件）。包内严禁夹带院内叠覆文件（如 `hospital-overlay.json`、`overlay.json`）或未列于 `checksums.json` 的散落文件。

以最接近的已有包为模板：识别包的 `data/triggers.json`、`data/recognition-card.json`、`data/pre-visit-questions.json` 与 `data/exam-suite.json` 参照 `familial-hypercholesterolemia`，`data/knowledge.json` 参照 `t2dm-renal-care`（`familial-hypercholesterolemia` 没有 `data/knowledge.json`，其 `data/vocabulary.json` 含平台内置的 `approved` 映射，不要照抄）；完整包参照 `coronary-cad` 或 `t2dm-renal-care`。

- `manifest.json`：必须声明 `formatVersion: 2`、`id`、`version`（日期加修订号）、`publisher`、`signingKeyId`（仓内内置官方包填 `null`）、`platformVersionRange`（当前三份官方包为精确 `0.0.0`）、`terminologyDependencies`、`referenceDataDependencies`、`dependencies`、`packType`、`specialty`、`status`（新包写 `draft`）、`supportedTasks`、`titleEn`、`titleZh` 与 `operators`，并按需补充三类声明元数据：`applicability`（适用科室编码 `departmentCodes`、专病门诊号别编码 `specialtyClinicCodes` 与自动生效依据 `autoActivateOn` 下的确诊诊断前缀、已实施专科操作前缀、医院入组标识）、`relations`（与其他包的 `more-specific-than` 或 `composed-of` 关系，禁止指向自身或重复声明；纯鉴别关系不臆造此类关系）与 `exclusiveSlots`（声明本包提供的独占内容：`stages-and-pathway`、`order-sets`、`primary-follow-up-protocol`；其余内容一律视为可叠加）。整包身份由平台基于 `canonicalJson({ manifest, files })` 自动计算 `contentHash`，不再手填 `manifest.fingerprint`。
- `manifest.comparisons`（可选）：每项声明唯一 `id`、规范化 `itemCode`、展示 `labelZh` 和 `operatorRef: { id, version }`，引用本包已声明且 `outputKind: "comparison"` 的算子。算子仅比较平台已规范化的数值，不重复换算或推断单位；返回 `baseline` / `latest`（事实编号、测量时间、数值）、`itemCode`、共同 `unit` 与 `delta`，无足够时点返回 `unavailable`。宿主校验输出对应实际输入并附加包/版本/哈希及事实版本。展示只描述数值变化，不能用缺少当前主体依据的默认阈值判达标。
- `checksums.json`：按 `{ "files": [{ "path": "data/...", "sha256": "..." }] }` 登记 `data/*.json` 与已声明 `operators/*.js` 的精确相对路径及 UTF-8 原字节 SHA-256。修改任何数据文件后必须同步更新对应文件的 SHA-256：未列于 `checksums.json` 的散落文件、非法路径或越界脚本以 `PACK_ARCHIVE_REJECTED`（422）拒绝，已登记文件缺失或 SHA-256 不符以 `PACK_SIGNATURE_INVALID`（422）拒绝（完整格式与门禁口径见[临床决策支持与质控](../architecture/clinical-decision-support.md#纯数据专病包格式三层叠覆与受控运行时)）。
- `data/triggers.json`：触发与不适用人群条件写成 `fact` / `allOf` / `anyOf` / `not` / `sequence` 节点，`itemCodes` 列出第 3 步核对的全部编码；带 `withinDays` 时必须写 `timestampField`。每条触发规则须提供可索引的 `anchors`（精确编码或受控前缀），由规则确定性提取或显式声明；无法提取锚点的通配触发条件会被 schema 拒绝。数据段均按严格 schema 校验（拒绝未定义额外字段），医学自然语言文本中的 `=>`、`function(` 等写法不再触发字符串级代码误拦截。
- `data/pre-visit-questions.json`：声明面向患者的诊前追问问题（`id`、`conceptCode`、中性问句 `promptZh`、`quickOptions`、`visitKinds` 初诊/复诊适用范围与 `triggerAnchors`）。每条快捷选项映射到 `present | absent | unknown`，且必须包含两个独立的 `unknown` 选项：恰好一个 `unknownKind: "cannot-recall"`（文案明确表达“记不清”）与恰好一个 `unknownKind: "not-tested"`（文案明确表达“没查过”），禁止单选项合并、重复声明或挂在 `present` / `absent` 上；校验器强制拦截问句或快捷选项中出现的本包标题、识别卡病名及本包 `diagnosis` 领域词表节点（展示名与同义词，症状类词表节点允许使用）。
- `data/follow-up-protocols.json`：声明完整包的随访方案（`Care Protocol`），含 `id`、`version`、`titleZh`、适用阶段 `applicableStageIds`（无论包是否声明阶段均强制校验存在于 `data/stages.json`）、候选随访时点 `candidateTimepoints`（相对计划生效日的 `offsetDays`、前后允许窗口 `windowBeforeDays`/`windowAfterDays` 及按概念编码列出的 `symptom-question` / `measurement` / `medication-adherence` 采集项）、可选派生输入 `derivedInputs`（如由随访血肌酐 `2160-0` 经 `ckd-epi-2021` 派生 eGFR，其 `sourceCollectionConceptCodes` 须在时点采集项中出现）、宣教节点 `educationNodes`、异常分级规则 `abnormalityRules`（每条强制经 `inputSource` 绑定到具体 `collectionItemIds` 或 `derivedInputId` 并核对 `conceptCode` 一致，确定性阈值映射 `urgent-red-flag | same-day-manual | routine`，支持 `discontinuation-inquiry` 表达尚未停药的停药询问）、升级阈值 `escalationThresholds`、退出条件 `exitConditions`、必须面对面的时点 `mandatoryInPersonTimepointIds` 与转介条件 `referralConditions`。
- `data/summary-blocks.json`：声明门诊摘要积木（`Summary Block`），仅限三类——关键指标与评分（`key-metrics-and-scores`，列出输入概念或平台算子引用并强制声明缺失展示策略 `missingDisplayPolicy`）、多时点趋势（`multi-timepoint-trend`，含概念、时间窗 `windowDays` 与可选 `trendOperatorRef`）与跨期结构化病灶对照（`cross-period-lesion-comparison`，含 `lesionCategory` 与比对属性）。积木只描述临床态势，严格禁止声明建议动作或额外字段。
- `data/safety-declarations.json`：声明四类安全条目——禁忌（`contraindication`）、禁止动作（`forbidden-action`）、红线阈值（`red-line-threshold`）与数值目标（`numeric-target`）。每条必须携带结构化适用条件 `applicabilityCondition`、包内已有知识主张标识 `citationClaimId` 及与之逐项一致的引文锚点 `anchor`，严禁填写未经包内知识主张引证的临床数值。官方包首期在 `safety-declarations.json` 中只承载数值目标，既有质量收紧、红线与禁忌保留在原位置与原消费方，避免同一事实两处存放。
- `data/clinical.json`：可选 `actionContexts` 每项仅含平台已登记业务动作 `actionId` 与包上下文键 `contextKey`，禁止额外字段和重复声明。专科风险标签使用 `timing: "action"` 并携带同包已声明的完整 `actionContext`，不能同时声明医嘱草稿药理类别；生命周期标签沿用平台时点。新专科上下文只扩展包数据，业务动作、路由、质控 gate 与写权限仍由平台登记和执行；包启停不能关闭平台硬拦截。
- `data/recognition-card.json`（识别包）：`suggestedWorkupItems` 每项写明 `purposeZh`，文案区分“规则已看到的事实”与“请医生核实的事项”。
- `data/knowledge.json`：在 `knowledgeSnapshots` 中写专题与原子主张，`anchor` 与 `references` 填第 2 步的 `sourceId`、`sha256`、`page`、逐字片段与 `locator`（如 `PDF 物理第 9 页`），状态按“边界”一节。`effectiveFrom` 不得晚于运行环境的当前（仿真）时间，否则知识在此之前不生效。
- `data/exam-suite.json`：每例在包内写 `patient` 与自含合成 `facts`（`encounterSlot`、`ageDays`、编码、数值与单位），省略 `sourceCaseId`；该编号在制品考卷中仅是来源注记，仓库检查才校验它是否属于固化十例。床旁取值使用同节的 `examSuite.riskFactDeclarations` 与病例 `riskFacts`，见下方类型化风险事实说明。至少覆盖正例、反例、不适用人群与一个混杂陷阱；至少一个正例写 `expectedKnowledgeClaimValid: true`，让考卷核验知识引用；`passThreshold` 写 `1`。有算子时，逐例写 `operatorChecks: [{ operatorId, operatorVersion, params?, expected }]`，`expected` 为完整 `PlatformOperatorResult`，也可明确声明 `unavailable/insufficient-input`。每个声明算子至少被一例覆盖；同名同版本的 `formulaRefs` 不会替代包内代码，代码抛错即失败；`operator-failed` 不能作为预期通过结果。事实先进入隔离库及真实总账，再由宿主过滤后交给沙箱；目前不能物化的事实类别会明确失败，不能靠遗漏输入通过。
- `operators/*.js`（可选算子模块）：每个算子为脚本形态的单文件模块，在全局定义 `evaluate(inputJson)`（如 `function evaluate(inputJson) { ... }`），接收宿主经严格输入 schema 校验后传入的 `PlatformOperatorInput` JSON 字符串（含 `asOf`、已按白名单过滤的 `facts`、合并校验后的 `params` 及可选 `subject: { ageYears, sex }`），并返回符合声明 `outputKind` 的 `PlatformOperatorResult` JSON 字符串（输入不足以计算时自行返回 `{"kind":"unavailable","reason":"insufficient-input"}`）。算子每次调用运行于全新隔离的 QuickJS-WASM 实例、调用后即销毁，不共享全局状态且必须确定性输出；实例已裁剪 `Date`、`performance`、`Promise`、`Proxy`、`WeakRef`、`eval`、`Function`、`Math.random` 与 `queueMicrotask`，且不注入任何文件、网络、数据库或日志宿主函数。单次调用限额为内存 16 MiB、栈 256 KiB、输入 JSON 上限 1 MiB、确定性指令预算（100 次中断回调）与只累计包源码冷编译及客体执行的 50 ms 本线程 CPU 预算，两段共用剩余额度，宿主实例装载、加固及销毁不计入 CPU 预算；独立 1000 ms 墙钟看门狗覆盖实例准备，仅在编译／执行中断回调中检查（输出不设独立字节上限，由 16 MiB 内存与严格结果 schema 共同约束）。确定性失败（编译失败、缺入口、超出指令预算、内存或栈超限、抛错、输出不合结构或锁校验失败）使该次调用返回 `unavailable`（`operator-failed`）并在进程内禁用该包版本上的该算子、标记包降级；CPU 预算超限（`cpu-budget-exceeded`）与独立墙钟看门狗超时（`wall-clock-timeout`）均作为耗时故障，只有真正连续 3 次时禁用（中间任意成功或 `input-too-large` 等非超时调用均清零计数）；单次输入 JSON 超过 1 MiB（`input-too-large`）只拒绝当次调用返回 `unavailable`（`operator-failed`），不禁用算子也不标记包降级。同一 `id@version` 永久绑定唯一实现 SHA-256，修改算子实现必须递增 `version` 并同步更新 `manifest.json` 与 `checksums.json`，随后使用 `pnpm disease-pack:check <pack-id> --update-operator-lock` 将新版本追加登记至 `data/manifests/disease-pack-operators.lock.json`（不依赖 `.git`，历史锁记录永不修改或删除；门禁合同见[临床决策支持与质控](../architecture/clinical-decision-support.md#纯数据专病包格式三层叠覆与受控运行时)）。

## 类型化考卷风险事实

`examSuite.riskFactDeclarations` 按 `code` 声明项目，每项含 `display` 和 `valueType`：`boolean`、`number`、`enum` 或 `text`。`enum` 必须给出非空且不重复的 `options`，只有 `number` 可声明 `unit`；其他类型禁止携带枚举或单位字段。项目码先按床旁事实合同归一（含已有别名），再做声明匹配及重复校验；同一规范项目不得重复声明，新增专科项目无需修改通用考卷 schema。声明仅定义合成考卷输入，不创建生产临床写能力，也不改变既有评分公式的临床适用范围。

病例 `riskFacts` 每项必须有已声明的 `code`、`presence` 和标量 `value`，可带 `encounterSlot`（`first` 前次就诊，`then` 当前就诊，默认 `then`）、`ageDays`（相对判断时点向前的整日数）及与声明精确一致的数值单位。省略 `ageDays` 时，当前就诊取判断时点，前次就诊取判断时点前五天；显式 `ageDays` 决定事实时点，不改变就诊归属。考场为前后就诊分别关联对应类型的业务主体及临床请求上下文，床旁答案和原风险评分记录共用该主体编号，FHIR 观察与总账保留实际 Encounter 引用；前次答案不会作为当前就诊的风险录入值。同一项目在同一就诊时点不得重复，允许跨就诊或跨时点重复。取值必须匹配声明类型与枚举；布尔 `true` 对应 `present`、`false` 对应 `absent`。枚举和数值的存在态按项目含义显式填写，例如原出血史 `negative` 为 `absent`，次数 0 的临床含义由所属项目确定。

`unknown`（已问但答不清）与 `not-asked`（未问／显式缺值）均必须写 `value: null`，不能写成 `absent`，也不参与评分或阴性触发。未提供的项目不被自动补成阴性；`present` 与 `absent` 必须携带明确标量。未知项目、错误类型、非法枚举、缺失或不匹配单位、额外字段及旧 `riskAssessment` 对象均在包 schema 校验阶段拒绝（`PACK_SCHEMA_INVALID`）；考卷不执行自带 SQL。记录保留声明显示名、原类型、单位、四态、床旁来源与就诊／时间，临床模块自有映射负责把原有风险概念接回现有评分器。

```json
{
  "riskFactDeclarations": [
    { "code": "synthetic-mobility-score", "display": "合成活动评分", "valueType": "number", "unit": "point" }
  ],
  "cases": [{
    "caseId": "synthetic-risk-example",
    "titleZh": "纯合成类型化风险事实示例",
    "expectedActive": false,
    "riskFacts": [{ "code": "synthetic-mobility-score", "presence": "present", "value": 3, "unit": "point", "encounterSlot": "first", "ageDays": 2 }]
  }],
  "passThreshold": 1
}
```

## 声明读取端口

下游模块（随访计划、诊前追问、门诊摘要积木及后续选包与仲裁）禁止直接读取注册服务内部状态，必须统一通过 `clinical-evidence` 提供的只读端口 `DiseasePackDeclarationReadPort`（端口令牌 `DISEASE_PACK_DECLARATION_READ_PORT`）消费包声明：

- `getDeclaration(packId, version)`：按包 ID 与精确版本返回深度冻结的不可变 `DiseasePackDeclaration` 快照（含清单、动作上下文、诊前追问、随访方案、摘要积木、安全声明与 `contentHash`）；版本不存在返回 `undefined`。
- `listEnabledDeclarations(context, scope)`：返回指定范围（全院 `hospital` 或科室 `department`）下当前已启用生效包的不可变声明列表（科室记录含明确停用优先于全院，无科室记录才继承；只列出成功安装且已启用的精确版本）。
- `findTriggerCandidates({ context, scope, conceptCodes, chiefComplaintText, ledger?, asOf? })`：按概念、编码前缀或主诉召回已启用包，返回经严格 schema 校验、深度冻结的包 ID、版本、`contentHash`、锚点命中 `matchedTriggerIds`、召回出处 `basis` 和独立的 `evaluation`。只传代码或主诉时为 `candidate-only`，不能据此建立入组或采用；传入受信总账快照后，只精评命中包，复用既有正则、否定、数值／单位、时序和不适用规则，返回 `applicable`、`not-triggered` 或 `inapplicable`，以及主体、命中规则说明和事实版本。`asOf` 默认取总账判断时点，显式提供时必须与总账一致；没有总账时由运行时业务时钟提供，独立创建端口可注入时钟或显式传入 `asOf`，未注入时使用当前时间。主诉严格只匹配制品自身 `synonyms`，保留 ASCII 词边界，不匹配展示名或医院同义词；代码沿用核心规范码及概念祖先匹配，医院映射仅使用判断时点已批准生效的 exact 关系，召回与精评共用其双向传递等价码。当前事实沿用总账最终资格，不因医生核实放行后保留的质量标记再次拒绝；仅因过期不可评分的历史事实保留原资格，由显式 `requireEligible: false` 的节点判断。未知、未问、被取代、撤回、医生拒绝、其他未放行质量问题及未采信外院资料不参与精评，命中锚点仍不等于适用或采用。索引的范围／版本隔离及失效合同见[候选查询合同](../architecture/clinical-decision-support.md#确定性候选索引与纯查询)。全路径零模型调用、零数据库写入。

完成标准：第 4 步确认的每条规则与每个考卷病例都已落到 v2 布局文件中，且 `checksums.json` 已同步更新。

### 6. 校验

```sh
pnpm disease-pack:check <pack-id>
git status -s
git diff --stat <PR 基线分支>...HEAD
```

制品校验可直接使用构建后的离线入口：

```sh
node apps/server/dist/disease-pack-exam.js <v2目录或tar.gz> 2026-12-10T08:00:00Z
```

该入口不依赖源码、Git、十例基线或病例原文，实际运行候选版本的全部自含考卷、声明算子及公共陷阱；报告用 `artifacts`、`contentHash`、`gateVersion`、`generatedAt` 绑定证据。`checks` 中仓库审计、官方锁与冻结回归为 `not-run`，冻结差异与既有包回归结论为 `null`。管理员查询可传 `--pack-id`、`--pack-version`、`--pack-dir` 与 `--as-of`，不安装或启用包。缺少必需考场能力、未声明算子预期或算子运行失败均不能放行。住院案例需要 `expectedScoreFormulaIds` 时，当前考场会返回 `EXAM_SCORER_UNAVAILABLE`；声明 `triageVitals` 时，因尚不能为住院主体物化而返回 `EXAM_HARNESS_UNAVAILABLE`；类型化 `riskFacts` 同时支持门诊与住院，经真实总账交给算子。其他案例通过不能抵消能力缺失，即使算子预期为 `insufficient-input` 也不能放行。

`pnpm disease-pack:check <pack-id>` 是独立仓库入口：校验 v2 目录和逐文件 SHA-256、草稿状态、锁定指南引用与只追加官方算子锁（支持 `--update-operator-lock`），实际执行全部包考卷、公共陷阱、源码包 ID 扫描与十例冻结比较。缺源码、缺基线运行能力或出现差异均阻断；它不依赖 `.git`，但需要完整源码和基线，不能用制品报告代替。按输出中的 `problems`、`failedCases` 与 `migrationDiffDetails` 修改包，失败原因指向规则本身时回到第 4 步与人确认。

资料依赖通过实际发行版或 sourceId 声明；显式 `optional: true` 的缺失项写入 `compatibility.missingOptionalDependencies`，未标可选的缺失仍拒绝安装。保留缺省字段缺失，不向历史签名载荷补默认值；最小种子只声明它自己的发行标识，全量目录另行记录。

专病包基线快照以包 ID 登记 v2 `contentHash`，`platformVersion` 必须与 `apps/server/package.json` 的 `version` 一致。检查命令按包 ID 判断是否新增，测试用 v2 加载器核对快照中的内容哈希。平台维护者在平台发版、批准将新包纳入基线或刷新已登记包的内容时更新快照。加包 PR 只提交包目录。见[专病包基线快照](../../data/manifests/disease-pack-baseline.json)。

批准修改官方清单并升版后，使用现有检查入口的显式刷新模式，先实际执行静态/算子锁检查、制品考卷和十例生成器，再写出包内容哈希及受影响的冻结基线；不手填哈希、不删减安全断言：

```sh
pnpm_config_verify_deps_before_run=error pnpm disease-pack:check --refresh-baselines
```

该命令属于重验证，受本机编排约束时需经全局 heavy.sh 串行运行。指南锚点仍按下述原文库命令独立核验生成。

官方包的知识锚点清单绑定整个制品的 `contentHash`。修改已登记的官方包或锁定指南来源后，在最新基线上运行以下命令。并行 PR 涉及同一清单时，后合入的一方在换基后重算并提交 `data/manifests/guideline-anchor-fingerprints.json`。

```sh
pnpm_config_verify_deps_before_run=error pnpm --filter @clinmesh/server guidelines:anchors --database '<指南库路径>'
pnpm_config_verify_deps_before_run=error pnpm --filter @clinmesh/server guidelines:anchors --check
```

`<指南库路径>` 使用第 2 步准备的 SQLite 原文库，例如 `.data/clinmesh-guidelines.sqlite`。重算会逐条核验原文并在全部通过后写出清单。`--check` 可离线运行，输出不一致的包、主张或专题及差异字段。

`<PR 基线分支>` 通常是 `origin/main`；基于未合并分支开包时用该分支。新建目录提交前不出现在 `git diff` 中，用 `git status -s` 确认。

完成标准：命令退出码为 0，新包 `passRate` 为 1，已有包全部通过，冻结基线差异为 0；`git status -s` 与 `git diff --stat` 只列出包文件夹及需要同步的指纹清单。

### 7. 提 PR（人工确认）

按[Agent 工程开发](../engineering/agent-development.md)在独立分支提草稿 PR，正文附第 4 步确认的规则表（含原文片段与页码）与第 6 步的检查摘要，交人审查。

完成标准：草稿 PR 已创建，CI 通过。

## 正式安装

将离线构建/签名后的归档编码到仅含 `archiveBase64` 的 JSON 文件，由人类管理员通过 `clinmesh admin disease-packs install --input @pack-install.json --idempotency-key <key> --yes` 安装；通过后可用 `clinmesh admin disease-packs versions list --pack-id <pack-id>` 查询原清单、签名、兼容、成功制品考卷、算子锁及内容寻址引用。安装只登记不可变版本，不启用，也不覆盖当前生效版本；新内容必须升包版本，改变算子实现必须升算子版本，所有历史版本及字节保留。`live` 必须有当前受信签名，`sandbox` 的未签名开发包必须无签名且 `signingKeyId=null`；已签名包在两个世界都不能降级。输入、兼容依赖、错误恢复与数据库/文件备份的完整边界见[部署指南](deployment.md#专病包制品安装与备份)与管理员 Skill。制品考卷通过不代替正式安装结果。

## 离线作者构建、签名与校验

作者目录沿用 v2 布局。清单 `operators[].entryFile` 指向最终 `operators/*.js`、`*.mjs` 或 `*.cjs`，对应源码可为同名 `.ts` 或清单声明的 JavaScript 文件（两者只能存在一个）；每个文件在顶层声明 `function evaluate(inputJson)`，可使用 TypeScript 类型。三种目标扩展名均按全局脚本转译，保留清单声明的路径。编译器只做离线单文件转译，不执行作者代码，不读取项目编译配置，不解析导入、导出或第三方依赖；包内界面、路由、表、写能力或未声明脚本仍由统一严格 schema 和安全读取器拒绝。构建自动生成算子 SHA-256、文件校验清单、规范化内容哈希及 `tar.gz`，复用 4 MiB / 32 MiB / 512 文件 / 16 MiB 全部上限。源码与生成归档分开放置，输出路径须尚不存在。

外部发布者签名前在清单中填写 `publisher` 与 `signingKeyId`；公钥信任配置按[部署指南](deployment.md#专病包受信发布者配置)准备。以下命令在已安装开发依赖的离线作者环境运行，路径使用绝对路径，私钥文件保存在仓库外：

```sh
pnpm_config_verify_deps_before_run=error pnpm disease-pack:author build --input /author/candidate --output /author/release/unsigned.tar.gz
pnpm_config_verify_deps_before_run=error pnpm disease-pack:author sign --input /author/release/unsigned.tar.gz --output /author/release/signed.tar.gz --private-key-file /offline-keys/publisher.pk8.pem
pnpm_config_verify_deps_before_run=error pnpm disease-pack:author verify --input /author/release/signed.tar.gz --trust-file /deployment/public-keys.json
pnpm_config_verify_deps_before_run=error pnpm disease-pack:author exam --input /author/release/signed.tar.gz --trust-file /deployment/public-keys.json --as-of 2026-12-10T08:00:00Z
```

签名命令只读取离线 Ed25519 私钥，私钥不写入归档、配置、报告或错误。签名载荷仍是既有规范化 `{ manifest, files: [{ path, sha256 }] }`，历史未声明的可选字段保持缺失；签名文件本身不参与内容哈希。`verify` 与 `exam` 逐字节重新校验制品并使用与服务端相同的只读验签器，密钥编号须与清单一致，签名必须为规范 Base64 的 64 字节 Ed25519 值。轮换密钥按发布者与编号联合选择。签名不符返回 `PACK_SIGNATURE_INVALID`，不受信签名返回 `PACK_PUBLISHER_UNTRUSTED`，不能降级为未签名；没有签名文件时明确报告 `dev-unsigned`，不能解释为受信。`exam` 在验签后调用同一无源码制品考卷及真实沙箱，未签名开发包须明确声明 `signingKeyId=null`；已声明密钥的构建结果应先签名，再带对应公钥配置运行考卷。独立生产考卷入口从服务端受信发布者环境配置读取公钥。报告保留逐例结果与零模型调用。

所有命令输出一份 JSON 结构化报告，成功退出 `0`，构建、签名、验签或考卷失败退出 `1`；错误含稳定 `error.code`，不输出底层密钥或文件错误原文。参数、文件 I/O 或私钥格式错误为 `PACK_AUTHOR_COMMAND_FAILED`；配置错误为 `PACK_TRUST_CONFIG_INVALID`。这些命令不登记版本或启用包，制品考卷通过也不代表安装成功。作者编译、签名与仓库源码审计不进入服务端生产运行时，生产仅携带只读验签和制品考卷组件。

## sandbox 开发目录显式重载

开发者先用离线作者命令构建并校验制品，再将归档解到已登记的独立 v2 目录；源码和私钥保存在该目录之外。部署方在启动开发服务前登记只读环境配置，例如：

```sh
CLINMESH_DISEASE_PACK_DEV_DIRECTORIES='{"root":"/author/reload","directories":{"candidate":"candidate"}}'
```

`root` 相对服务启动目录解析，各键映射到根内的规范相对目录。启动开发服务前先创建根目录；仅在库内与运行装配同为 `sandbox`、实际开发模式且已登记目录能力时，服务启动会固定根目录的真实路径，不读取包文件。每次取新快照前重新解析根，若上级链接等变化使真实路径与启动时不同，读取制品前返回 `422 PACK_ARCHIVE_REJECTED`。根本身及其下各级禁止链接。客户端仅提交 `directoryKey`，不能提交路径、URL、世界、模式、公钥或信任等级。生产构建即使自报开发标志或未设置 `NODE_ENV` 也拒绝，live/生产发现面隐藏重载操作，直接调用在读开发文件前返回 `403 PACK_DEV_RELOAD_NOT_ALLOWED`。

完成一次构建后，将新归档展开到 `/author/reload/candidate`，由管理员本人显式重载，再根据版本查询中的当前范围修订号独立启用：

```sh
pnpm_config_verify_deps_before_run=error pnpm disease-pack:author build --input /author/source --output /author/release/candidate-v2.tar.gz
tar -xzf /author/release/candidate-v2.tar.gz -C /author/reload/candidate
clinmesh admin disease-packs dev-reload --input @pack-dev-reload.json --idempotency-key <reload-key> --yes
clinmesh admin disease-packs versions list --pack-id <pack-id>
clinmesh admin disease-packs enable --input @pack-enable.json --idempotency-key <enable-key> --yes
clinmesh admin disease-packs versions list --pack-id <pack-id>
clinmesh catalog disease-packs list
```

`pack-dev-reload.json` 为 `{"directoryKey":"candidate"}`。解包前准备一个干净的候选目录，刷新时移除旧构建残留；读取过程中修改文件会拒绝本次快照，不自动重试。读取先检查完整文件清单及元数据，通过无跟随链接的文件描述符限量读取，再复核目录集合、身份、大小与修改时间；独立 staging 归档复用正式安装的全部门禁。签名不受信或无效不能降级，无签名开发包明确标记 `dev-unsigned`。改变内容须升包版本，改变实现还须升算子版本；同版本异内容仍返回 `PACK_VERSION_CONTENT_CONFLICT`，算子实现未升版本返回 `PACK_OPERATOR_VERSION_CONFLICT`。失败保持上一版本及范围可用；成功只安装，启用仍需现有 `enable` 与期望修订号，无文件监视或自动生效。旧版本及在途引用保留。

结果未知时先用 `clinmesh command receipt get --operation-id admin.disease-packs.dev-reload --idempotency-key <reload-key>` 查询原回执；同键重放不重新读取目录，按工作区、原操作者与原岗位跨 Epoch 恢复。目录映射中的绝对路径或 `..` 导致启动配置校验失败。请求未知键返回 `400 PACK_DIR_NOT_ALLOWED`，链接逃逸、超限或读取中变化返回 `422 PACK_ARCHIVE_REJECTED`；签名、兼容与考卷错误沿用正式安装。完整 CLI 输入与恢复语义见[管理员 Skill](../../apps/cli/skills/clinmesh-administrator/SKILL.md#sandbox-开发目录显式重载)。

## 医院内网启用（人工确认）

新版本安装后不自动生效。管理员读取 `versions list` 中的范围状态与修订号，通过 `admin.disease-packs.enable` 选已安装精确版本，通过 `disable` 明确停用；全院与科室分别保存当前项，科室记录含停用优先于全院。创建带 `expectedRevision: 0`，修改带当前修订号；409 冲突时重新读取并核对。安装、启停及升级均不重启，在途计算用旧版本完成，历史版本仍可读。命令行输入、原键恢复与错误处理见 `apps/cli/skills/clinmesh-administrator/SKILL.md` 的“专病包范围启停与考卷”。
