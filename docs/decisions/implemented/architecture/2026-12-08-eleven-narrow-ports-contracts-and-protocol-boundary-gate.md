# Agent Note: 11 个院内集成窄端口类型化契约、内置提供方、参考适配器与协议边界门禁

Status: implemented

## Problem

在全量 17 模块经 `ModuleHost` 自装配并具备切片重载与外部端口注入能力后，院内集成边界仍存在三项缺口：

1. **除先行落地的 `external-evidence-source` 外，其余 10 个窄端口仅有 `CAPABILITY_PORT_KEYS` 键名与能力矩阵绑定项**：缺少按 5 类可靠性类别统一的 Zod／TypeScript 契约、内核级统一能力端口 Token 注册表与无跨模块兜底链的 `internal`／`unconnected` 接线机制；同时 `external-clinical-write` 需在按原幂等键查回执与推送状态流中表达提交后的下游状态（`accepted` / `returned` / `cancelled` / `completed`，含退回原因、退回方与退回时间），且未接入药房时 `medication-list` 绝不能以空数组冒充“无在用药”。
2. **缺少零真医院依赖的可编程参考外部适配器与测试替身**：纵向切片与故障演练缺少可模拟超时、不可用、重复投递、乱序、序号缺口、心跳中断、终审后修订／撤回、提交后下游退回（含单调状态序号防回退）与回调验签失败的参考外部适配器，且缺少静态边界防线保证核心与业务模块不反向导入参考适配器。
3. **缺少协议解析依赖禁入核心的静态门禁**：虽然架构原则规定 HL7 v2、SOAP、HL7 v3、CDA 与通用 FHIR R4↔R5 转换留在外围适配边缘，但 `scripts/verify/verify-package-boundaries.ts` 尚未对源码导入与 `package.json` 依赖清单做自动化阻断。

## Decision

固化 11 个窄端口契约、内核注册表、参考适配器与协议边界门禁：

1. **在 `@clinmesh/contracts/narrow-ports` 固化 5 类可靠性契约、11 端口 Schema 与端口接口**：
   - 在 [narrow-ports.ts](../../../../packages/contracts/src/narrow-ports.ts) 定义与 `CAPABILITY_PORT_KEYS` 1:1 对齐的 `NARROW_PORT_CATALOG`、全部 11 个端口类型接口（`CapabilityPortTypeMap`）及 5 类可靠性契约与纯辅助函数：同步查询（`ready` / `unconnected` / `unknown` 严格三态、严格输入 Schema 与超时期限）、入站数据流（含 `sourceSystem`、`messageId`、`sequence`、握手／心跳、序号缺口检测与修订／更正／补充／撤回语义）、入站状态流（按实体状态序号单调前进不回退与心跳中断判定）、出站写入（业务确定性幂等键、四态提交 `submitted` / `rejected` / `unknown` / `unsupported`、`unknown` 强制 `reconciliation-frozen`、按原幂等键查回执）及出站通知（幂等投递与入站回调验签）。
   - `external-clinical-write` 纳入 `INBOUND_PIPELINE_PORT_KEYS`，在回执查询（`outboundWriteReceiptLookupResultSchema` 的 `found` 分支）承载提交后的下游状态 `downstreamStatus`：`accepted` / `returned`（必含 `returnReason`、`returnedBy`、`returnedAt`，可选 `returnedByKind: 'role' | 'system'`，用于医院审方药师驳回处方或执行科室退回检查申请单）/ `cancelled` / `completed`；并通过 `handshake` 与 `pollStatusUpdates` 遵循入站状态流类别以单调 `stateSequence` 推进，重复或乱序旧序号绝不回退状态。
2. **单一内核级能力端口 Token 注册表 + 实现方只注册自身能力 + `ModuleHost` `link` 后统一补齐 `unconnected`（零跨模块兜底）**：
   - 在 [capability-ports.ts](../../../../apps/server/src/kernel/capability-ports.ts) 建立单一内核级 11 能力端口 Token 注册表 `CAPABILITY_PORT_TOKENS`（键与 `CAPABILITY_PORT_KEYS` 1:1 对齐，`token.owner = 'kernel'`，`token.id === portKey`）及外部适配器绑定类型 `ExternalAdapterBinding`，仅依赖 `@clinmesh/contracts/narrow-ports`，内核零导入任何业务模块；`clinical-evidence/ports.ts` 对既有 `EXTERNAL_EVIDENCE_SOURCE_PORT` 与 `createUnconnectedExternalEvidenceSourceProvider` 仅做同源重导出而不重复定义。
   - 每个业务模块在 `link()` 中仅通过 `shouldRegisterInternalCapabilityPort` 为**自己实际实现**的能力注册 `internal` 提供方：`identity` → `staff-identity`、`pharmacy` → `medication-list`、`diagnostics` → `service-request-feed` / `diagnostic-report-feed` / `critical-alert-status`、`billing` → `payment-gate-policy` / `charge-capture`（默认 `enabled = false` 不发送任何计费事件）、`outpatient` → `patient-encounter-feed`、`clinical-evidence` → `external-evidence-source`；`external-clinical-write` 与 `patient-channel` 导出内置 `internal` 契约辅助工厂（供契约测试或显式绑定使用），在运行时切片中不自动注册内存替身，未通过 `assembly.externalPorts` 注入外部适配器时默认落入内核 `unconnected` 提供方；`cds` 与 `agent-runtime` 作为纯消费方不注册任何能力端口，彻底消除跨模块越权兜底。
   - 切片重载注入的 `assembly.externalPorts` 优先级最高；`ModuleHost` 在全部启用模块完成 `link()` 之后、`start()` 之前统一调用 `registerUnconnectedCapabilityPortDefaults`，为所有仍未绑定提供方的能力端口注册契约级通用 `unconnected` 提供方（`providerModuleId: 'kernel'`，全部方法强制 Zod 输入校验）；未接入药房时 `medication-list` 确定性返回 `unconnected`（对端异常返回 `unknown`），绝不返回空数组。消费方（`outpatient`、`diagnostics`、`cds`、`clinical-evidence` 与 `agent-runtime`）统一按内核注册表 Token 解析端口，禁止模块定义其他模块的端口。
