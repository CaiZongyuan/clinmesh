# 院内接入评估清单与只读探测指南

本文档定义 ClinMesh 进院试点前的**机器可读院内接入评估清单**规范、配套人工／智能体协同填写模板，以及受控**只读接口探测命令**的操作边界。评估清单的权威结构化契约由 [`@clinmesh/contracts/integration-assessment`](../../packages/contracts/src/integration-assessment.ts) 发布，11 个窄能力端口的运行时接口契约由 [`@clinmesh/contracts/narrow-ports`](../../packages/contracts/src/narrow-ports.ts) 定义，部署策略与运行环境配置见[部署指南](deployment.md)。

## 1. 接入等级与评估维度

医院试点前须围绕全部 11 个窄能力端口（`CAPABILITY_PORT_KEYS`）逐项核实可接入等级与运行前提，严禁在未评估状态下假设对端支持回拉、实时推送或回写。

| 等级 | 对应能力矩阵枚举 | 典型接入形态 | 临床与集成语义 |
| --- | --- | --- | --- |
| `L0.5` | `L0.5-upload` | 离线文件导出／手工上传 | 无在线院内接口时兜底，由外院资料摄取与身份隔离承载 |
| `L1` | `L1-readonly` | 院内只读查询／入站数据流 | 只读获取患者、申请、报告、在用药与危急值状态，零回写 |
| `L2` | `L2-context-launch` | 诊间上下文拉起（含 SMART / CDS Hooks 协议适配） | 从既有 HIS 带上下文免复登拉起工作台，须满足时钟同步与签名要求 |
| `L3` | `L3-controlled-write` | 受控出站写入 | 仅经确定性幂等键提交并查回执，结果不明进入对账冻结 |

评估清单强制覆盖以下六类维度：

1. **11 个窄端口逐项评估（`ports`）**：必须完整且无重复地包含全部 11 个 `CAPABILITY_PORT_KEYS`，逐项填写可接入等级（`L0.5` / `L1` / `L2` / `L3`）、对端系统名称、是否支持按编号补拉（`supportsIdBackfill`: `yes` / `no` / `partial` / `not-applicable`）、预计延迟（`expectedLatencyMs`）、预计峰值负载（`expectedPeakLoad.requestsPerMinute` 与 `dailyVolume`）及外围协议适配需求（`protocolAdaptation`）。
2. **对端按编号补拉能力**：入站数据流（`patient-encounter-feed`、`service-request-feed`、`diagnostic-report-feed`）若对端不支持按编号回查（`no`），须在备注中写明定时全量对账带来的额外延迟与负载风险。
3. **时钟同步条件（`clockSync`）**：记录院内 NTP 同步状态（`ntpSynced`）、NTP 源地址、实测或承诺最大时钟偏差（`maxClockSkewSeconds`）以及是否满足诊间拉起容差上限（`meetsLaunchSkewBudget`；当 `maxClockSkewSeconds > 5` 时 schema 禁止声明满足预算）。
4. **诊间拉起签名方式（`launchSignature`）**：声明签名模式（`asymmetric` / `hmac-degraded` / `disabled`）、算法（`RS256` / `ES256` / `HS256` / `none`）、公钥或密钥分发方式（`jwks-url` / `static-public-key-file` / `shared-secret-degraded` / `none`）、是否支持按 `kid` 轮换以及内嵌模式（`new-tab` / `iframe-https-partitioned` / `not-applicable`）。默认要求非对称签名（`RS256` / `ES256`）；`hmac-degraded` 仅在部署方显式审批降级时填写并记录审批说明。
5. **外围协议适配（`protocolAdaptationOverview` 与端口级 `protocolAdaptation`）**：ClinMesh 核心模块内部仅使用 FHIR R5，严禁在核心代码中解析 HL7 v2、SOAP、HL7 v3 或 CDA。涉及上述协议或 FHIR R4 投影时，`protocolAdaptation.required` 须为 `true`，且 `adapterPlacement` 须明确落点为 `hospital-integration-engine`（医院集成平台／ESB）或 `peripheral-adapter`（仓外外围适配模块），禁止设为 `none`。
6. **只读接口探测证据（`probeResults` 与端口 `lastProbeResult`）**：记录由服务端白名单探测命令自动写入的可达性、HTTP 状态码、延迟、白名单响应头摘要、基于 `Date` 头推算的时钟偏差秒数及能力特征标签，绝不包含响应正文、Cookie、Token 或密钥。

