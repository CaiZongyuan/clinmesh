# 专病包制作手册

本手册供开发 Agent 在可联网的开发环境中新增或修改 `apps/server/disease-packs/<pack-id>/` 下的专病包。交付物是一个只改包文件夹的 PR；包以 `draft` 随版本发布，医院内网由管理员岗位的内置临床助手跑考卷并发起启用，人工在审批卡上批准后生效。包格式与运行时合同见[临床决策支持与质控](../architecture/clinical-decision-support.md#纯数据专病包格式三层叠覆与受控运行时)，字段以 `packages/contracts/src/disease-pack.ts`、`disease-pack-triggers.ts` 与 `knowledge-claims.ts` 中的 schema 为准。

## 边界

- **只改包文件夹**：规则写不出来、数据看不见、指南不在锁定库或需要新目录项时，停下向人说明缺口，由人决定是否另开 Issue 改平台、目录或指南库。包 PR 中平台代码、目录与 `apps/server/src/modules/case-simulation/domain/` 保持零改动。
- **知识只到试用版**：主张与专题的 `status` 写 `auto-verified`、`reviewerId` 写 `null`，界面显示“试用版 · 未经医生检查，仅用于仿真”。`clinician-reviewed` 与 `published` 需要登记的临床审核人签发，属架构预留，不由开发 Agent 填写。
- **触发条件直接列编码**：概念映射只有 `approved` 并带审核人时才参与匹配，本流程不产出 `approved` 映射；触发条件、排查项与考卷事实直接写数据中会出现的全部编码，例如同一检验的 LOINC 与本院 WS/T 编码。用药事实以药物概念码（`urn:clinmesh:reference:drug-concept`）记录，同一药物在目录与合成病例中粒度可能不同（如 `CM-DRUG-ATORVASTATIN` 与 `CM-DRUG-ATORVASTATIN-20MG-ORAL-TABLET`），需全部列出。确需概念归并时停下问人。
- **平台尚不支持的事实**：考卷不写入 `bedside-questionnaire` 事实。规则需要这类事实时，改用能看到的诊断或检验间接表达，并在提示卡与 PR 中写明限制，或停下问人。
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

专病包统一采用 v2 制品目录布局（目录与 `tar.gz` 归档形态完全一致）：顶层仅包含 `manifest.json`、`checksums.json`，数据段统一放在 `data/` 下（按段拆分：`triggers.json`、`stages.json`、`readiness.json`、`clinical.json`、`exam-suite.json`、`recognition-card.json`、`vocabulary.json`、`knowledge.json`），可选 `operators/*.js` 仅限已在 `manifest.operators` 中声明且核验 SHA-256 的预编译单文件算子，可选 `signature.json` 用于外部包签名（内置官方包不带私钥或签名文件）。包内严禁夹带院内叠覆文件（如 `hospital-overlay.json`、`overlay.json`）或未列于 `checksums.json` 的散落文件。

以最接近的已有包为模板：识别包的 `data/triggers.json`、`data/recognition-card.json` 与 `data/exam-suite.json` 参照 `familial-hypercholesterolemia`，`data/knowledge.json` 参照 `t2dm-renal-care`（`familial-hypercholesterolemia` 没有 `data/knowledge.json`，其 `data/vocabulary.json` 含平台内置的 `approved` 映射，不要照抄）；完整包参照 `coronary-cad` 或 `t2dm-renal-care`。

- `manifest.json`：必须声明 `formatVersion: 2`、`id`、`version`（日期加修订号）、`publisher`、`signingKeyId`（仓内内置官方包填 `null`）、`platformVersionRange`（如 `>=0.1.0 <2.0.0`）、`terminologyDependencies`、`referenceDataDependencies`、`dependencies`、`packType`、`specialty`、`status`（新包写 `draft`）、`supportedTasks`、`titleEn`、`titleZh` 与 `operators`。整包身份由平台基于 `canonicalJson({ manifest, files })` 自动计算 `contentHash`，不再手填 `manifest.fingerprint`。
- `checksums.json`：按 `{ "files": [{ "path": "data/...", "sha256": "..." }] }` 登记 `data/*.json` 与已声明 `operators/*.js` 的精确相对路径及 UTF-8 原字节 SHA-256。修改任何数据文件后必须同步更新对应文件的 SHA-256：未列于 `checksums.json` 的散落文件、非法路径或越界脚本以 `PACK_ARCHIVE_REJECTED`（422）拒绝，已登记文件缺失或 SHA-256 不符以 `PACK_SIGNATURE_INVALID`（422）拒绝（完整格式与门禁口径见[临床决策支持与质控](../architecture/clinical-decision-support.md#纯数据专病包格式三层叠覆与受控运行时)）。
- `data/triggers.json`：触发与不适用人群条件写成 `fact` / `allOf` / `anyOf` / `not` / `sequence` 节点，`itemCodes` 列出第 3 步核对的全部编码；带 `withinDays` 时必须写 `timestampField`。每条触发规则须提供可索引的 `anchors`（精确编码或受控前缀），由规则确定性提取或显式声明；无法提取锚点的通配触发条件会被 schema 拒绝。数据段均按严格 schema 校验（拒绝未定义额外字段），医学自然语言文本中的 `=>`、`function(` 等写法不再触发字符串级代码误拦截。
- `data/recognition-card.json`（识别包）：`suggestedWorkupItems` 每项写明 `purposeZh`，文案区分“规则已看到的事实”与“请医生核实的事项”。
- `data/knowledge.json`：在 `knowledgeSnapshots` 中写专题与原子主张，`anchor` 与 `references` 填第 2 步的 `sourceId`、`sha256`、`page`、逐字片段与 `locator`（如 `PDF 物理第 9 页`），状态按“边界”一节。`effectiveFrom` 不得晚于运行环境的当前（仿真）时间，否则知识在此之前不生效。
- `data/exam-suite.json`：每例在包内写 `patient` 与 `facts`（`encounterSlot`、`ageDays`、编码、数值与单位），省略 `sourceCaseId`。至少覆盖正例、反例、不适用人群与一个混杂陷阱（如同一检验因其他原因异常）；至少一个正例写 `expectedKnowledgeClaimValid: true`，让考卷核验知识引用；`passThreshold` 写 `1`。
- `operators/*.js`（可选算子模块）：每个算子为脚本形态的单文件模块，在全局定义 `evaluate(inputJson)`（如 `function evaluate(inputJson) { ... }`），接收宿主经严格输入 schema 校验后传入的 `PlatformOperatorInput` JSON 字符串（含 `asOf`、已按白名单过滤的 `facts`、合并校验后的 `params` 及可选 `subject: { ageYears, sex }`），并返回符合声明 `outputKind` 的 `PlatformOperatorResult` JSON 字符串（输入不足以计算时自行返回 `{"kind":"unavailable","reason":"insufficient-input"}`）。算子每次调用运行于全新隔离的 QuickJS-WASM 实例、调用后即销毁，不共享全局状态且必须确定性输出；实例已裁剪 `Date`、`performance`、`Promise`、`Proxy`、`WeakRef`、`eval`、`Function`、`Math.random` 与 `queueMicrotask`，且不注入任何文件、网络、数据库或日志宿主函数。单次调用限额为内存 16 MiB、栈 256 KiB、输入 JSON 上限 1 MiB、确定性指令预算（100 次中断回调）并辅以覆盖冷编译与执行全过程的 50 ms 墙钟兜底（输出不设独立字节上限，由 16 MiB 内存与严格结果 schema 共同约束）。确定性失败（编译失败、缺入口、超出指令预算、内存或栈超限、抛错、输出不合结构或锁校验失败）使该次调用返回 `unavailable`（`operator-failed`）并在进程内禁用该包版本上的该算子、标记包降级；墙钟兜底超时仅在真正连续 3 次时禁用（中间任意成功或 `input-too-large` 等非超时调用均清零计数）；单次输入 JSON 超过 1 MiB（`input-too-large`）只拒绝当次调用返回 `unavailable`（`operator-failed`），不禁用算子也不标记包降级。同一 `id@version` 永久绑定唯一实现 SHA-256，修改算子实现必须递增 `version` 并同步更新 `manifest.json` 与 `checksums.json`，随后使用 `pnpm disease-pack:check <pack-id> --update-operator-lock` 将新版本追加登记至 `data/manifests/disease-pack-operators.lock.json`（不依赖 `.git`，历史锁记录永不修改或删除；门禁合同见[临床决策支持与质控](../architecture/clinical-decision-support.md#纯数据专病包格式三层叠覆与受控运行时)）。

完成标准：第 4 步确认的每条规则与每个考卷病例都已落到 v2 布局文件中，且 `checksums.json` 已同步更新。

### 6. 校验

```sh
pnpm disease-pack:check <pack-id>
git status -s
git diff --stat <PR 基线分支>...HEAD
```

检查命令不依赖 `.git` 元数据，校验 v2 目录布局、`checksums.json` 中的逐文件 SHA-256 与整包 `contentHash`，以及仓内只追加官方算子版本锁 `data/manifests/disease-pack-operators.lock.json`（修改算子实现未升级版本号或未追加登记即失败；门禁口径见[临床决策支持与质控](../architecture/clinical-decision-support.md#纯数据专病包格式三层叠覆与受控运行时)）。当前平台版本基线中未登记的包须为 `draft`，知识引用须在锁定指南库中且文件指纹一致。随后用临时库运行全部包考卷、7 类公共陷阱与冻结基线。解压的源码包安装依赖后也可运行 `disease-pack:check`。按输出中的 `problems`、`failedCases` 与 `migrationDiffDetails` 修改包，失败原因指向规则本身时回到第 4 步与人确认。

专病包基线快照以包 ID 登记 v2 `contentHash`，`platformVersion` 必须与 `apps/server/package.json` 的 `version` 一致。检查命令按包 ID 判断是否新增，测试用 v2 加载器核对快照中的内容哈希。平台维护者在平台发版、批准将新包纳入基线或刷新已登记包的内容时更新快照。加包 PR 只提交包目录。见[专病包基线快照](../../data/manifests/disease-pack-baseline.json)。

`<PR 基线分支>` 通常是 `origin/main`；基于未合并分支开包时用该分支。新建目录提交前不出现在 `git diff` 中，用 `git status -s` 确认。

完成标准：命令退出码为 0，新包 `passRate` 为 1，已有包全部通过，冻结基线差异为 0；`git status -s` 与 `git diff --stat` 只列出包文件夹。

### 7. 提 PR（人工确认）

按[Agent 工程开发](../engineering/agent-development.md)在独立分支提草稿 PR，正文附第 4 步确认的规则表（含原文片段与页码）与第 6 步的检查摘要，交人审查。

完成标准：草稿 PR 已创建，CI 通过。

## 医院内网启用（人工确认）

新版本部署后新包为 `draft`，不产生提示。管理员在内置临床助手中请求跑专病包考卷，再请求启用该包：助手调用 `admin.disease-packs.activate` 时弹出审批卡，人工批准后平台重跑考卷门禁，通过才启用并写入审计。跑考卷为只读操作，不需审批。命令行等价操作见 `apps/cli/skills/clinmesh-administrator/SKILL.md` 的“专病包回归考卷与上线激活门禁”。