3. **独立存放可编程参考外部适配器／测试替身并经切片重载注入**：
   - 在 [apps/server/src/adapters/](../../../../apps/server/src/adapters/index.ts) 提供覆盖全部 11 个端口的纯内存可编程参考适配器套件（含 `ProgrammableFaultController` 与 `createReferenceNarrowPortAdapterSuite`），可模拟超时、不可用、重复投递、乱序、序号缺口与按序号补拉、心跳中断、终审后修订／更正／撤回、对账冻结后按原幂等键查回执、`external-clinical-write` 提交后下游退回（`returnSubmission` / `transitionDownstreamStatus` 与单调状态推送流及握手）以及 Ed25519／HMAC 回调验签与密钥轮换／验签失败，全部经 `createClinMeshRuntime` 切片重载的 `assembly.externalPorts` 注入，且适配器仅引用 `@clinmesh/contracts/narrow-ports` 与 `kernel`。
4. **静态边界门禁阻断协议解析依赖与适配器双向耦合**：
   - 在 [verify-package-boundaries.ts](../../../../scripts/verify/verify-package-boundaries.ts) 新增 `matchForbiddenHospitalProtocolDependency` 门禁，检查共享包与服务端核心／业务模块源码导入及 `package.json` 依赖清单，禁止导入或声明 HL7 v2／MLLP、SOAP／WSDL、HL7 v3、CDA／C-CDA 及通用 FHIR R4↔R5 转换引擎依赖，同时保留影像与参考数据合法使用的通用 XML／JSON 解析库（如 `fast-xml-parser`、`yaml`）；同时双向隔离参考适配器：禁止 `kernel`、`modules/**` 与共享包导入 `apps/server/src/adapters/**`，并禁止 `apps/server/src/adapters/**` 导入 `apps/server/src/modules/**` 或 `apps/server/src/runtime.ts`。

衔接关系：承接[模块目录单一真相源与双棘轮门禁](2026-12-07-module-catalog-ssot-and-boundary-ratchets.md)、[W1 L0 内核原语总览](2026-12-08-w1-l0-kernel-primitives-overview.md)、[拆出 L2 `clinical-evidence`](2026-12-08-clinical-evidence-extraction-and-zero-transition-exceptions.md)与[全量模块自装配](2026-12-08-full-module-self-assembly-and-slice-runtime.md)，落实[院内集成协议边界与入站可靠性契约](../../proposed/architecture/2026-12-06-hospital-integration-protocol-boundary-and-inbound-reliability.md)的 11 窄端口与协议边界门禁。

## Alternatives considered

- **由消费方模块在 `link()` 中互相兜底注册 `unconnected` 提供方（例如 `outpatient` 替已关闭的 `billing` 注册、`agent-runtime` 替已关闭的 `outpatient` 与 `billing` 注册）**：会导致模块越权定义或代持他模块端口、产生脆弱的兜底链；改为单一内核级 Token 注册表（类型在 `@clinmesh/contracts/narrow-ports`），实现方模块只注册自身 `internal` 能力，其余未绑定端口由 `ModuleHost` 在 `link()` 后统一注册契约级 `unconnected` 默认提供方。
- **在协议边界门禁中一刀切禁止所有 XML 解析包**：会误杀影像资产（LIDC/IDC）与参考数据导入合法使用的 `fast-xml-parser`；改为精确匹配 HL7 v2／MLLP、SOAP／WSDL、HL7 v3、CDA／C-CDA 与通用 FHIR R4↔R5 转换器包名模式，并由正反夹具单测守护。
- **未接入药房时令 `medication-list` 返回空数组并附带布尔告警字段**：调用方易忽略附加字段从而把“未接入”误判为“患者无在用药”，直接危及用药安全校验；改为严格判别联合三态（`ready` / `unconnected` / `unknown`），仅 `ready` 分支存在 `data.medications`。

## Consequences

- 全部 11 个 `CAPABILITY_PORT_KEYS` 均在 `@clinmesh/contracts/narrow-ports` 与 `apps/server/src/kernel/capability-ports.ts` 拥有唯一类型契约与内核级 `PortToken`；实现方只注册自身 `internal` 提供方，`external-clinical-write` 与 `patient-channel` 在运行时默认由 `ModuleHost` 在 `link()` 后补齐通用 `unconnected` 默认提供方（内置 `internal` 工厂继续作为显式绑定与契约测试辅助导出），切片重载 `externalPorts` 优先级最高，零跨模块兜底。
- `external-clinical-write` 已纳入 `INBOUND_PIPELINE_PORT_KEYS` 并具备 `handshake` 与 `pollStatusUpdates`，在回执查询与推送状态流上完整覆盖提交后下游状态（`accepted` / `returned` / `cancelled` / `completed`），可直接支撑医院审方退方与执行科室退单场景。
- `pnpm verify:boundaries` 静态保证内核零导入业务模块、HL7 v2／SOAP／HL7 v3／CDA 与 FHIR R4↔R5 转换依赖不进入核心与业务模块，核心与业务模块不静态依赖参考适配器，且参考适配器不反向依赖业务模块或 `runtime.ts`。