## 2. 11 个窄端口评估检查表模板（Markdown）

信息科与部署工程师可在现场调研时使用下表汇总，随后转换为第 3 节 JSON 提交至 `admin.integration-assessment.propose`：

| 端口键（`portKey`） | 方向 | 可靠性类别 | 可接入等级（`L0.5`/`L1`/`L2`/`L3`） | 对端系统 | 能否按编号补拉 | 预计延迟（ms） | 峰值（req/min）／日均量 | 源协议与外围适配落点 | 备注 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `staff-identity` | 入 | 同步查询 | `L2` | 院内 SSO / CA 网关 | `not-applicable` | `200` | `60` / `4000` | `rest-json` / `none` | |
| `patient-encounter-feed` | 入 | 入站数据流 | `L1` | 院内 HIS / ESB | `yes` | `1500` | `120` / `20000` | `hl7-v2` / `hospital-integration-engine` | |
| `service-request-feed` | 入 | 入站数据流 | `L1` | 院内 HIS / 医技系统 | `yes` | `1500` | `100` / `18000` | `soap-webservice` / `hospital-integration-engine` | |
| `diagnostic-report-feed` | 入 | 入站数据流 | `L1` | LIS / PACS / 病理 | `yes` | `2000` | `150` / `30000` | `hl7-v2`, `fhir-r4` / `hospital-integration-engine` | |
| `critical-alert-status` | 入 | 入站状态流 | `L1` | 院内危急值系统 | `not-applicable` | `1000` | `30` / `500` | `rest-json` / `peripheral-adapter` | 只读展示，不建平行通道 |
| `medication-list` | 入 | 同步查询 | `L1` | 院内药房／合理用药 | `not-applicable` | `400` | `80` / `12000` | `rest-json` / `peripheral-adapter` | 不可用须返回未连接而非空列表 |
| `payment-gate-policy` | 入 | 同步查询 | `L0.5` | 由部署策略固定为 `external` | `not-applicable` | `null` | `null` / `null` | `none` | 专科轻切面不查询院内缴费 |
| `charge-capture` | 出 | 出站写入 | `L0.5` | 不发送（由既有 HIS 计费） | `not-applicable` | `null` | `null` / `null` | `none` | 默认关闭 |
| `external-clinical-write` | 出 | 出站写入 | `L0.5` | 试点一期不回写 | `not-applicable` | `null` | `null` / `null` | `none` | 后续升至 `L3` 前须验证幂等回执 |
| `external-evidence-source` | 入 | 同步查询 | `L0.5` | 区域互认／本地上传 | `not-applicable` | `null` | `null` / `null` | `file-export` / `none` | |
| `patient-channel` | 双向 | 出站通知 | `L0.5` | 院内公众号／短信网关 | `not-applicable` | `null` | `null` / `null` | `rest-json` / `undecided` | |

## 3. 机器可读 JSON 起草模板

以下 JSON 可直接作为 `clinmesh admin integration-assessment propose --input @integration-assessment-propose.json --idempotency-key <key>` 的输入文件（支持一次提交全部 11 端口，也支持后续按 `portKey` 增量更新单个或多个端口）：

```json
{
  "hospitalId": "hosp-pilot-01",
  "hospitalNameZh": "示例公立三甲试点医院",
  "pilotScope": "P-01",
  "capabilityScope": "specialist-lite",
  "targetGoLiveQuarter": "2027-Q1",
  "summaryNotesZh": "一期优先落地 P-01 诊前与诊中协作切片，检验检查与患者流经院内集成平台接入。",
  "clockSync": {
    "ntpSynced": true,
    "ntpSource": "ntp.hosp.internal",
    "maxClockSkewSeconds": 1.5,
    "meetsLaunchSkewBudget": true,
    "notesZh": "院内核心 NTP 统一对时，满足诊间拉起 5 秒容差上限。"
  },
  "launchSignature": {
    "mode": "asymmetric",
    "algorithm": "RS256",
    "jwksOrPublicKeyDelivery": "jwks-url",
    "supportsKidRotation": true,
    "embedMode": "new-tab"
  },
  "protocolAdaptationOverview": {
    "hospitalIntegrationEngineAvailable": true,
    "engineVendorOrType": "院内集成平台 ESB",
    "requiresPeripheralAdapter": true,
    "notesZh": "HL7 v2 与 SOAP 报文在院内集成平台完成解析与 FHIR R5 字段映射，核心系统不解析私有协议。"
  },
  "ports": [
    {
      "portKey": "staff-identity",
      "accessLevel": "L2",
      "counterpartySystem": "院内统一身份认证网关",
      "supportsIdBackfill": "not-applicable",
      "expectedLatencyMs": 200,
      "expectedPeakLoad": { "requestsPerMinute": 60, "dailyVolume": 4000 },
      "protocolAdaptation": { "required": false, "sourceProtocols": ["rest-json"], "adapterPlacement": "none" }
    },
    {
      "portKey": "patient-encounter-feed",
      "accessLevel": "L1",
      "counterpartySystem": "院内 HIS 集成平台",
      "supportsIdBackfill": "yes",
      "expectedLatencyMs": 1500,
      "expectedPeakLoad": { "requestsPerMinute": 120, "dailyVolume": 20000 },
      "protocolAdaptation": { "required": true, "sourceProtocols": ["hl7-v2"], "adapterPlacement": "hospital-integration-engine" }
    },
    {
      "portKey": "service-request-feed",
      "accessLevel": "L1",
      "counterpartySystem": "院内医技申请通道",
      "supportsIdBackfill": "yes",
      "expectedLatencyMs": 1500,
      "expectedPeakLoad": { "requestsPerMinute": 100, "dailyVolume": 18000 },
      "protocolAdaptation": { "required": true, "sourceProtocols": ["soap-webservice"], "adapterPlacement": "hospital-integration-engine" }
    },
    {
      "portKey": "diagnostic-report-feed",
      "accessLevel": "L1",
      "counterpartySystem": "院内 LIS / PACS 集成平台",
      "supportsIdBackfill": "yes",
      "expectedLatencyMs": 2000,
      "expectedPeakLoad": { "requestsPerMinute": 150, "dailyVolume": 30000 },
      "protocolAdaptation": { "required": true, "sourceProtocols": ["hl7-v2", "fhir-r4"], "adapterPlacement": "hospital-integration-engine" },
      "readOnlyEndpointId": "his-fhir"
    },
    {
      "portKey": "critical-alert-status",
      "accessLevel": "L1",
      "counterpartySystem": "院内危急值闭环系统",
      "supportsIdBackfill": "not-applicable",
      "expectedLatencyMs": 1000,
      "expectedPeakLoad": { "requestsPerMinute": 30, "dailyVolume": 500 },
      "protocolAdaptation": { "required": true, "sourceProtocols": ["rest-json"], "adapterPlacement": "peripheral-adapter" }
    },
    {
      "portKey": "medication-list",
      "accessLevel": "L1",
      "counterpartySystem": "院内药房与在用药查询服务",
      "supportsIdBackfill": "not-applicable",
      "expectedLatencyMs": 400,
      "expectedPeakLoad": { "requestsPerMinute": 80, "dailyVolume": 12000 },
      "protocolAdaptation": { "required": true, "sourceProtocols": ["rest-json"], "adapterPlacement": "peripheral-adapter" }
    },
    {
      "portKey": "payment-gate-policy",
      "accessLevel": "L0.5",
      "counterpartySystem": "既有医院收费系统（external）",
      "supportsIdBackfill": "not-applicable",
      "expectedLatencyMs": null,
      "expectedPeakLoad": { "requestsPerMinute": null, "dailyVolume": null },
      "protocolAdaptation": { "required": false, "sourceProtocols": [], "adapterPlacement": "none" }
    },
    {
      "portKey": "charge-capture",
      "accessLevel": "L0.5",
      "counterpartySystem": "默认不发送",
      "supportsIdBackfill": "not-applicable",
      "expectedLatencyMs": null,
      "expectedPeakLoad": { "requestsPerMinute": null, "dailyVolume": null },
      "protocolAdaptation": { "required": false, "sourceProtocols": [], "adapterPlacement": "none" }
    },
    {
      "portKey": "external-clinical-write",
      "accessLevel": "L0.5",
      "counterpartySystem": "一期不启用回写",
      "supportsIdBackfill": "not-applicable",
      "expectedLatencyMs": null,
      "expectedPeakLoad": { "requestsPerMinute": null, "dailyVolume": null },
      "protocolAdaptation": { "required": false, "sourceProtocols": [], "adapterPlacement": "none" }
    },
    {
      "portKey": "external-evidence-source",
      "accessLevel": "L0.5",
      "counterpartySystem": "院外检验检查本地上传",
      "supportsIdBackfill": "not-applicable",
      "expectedLatencyMs": null,
      "expectedPeakLoad": { "requestsPerMinute": null, "dailyVolume": null },
      "protocolAdaptation": { "required": false, "sourceProtocols": ["file-export"], "adapterPlacement": "none" }
    },
    {
      "portKey": "patient-channel",
      "accessLevel": "L0.5",
      "counterpartySystem": "待定",
      "supportsIdBackfill": "not-applicable",
      "expectedLatencyMs": null,
      "expectedPeakLoad": { "requestsPerMinute": null, "dailyVolume": null },
      "protocolAdaptation": { "required": false, "sourceProtocols": [], "adapterPlacement": "none" }
    }
  ],
  "proposalNoteZh": "信息科与试点科室初版评估草稿"
}
```

## 4. 受控只读接口探测配置与安全约束

### 服务端端点白名单配置

只读探测命令绝不接受任意未登记 URL，所有允许探测的端点必须在服务端环境变量或运行时配置中显式登记（支持 `<url>` 或 `<endpointId>=<url>` 逗号分隔，禁止在 URL 中内嵌用户名或口令，并在解析启动时同步拒绝云元数据主机与链路本地／CGNAT／组播／未指定禁址）。若登记的院内端点使用**院内私网域名（FQDN，非 IP 字面量，例如 `lis.hosp.internal`）**，必须同时将该域名（或 `*.hosp.internal` / 精确 `host:port`）登记于 `CLINMESH_LLM_ALLOW_PRIVATE_HOSTS`，以便 SSRF 守卫将其与公网域名 DNS 重绑定区分开，并在 `live` 默认部署策略下识别为院内网（`intranet-only`）：

```dotenv
CLINMESH_INTEGRATION_PROBE_ENDPOINTS=his-fhir=http://10.10.0.10:8080/fhir,lis-health=https://lis.hosp.internal/health
# 院内私网 FQDN（非 IP 字面量）须同步登记于私网主机白名单
CLINMESH_LLM_ALLOW_PRIVATE_HOSTS=lis.hosp.internal,*.hosp.internal
# 也可复用已登记的院内推理端点白名单
CLINMESH_ON_PREM_LLM_ENDPOINTS=http://10.10.0.20:8000/v1
```

### 双重拦截与零泄露边界

1. **严格只读方法与窄入参**：仅允许 `GET` 与 `HEAD`，禁止请求体、禁止自定义敏感头、禁止路径穿越（`..`）以及在 `readOnlyQuery` 或显式端点 URL 查询串中携带 `token` / `secret` / `password` / `api_key` / `sig` 等敏感键名参数（参数数量与长度受统一上限约束）。
2. **端点白名单、位运算 SSRF 守卫与重定向防逃逸**：请求目标及每一跳 `301`/`302`/`303`/`307`/`308` 重定向目标（上限 3 跳，跨全部跳共享同一个总 `timeoutMs` 预算）都必须命中服务端已登记白名单；共享位运算 IP 守卫无条件拦截云元数据、链路本地、CGNAT、组播与未指定地址（含 `169.254.0.0/16`、`0.0.0.0/8`、`100.64.0.0/10`、`::/128`、`fe80::/10`、`fec0::/10`、`ff00::/8` 及 `::ffff:0:0/96`、`::0:0/96`、`64:ff9b::/96`、`2002::/16` 等全部内嵌 IPv4 映射形式）以及未列入 `CLINMESH_LLM_ALLOW_PRIVATE_HOSTS` 的域名解析至私网地址；违规返回 `403 PROBE_ENDPOINT_NOT_ALLOWLISTED`、`403 PROBE_REDIRECT_NOT_ALLOWLISTED` 或 `403 PROBE_SSRF_BLOCKED`。
3. **部署策略双重约束**：访问院内 RFC1918／ULA IP、回环地址或已登记在 `CLINMESH_LLM_ALLOW_PRIVATE_HOSTS` 中的院内域名端点在真实世界（`live`）默认关闭外发策略时仍可正常探测；访问院外公网目标或标记了策略门的端点须经 `DeploymentPolicy` 放行，否则确定性拒绝并返回 `403 DEPLOYMENT_POLICY_DISABLED`。
4. **零正文、零查询串与零凭据落盘**：探测收到响应头后立即取消响应体流，落盘与响应中的 `endpointUrl` 一律剥离查询串（仅保留 `origin + pathname`），仅将可达性、状态码、延迟、白名单非敏感头（`content-type`、`server`、`date`、`allow`、`cache-control`、`etag` 存在标记、`fhirVersion`）、时钟偏差推算值与非敏感能力标签写入评估清单草稿，不保留响应正文、重定向查询参数与任何凭据。

## 5. 目录操作与 CLI 工作流

评估清单按“人／智能体起草（`propose`）→ 管理员人类确认（`confirm`）”分层治理，原子持久化于运行数据目录的 `integration-assessment.json`（与 `runtime-assembly.json` 同目录），所有变更均经 `CommandExecutor` 留存幂等回执与 `AuditEvent`：

```bash
# 1. 查看当前评估清单草稿、已确认正式版本与已登记白名单探测端点
clinmesh admin integration-assessment get

# 2. 起草或增量更新评估清单草稿（mode: propose；人类管理员与授权 assist 智能体均可调用，不改已确认版本）
clinmesh admin integration-assessment propose --input @integration-assessment-propose.json --idempotency-key <key>

# 3. 发起严格只读接口探测并自动写入草稿（mode: propose；可绑定 --port-key 回填端口最近探测摘要）
clinmesh admin integration-assessment probe --endpoint his-fhir --method GET --read-only-path /metadata --port-key diagnostic-report-feed --idempotency-key <key>

# 4. 由管理员人类按预期草稿修订号正式确认生效（mode: command, risk: write；智能体不可执行）
clinmesh admin integration-assessment confirm --expected-draft-revision 2 --confirmation-note-zh "信息科复核确认" --idempotency-key <key>
```

传输结果不明时使用 `clinmesh command receipt get --operation-id <id> --idempotency-key <key>` 查询持久回执，切勿更换幂等键重复提交；完整操作边界与故障恢复码同步登记在[管理员 CLI Skill](../../apps/cli/skills/clinmesh-administrator/SKILL.md#院内接入评估清单与只读接口探测admin-integration-assessment)。
