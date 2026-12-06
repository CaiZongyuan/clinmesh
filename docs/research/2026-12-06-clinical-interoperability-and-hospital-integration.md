# 临床互操作标准与院内集成方式（R2）一手资料对标研究报告

核验日期：2026-12-06；证据范围：直接抓取读取 HL7 官方规范与 IG 原文及机读 JSON 元数据（`hl7.org`、`cds-hooks.hl7.org`）、IHE 官方技术框架与 FHIR Profile 原文（`profiles.ihe.net`）；HL7 v2.9 / MLLP 产品简介页与中国国家卫生健康委员会官网（`nhc.gov.cn`）因站点访问限制未能直接读取正文，相关条目均明确标注“仅据搜索摘要，未读原文”，无法查证处标注“未核实”。

收录前抽查：SMART App Launch 当前发布版为 2.2.0（hl7.org/fhir/smart-app-launch）；CDS Hooks 当前发布版为 2.0.1，规范原文规定 JWT “SHALL NOT be signed using any symmetric algorithm”（cds-hooks.hl7.org），均与报告一致。

---

## 1. SMART App Launch

### 版本与许可证

- **当前发布版本（事实）**：`2.2.0`（STU 2.2，发布包 `hl7.fhir.uv.smart-app-launch#2.2.0`，状态 `trial-use`，Active as of `2023-03-01`，生成日期 `2024-04-30`），规范声明本身以 FHIR R4 `4.0.1` 发布制品（同时提供 R4B 包），但协议层兼容 FHIR DSTU2 及以上全部版本（含 R5）（来源：[SMART App Launch v2.2.0 Overview](https://hl7.org/fhir/smart-app-launch/index.html)、[package-list.json](https://hl7.org/fhir/smart-app-launch/package-list.json)）。
- **许可证与版权（事实）**：机读 IG 元数据声明许可证为 `CC-BY-4.0`，版权归属 `HL7 International / FHIR Infrastructure and Boston Children's Hospital`（来源：[ImplementationGuide JSON](https://hl7.org/fhir/smart-app-launch/ImplementationGuide-hl7.fhir.uv.smart-app-launch.json)、[Overview](https://hl7.org/fhir/smart-app-launch/index.html)）。

### 架构要点（事实）

1. **EHR Launch 标准流程**：EHR 通过打开新的浏览器实例或 `iframe` 访问应用已注册的 `launch URL`，并附带两个必填查询参数：`iss`（EHR 的 FHIR 基础端点）与 `launch`（不透明的本次启动句柄）。应用随后向 `{iss}/.well-known/smart-configuration` 发现授权/令牌端点，携带 `launch`、必填随机 `state`、必填 PKCE `code_challenge`（服务端必须支持 `S256` 且禁止 `plain`）重定向至授权端点，拿到授权码后在令牌端点换取 `access_token` 及随令牌一并返回的 JSON 启动上下文（来源：[Launch and Authorization](https://hl7.org/fhir/smart-app-launch/app-launch.html)）。
2. **Launch Context 载荷**：令牌响应可携带 `patient`、`encounter`、`need_patient_banner`（布尔，告知应用宿主界面是否已展示患者条幅）、`intent`（本次启动意图字符串）、`smart_style_url`、`tenant`（机构不透明标识）以及 `fhirContext`（引用数组，如 `[{"reference": "DiagnosticReport/123"}]`，允许传递除患者/就诊外的任意上下文资源）。用户身份通过 `openid fhirUser` scope 获取 ID Token 中的 `fhirUser` 声明（指向 `Practitioner` / `PractitionerRole` / `Patient` 等 FHIR 资源 URL）（来源：[Scopes and Launch Context](https://hl7.org/fhir/smart-app-launch/scopes-and-launch-context.html)）。
3. **Scopes v2 精细语法**：v2 语法为 `(patient|user|system)/(ResourceType|*).c?r?u?d?s?(?param=value&...)`，拆分读写为 `c`（create）、`r`（read）、`u`（update）、`d`（delete）、`s`（search），支持基于查询参数的细粒度过滤；且明确规定写权限不隐含读权限。另有 `launch`（EHR 拉起接收上下文）、`launch/patient`、`launch/encounter`（Standalone 拉起请求宿主收集上下文）及 `offline_access`（刷新令牌）（来源：[Scopes and Launch Context](https://hl7.org/fhir/smart-app-launch/scopes-and-launch-context.html)）。
4. **iframe 内嵌 vs 新窗口拉起的规范约束**：
   - 规范原文仅在 EHR Launch 入口处说明 EHR 通过“打开新的浏览器实例（或 `iframe`）”发起启动，**并未对跨站 Cookie、`SameSite=None; Secure; Partitioned`（CHIPS）或 `iframe sandbox` 属性给出强制规定**（来源：[app-launch.html](https://hl7.org/fhir/smart-app-launch/app-launch.html)、[best-practices.html](https://hl7.org/fhir/smart-app-launch/best-practices.html)）。
   - 规范明确要求：支持纯浏览器应用的 SMART 服务端必须配置 CORS——对任意源开放 `.well-known/smart-configuration` 与 `metadata`，对已注册客户端源开放令牌端点与 FHIR REST 端点（来源：[app-launch.html](https://hl7.org/fhir/smart-app-launch/app-launch.html)）。
   - 规范明确划清边界：**SMART App Launch 不解决会话内患者切换的实时上下文同步**——若临床人员在 EHR 中切换患者，已打开的 SMART 应用不会自动获知，实时同步需另行引入 FHIRcast（来源：[app-launch.html](https://hl7.org/fhir/smart-app-launch/app-launch.html)）。
   - 浏览器侧跨站 `iframe` 对第三方 Cookie 与未分区存储的限制（导致 OAuth `state` / `code_verifier` 跨重定向丢失、必须用 BFF 或内存/分区存储规避）在实践中被广泛强调，但属于浏览器安全机制与工程实践，而非 SMART 2.2.0 规范正文条文（来源：仅据搜索摘要，未在 SMART 官方原文中见明文条文）。
5. **Backend Services 模式**：SMART 2.2.0 同时定义了无用户介入的 `Backend Services` 授权流（客户端使用非对称密钥签名 JWT 换取 `system/*.rs` 等系统级令牌），适用于后台定时同步或事件桥接（来源：[Backend Services](https://hl7.org/fhir/smart-app-launch/backend-services.html)）。

### 值得借鉴（判断）

- **启动上下文数据结构与语义**：`need_patient_banner`、`intent`、`fhirContext`（支持指向特定 `DiagnosticReport`、`ServiceRequest` 或住院 `Encounter`）和 `tenant` 的字段语义可直接沉淀为被研究系统 L2 诊间拉起的内部标准 `LaunchContext` 领域模型，无论底层票据来自自定义签名还是 SMART 令牌响应，前端 `apps/web` 的 `shell/` 与 `features/*` 都只需消费同一套上下文契约（例如 `need_patient_banner=false` 时自动折叠患者顶部横幅以适应窄 `iframe` 视口）。
- **Scopes v2 与现有权限交集模型天然契合**：被研究系统在 `docs/architecture/security-and-reliability.md` 已明确“未来引入标准 scope 时只能继续收窄现有权限交集”；SMART v2 的 `c/r/u/d/s` + 查询过滤语法与 `user/` / `patient/` / `system/` 三层划分，可直接作为未来对外授权或窄端口凭证的权限收敛表达语言。
- **`Backend Services` 认证模式**：当医院集成平台或 FHIR 网关支持 SMART Backend Services 时，可用于 `patient-encounter-feed`、`diagnostic-report-feed`、`medication-list` 等 L1 后台拉取端口的机机认证，替代长期静态密钥。

### 不应借鉴或不适配（判断）

- **不应把被研究系统建设成通用 OAuth2 / OIDC / SMART Authorization Server**：被研究系统定位是单进程 Node.js（Hono）+ SQLite WAL 的院内单节点部署，且 `docs/architecture/security-and-reliability.md` 已明确不发布 OAuth/OIDC Provider 与 JWKS；在院内集成场景中，被研究系统在 L2 中扮演的是**被拉起方（SMART Client / App）**而非授权服务器。
- **不应把 SMART EHR Launch 作为国内公立医院 live 模式的唯一 L2 入口**：SMART EHR Launch 强依赖宿主 HIS/EMR 自身提供 OAuth2 授权端点、令牌端点、OIDC `fhirUser` 与 FHIR REST API，而中国医院现有商业 HIS/EMR 普遍缺乏完整 SMART Authorization Server，强制要求 SMART 会直接阻断国内 L2 落地。
- **不能指望 SMART 解决诊间患者切换同步**：若以常驻侧边栏 `iframe` 嵌入 HIS 医生站，SMART 本身不提供切人通知，必须额外约定宿主重拉起或受控 `postMessage` / 轮询机制。

---

## 2. CDS Hooks

> 注：仓内已有 `docs/research/2026-11-24-cpg-cdshooks-cardx-mcode-pack-alignment.md` 分析了 CDS Hooks 的 Hook 成熟度与 Card 字段对齐，本节不再重复，聚焦其作为“嵌入医院既有 HIS 的诊中提示”集成接口的协议边界、认证安全与工程约束。

### 版本与许可证

- **当前发布版本（事实）**：`2.0.1`（STU 2 Release 2，发布包 `hl7.fhir.uv.cds-hooks#2.0.1`，状态 `trial-use`，发布/生成日期 `2025-03-12`，基于 FHIR R4 `4.0.1` 并声明可用于 R4B）。另有 `3.0.0-ballot`（`2025-12-15` 投票稿）尚未正式发布（来源：[CDS Hooks v2.0.1 Home](https://cds-hooks.hl7.org/)、[package-list.json](https://cds-hooks.hl7.org/package-list.json)）。
- **许可证与版权（事实）**：正文 `Intellectual Property Statements` 声明版权归属 `HL7 International and Boston Children's Hospital`，采用 `Creative Commons Attribution 4.0 International License`（`CC-BY-4.0`）；机读 `ImplementationGuide` JSON 中 `license` 字段标为 `CC0-1.0`（来源：[CDS Hooks v2.0.1 Home](https://cds-hooks.hl7.org/)、[ImplementationGuide JSON](https://cds-hooks.hl7.org/ImplementationGuide-hl7.fhir.uv.cds-hooks.json)）。

### 架构要点（事实）

1. **三组 RESTful HTTP/JSON 接口**：全部通过 HTTPS 传输，且严格禁止对未赋值的可选字段输出 `null`、`""`、`[]` 或 `{}`（除空 `cards: []` 等明确例外）：
   - **Discovery**（`GET {baseUrl}/cds-services`）：暴露服务 `id`、`hook`、`title`、`description` 与 `prefetch` 模板；
   - **Service Call**（`POST {baseUrl}/cds-services/{id}`）：HIS（CDS Client）在工作流节点同步调用，传入 `hook`、`hookInstance`（单次调用唯一标识）、`context`、可选 `prefetch`、以及当需要回查 FHIR 时的 `fhirServer` + `fhirAuthorization`（短命 OAuth 2.0 Bearer 令牌）；
   - **Feedback**（`POST {baseUrl}/cds-services/{id}/feedback`）：HIS 回传卡片采纳（`accepted` + `acceptedSuggestions`）或否决（`overridden` + `overrideReason`），规范明确指出同一卡片可能收到多次重复反馈（来源：[CDS Hooks v2.0.1](https://cds-hooks.hl7.org/index.html)）。
2. **客户端鉴权与 JWT 强约束**：每次请求（含 Discovery、调用与 Feedback）都必须通过 `Authorization: Bearer <JWT>` 验证 CDS Client 身份。规范明确规定：
   - JWT 必须包含 `iss`、`aud`（必须严格等于被调用的 CDS Service 端点 URL）、`exp`、`iat`、`jti`（防重放 nonce），可选 `tenant` 与头部 `jku`（JWKS URL），服务端应维护 `iss` 与 `jku` 白名单；
   - **严禁使用 `none` 或任何对称签名算法（明确禁止所有 HMAC 算法）**，因为共享私钥无法建立单向可审计的客户端身份信任；规范推荐 `ES384` 与 `RS384`（来源：[CDS Hooks v2.0.1 - Security and Safety](https://cds-hooks.hl7.org/index.html)）。
3. **Prefetch 模板受限子集与回查权衡**：为减轻 EHR 负担，规范要求 `prefetch` 模板仅可使用受限 FHIR 查询子集：按 ID 读取、按类型搜索、资源引用、token 仅限相等与 `:in`、日期仅限 `eq/lt/gt/ge/le`、`_count` 与 `_sort`。若 EHR 未满足 `prefetch`，服务需凭 `fhirAuthorization` 回查 `fhirServer`（来源：[CDS Hooks v2.0.1 - Prefetch query restrictions](https://cds-hooks.hl7.org/index.html)）。
4. **卡片内嵌 SMART 链接与 `autolaunchable`**：Card 的 `links` 支持 `type: "absolute"` 或 `type: "smart"`。当 `type: "smart"` 时，可附带 `appContext` 字符串，由 EHR 在拉起 SMART 应用时随 OAuth 令牌响应透传给应用；2.0.1 引入可选 `autolaunchable` 机制允许客户端自动拉起应用，但最终是否允许自动拉起完全由 HIS/CDS Client 决定（来源：[CDS Hooks v2.0.1 - Link & Considerations for autolaunchable](https://cds-hooks.hl7.org/index.html)）。
5. **过期提示更新与安全限制**：若客户端持久化卡片，同一服务可通过在 Discovery 中声明同 `id` 绑定多个 Hook，在后续 Hook 调用时用新卡片替换旧卡片（规范将其标为 STU Note，说明性能与临床安全仍在权衡）；浏览器直连模式存在 CORS 风险，规范明确提示需收紧来源策略（来源：[CDS Hooks v2.0.1 - Update stale guidance & CORS](https://cds-hooks.hl7.org/index.html)）。
6. **同步阻塞与超时现实**：CDS Hooks 2.0.1 规范正文未强制写出固定超时秒数（直接全文检索 `timeout` 计数为 0），但因调用位于同步诊中交互路径（打开病历、勾选/签署医嘱），行业 EHR 客户端普遍期望亚秒级（<1s）响应并设 5–10 秒硬超时，超时直接丢弃卡片以防阻塞诊疗（来源：规范正文检索 [CDS Hooks v2.0.1](https://cds-hooks.hl7.org/index.html)；工程超时数值仅据搜索摘要，未在规范正文核实）。

### 值得借鉴（判断）

- **作为 `cds` 模块的轻量同步入站适配器**：被研究系统已有确定性 `cds` 模块（零外部 LLM 依赖的临床风险算子、组套预筛、双层事中质控，见 `docs/architecture/system.md`），其毫秒级计算特性与 CDS Hooks 的同步低延迟要求完全匹配。可在未来面对支持 CDS Hooks 的 HIS 时，用薄适配层把确定性规则与缓存的智能体草稿摘要暴露为 `POST /cds-services/{id}`。
- **用 `Card + SMART Link(appContext)` 串联“轻提示 → 深交互”**：CDS Hooks 卡片负责在 HIS 原生界面给出高信噪比警示与“一键跳转”，点击后借 `appContext`（或国内自定义拉起票据的 `intent`/`contextRef`）无缝打开被研究系统的专科工作台或待签批变更集界面，避免在 HIS 原生弹窗内塞入重度对话 UI。
- **借鉴其 JWT 安全规范强化自定义协议**：CDS Hooks 明确禁止 HMAC 对称签名用于跨系统信任、强制 `aud` 绑定精确端点、强制 `jti` 防重放及 `iss`/`jku` 白名单，可直接用于加固被研究系统 L2/L3 的外部调用鉴权与回写回调校验。
- **借鉴 Feedback 的幂等容忍设计**：Feedback 端点允许同一卡片被重复提交的特性提示被研究系统的质控/否决理由采集接口必须以 `(cardUuid, outcome, suggestionId)` 做幂等去重。

### 不应借鉴或不适配（判断）

- **绝不能在同步 CDS Hooks 请求路径中直接触发 `pi-durable` LLM 推理**：`pi-durable` 属于长耗时异步智能体会话（且存在模型流式延迟与控制阻塞），直接挂在 `patient-view` / `order-sign` 同步钩子后会频繁触发 HIS 客户端 5–10 秒超时并拖慢单节点进程并发；若接入 CDS Hooks，只应返回**确定性规则结果**或**已由后台事件驱动预计算并落库的待审变更集摘要**。
- **禁止使用 `systemActions`**：`systemActions` 允许无人工确认自动修改医嘱/资源，与被研究系统“智能体只能提交待医生签批的变更集、严禁未经人类确认自动落盘高危写入”的核心红线直接冲突。
- **R4/R5 版本错位**：CDS Hooks 2.0.1 基于 FHIR R4（4.0.1），其 `prefetch` 与 `context.draftOrders` 为 R4 结构；若被研究系统内部固定 FHIR R5 `5.0.0`，接入 R4 CDS Client 时必须在适配层做显式版本映射，绝不可把 R4 载荷直通写入 R5 Resource Store。

---

## 3. FHIR R5 Subscriptions 框架与 Subscriptions R5 Backport IG

### 版本与许可证

- **FHIR R5 Topic-Based Subscriptions Framework（事实）**：属于 FHIR R5 `5.0.0` 核心规范（`hl7.fhir.core#5.0.0`，生成日期 `2023-03-26`，规范章节 3.9，当前章节标注 `Maturity Level: 0 / Standards Status: Draft`）。FHIR 核心规范采用 **CC0 1.0** 奉献至公有领域（来源：[FHIR R5 Subscriptions](https://hl7.org/fhir/R5/subscriptions.html)、[FHIR R5 License](https://hl7.org/fhir/R5/license.html)）。
- **Subscriptions R5 Backport IG（事实）**：当前正式发布版本为 `1.1.0`（STU 1.1，发布包 `hl7.fhir.uv.subscriptions-backport#1.1.0`，发布日期 `2023-01-11`，基于 FHIR R4B `4.3.0` 并覆盖 R4 `4.0.1` 与 R4B）；另有 `1.2.0-ballot`（`2023-12-18`）尚未正式发布。机读 IG 元数据声明许可证为 `CC0-1.0`，版权 `HL7 FHIR Infrastructure WG`（来源：[Backport Home](https://hl7.org/fhir/uv/subscriptions-backport/index.html)、[package-list.json](https://hl7.org/fhir/uv/subscriptions-backport/package-list.json)、[ImplementationGuide JSON](https://hl7.org/fhir/uv/subscriptions-backport/ImplementationGuide-hl7.fhir.uv.subscriptions-backport.json)）。

### 架构要点（事实）

1. **三元解耦模型（Topic-Based）**：取代了 R4 时代按任意搜索条件触发的高开销模型，将事件机制拆分为三个资源：
   - **`SubscriptionTopic`**（服务端发布，由规范 canonical URL 标识）：定义“什么事件”触发（资源增改删或条件满足）、允许客户端使用哪些过滤参数，以及通知可携带的关联资源形状；
   - **`Subscription`**（客户端创建）：引用 Topic canonical URL，填写允许范围内的过滤条件、投递通道（`rest-hook`、`websocket`、`email`、`message` 或扩展通道）、端点地址与载荷级别；
   - **`SubscriptionStatus`**（随通知 Bundle 首条目或 `$status` 运算返回）：携带订阅状态（`requested`/`active`/`error`/`off`/`entered-in-error`）、通知类型（`handshake`/`heartbeat`/`event-notification`/`query-status`/`query-event`）、单调序号 `eventsSinceSubscriptionStart` 与 `notificationEvent`（含 `eventNumber`、`timestamp`、`focus` 引用）（来源：[FHIR R5 Subscriptions](https://hl7.org/fhir/R5/subscriptions.html)）。
2. **三种载荷级别与隐私权衡**：支持 `empty`（仅通知“有事发生”）、`id-only`（含事件序号与资源 URL/ID，客户端再凭授权拉取）、`full-resource`（内嵌完整资源）；规范明确提示在客户端便利性与敏感数据外泄风险之间权衡（来源：[Backport Payload Types](https://hl7.org/fhir/uv/subscriptions-backport/payloads.html)）。
3. **非保证投递（Best-Effort）与显式缺口检测/恢复机制**：
   - 规范明确声明：**除非特定通道另行约定，Subscriptions 框架默认仅提供尽力而为（best-effort）投递，不承诺必达、不保证严格顺序、可能丢包或重复**（来源：[FHIR R5 Subscriptions](https://hl7.org/fhir/R5/subscriptions.html)）。
   - 为弥补不可靠投递，规范定义了完整的端到端活性与补齐闭环：**`handshake`**（建链验活）→ **`heartbeat`**（静默期保活）→ **`eventsSinceSubscriptionStart` 序列号缺口检测**（如上次收到 21，本次收到 23，等待短暂乱序窗口后判定丢失 22）→ **`$status`** 查询错误码与状态 → **`$events`**（可选运算，按序号范围拉取历史漏收事件）或回退全量查询对账（来源：[FHIR R5 Subscriptions §3.9.10](https://hl7.org/fhir/R5/subscriptions.html)）。
   - 服务端状态机：推送失败置为 `error` 并记录 `SubscriptionStatus.error`，持续失败可置为 `off` 停止投递，避免无止境重放压垮订阅方（来源：[FHIR R5 Subscriptions §3.9.10](https://hl7.org/fhir/R5/subscriptions.html)）。
4. **R4 Backport 差异编码**：在 FHIR R4（`4.0.1`）中不存在 `SubscriptionTopic` 和 `SubscriptionStatus` 资源，因此 Backport IG 1.1.0 规定：R4 不要求服务端托管 `SubscriptionTopic` 资源（仅通过扩展引用 canonical URL），`Subscription` 通过扩展表达 topic/filter/payload/heartbeat，通知封装为 `Bundle(type=history)`，首条目为遵循 `Backport SubscriptionStatus Profile` 的 **`Parameters` 资源**；R4B（`4.3.0`）则可直接使用 `SubscriptionTopic` 与 `SubscriptionStatus` 资源（来源：[Backport Components](https://hl7.org/fhir/uv/subscriptions-backport/components.html)）。

### 值得借鉴（判断）

- **直接对齐被研究系统的 `persistent outbox` 与 4 个 Feed 端口**：`patient-encounter-feed`、`service-request-feed`、`diagnostic-report-feed`、`critical-alert-status` 的本质正是“主题化事件订阅”。FHIR R5 Subscriptions 的 `handshake` + `heartbeat` + `eventsSinceSubscriptionStart` 序列缺口检测 + `$events` 窗口补拉协议，恰好补齐了单纯 HTTP webhook 无法察觉静默丢消息或乱序的短板，且与 SQLite 单进程架构零冲突（仅需在本地保存每个订阅源的 `last_event_number` 水位与去重键）。
- **优先采用 `id-only` 或最小必要载荷拉取模式**：在 `live` 院内集成中，对 `diagnostic-report-feed` 等端口优先使用 `id-only` 通知再回查最新权威版本，既降低推送总线泄露敏感字段的面，又天然规避了旧版本乱序覆盖新版本的问题（拉取时总能拿到最新版本号）。
- **R5 原生与 R4 Backport 双客户端适配**：若医院已部署 R4 FHIR 中台（例如基于 Medplum/HAPI FHIR R4），Backport IG 1.1.0 是现成的低成本订阅协议，只需在入口适配器解析 `Bundle(type=history) + Parameters` 并转换为内部统一 R5 领域事件即可。

### 不应借鉴或不适配（判断）

- **不应在被研究系统内部实现通用任意条件的 `SubscriptionTopic` 规则引擎**：FHIR R5 Subscriptions 规范目前本身处于 `Maturity Level 0 (Draft)`，且完整实现任意 FHIRPath 触发器计算会在 SQLite 单写者事务内引入不可控开销；被研究系统对外若提供订阅（或对内触发 `DomainEventBus`），只应暴露固定白名单主题（如危急值、报告终审、变更集签批），不开放任意动态主题定义。
- **不适合承担高实时硬保证的强事务指令（如 `charge-capture`、`external-clinical-write`）**：由于框架默认 best-effort、不保证一次性和顺序性，绝不能替代基于幂等键 + Saga + 同步/对账确认的写命令通道。

---

## 4. HL7 v2.x 与 MLLP 传输

### 版本与许可证

- **当前发布版本（事实）**：HL7 v2.x 最新规范版本为 **Version 2.9**（发布于 `2019-12-06`，Normative；目录状态标为 Retired 并转向维护态，国际生产医院仍以 v2.5.1 / v2.6 为主流；仅据搜索摘要，未读官方 Product Brief 原文）。配套权威映射规范 **HL7 Version 2 to FHIR IG** 当前发布版本为 **`1.0.0`（STU 1）**（`hl7.fhir.uv.v2mappings#1.0.0`，生成日期 `2025-10-07`，基于 FHIR R4 `4.0.1`，以 v2.9 为起点涵盖历史常用段与编码）。传输规范 **HL7 v3 Transport Specification – MLLP, Release 2**（Product ID 55，规范状态已 Retired；仅据搜索摘要，未读原文）（来源：[HL7 v2-to-FHIR v1.0.0](https://hl7.org/fhir/uv/v2mappings/index.html)、[HL7 v2.9 Product Brief](https://www.hl7.org/implement/standards/product_brief.cfm?product_id=185)（仅据搜索摘要））。
- **许可证与版权（事实）**：HL7 v2.x 规范文本受 HL7 International 版权与知识产权政策约束（实现/商用分发条款以 HL7 IP 政策为准，仅据搜索摘要）；**HL7 v2-to-FHIR IG 1.0.0** 机读元数据声明许可证为 **`CC0-1.0`**，页面标注 `Copyright (c) 2025, HL7 International, Inc.`（来源：[v2mappings ImplementationGuide JSON](https://hl7.org/fhir/uv/v2mappings/ImplementationGuide-hl7.fhir.uv.v2mappings.json)）。

### 架构要点（事实）

1. **核心院内消息族**：
   - **`ADT`（患者管理）**：如 `ADT^A01`（入院/就诊）、`ADT^A02`（转科/转床）、`ADT^A03`（出院）、`ADT^A05`（预入院）、`ADT^A06`（门转住）、`ADT^A08`（信息更新）、`ADT^A11`（取消入院）、`ADT^A17`（互换床位）、`ADT^A40`（患者主索引合并）（来源：[v2-to-FHIR Message Maps](https://hl7.org/fhir/uv/v2mappings/message_maps.html) 及搜索摘要）；
   - **`ORM^O01` / `OML^O21`（医嘱与检验申请）**：`ORM^O01` 为传统通用医嘱消息，`OML^O21` 为现代检验专用医嘱消息（支持按标本/容器组织多项申请）（来源：[v2-to-FHIR Message Maps](https://hl7.org/fhir/uv/v2mappings/message_maps.html)）；
   - **`ORU^R01`（检查检验观测结果）**：承载 LIS/RIS/心电/病理结果回报，核心段层次为 `PID` → `PV1` → `ORC` → `OBR`（报告/申请单级）→ 多个 `OBX`（单项观测结果级）→ `NTE`（备注）（来源：[ORU_R01 to Bundle Map](https://hl7.org/fhir/uv/v2mappings/ConceptMap-message-oru-r01-to-bundle.html)）；
   - **`MDM^T02`**：文档状态变更与内容通知（来源：[v2-to-FHIR Message Maps](https://hl7.org/fhir/uv/v2mappings/message_maps.html)）。
2. **MLLP 传输与帧定界**：基于 TCP 长连接，采用极简字节帧封装：起始块 `<0x0B>`（VT）+ HL7 v2 消息正文（段间以 `<0x0D>` CR 分隔）+ 结束块 `<0x1C><0x0D>`（FS + CR）。协议无内建 TLS（需外层 TLS 隧道或院内隔离网），依赖应用层同步 `ACK`（含 `MSH-10` Message Control ID 与 `MSA-1` 应答码）确认接收（仅据搜索摘要，MLLP 规范原文未读；IHE Appendix C 确认基于 HL7 2.5 剖面约定，来源：[IHE ITI TF Vol2 Appendix C](https://profiles.ihe.net/ITI/TF/Volume2/ch-C.html)）。
3. **关键事实——结果修订、更正与撤回在 v2 与 FHIR R5 中的非对称映射**：
   直接核验 HL7 官方 `v2-to-FHIR 1.0.0` 的两张 ConceptMap 与 FHIR R5 `DiagnosticReport.status` 值集，揭示了一个极易踩坑的协议陷阱：
   - **报告级 `OBR-25`（HL7 Table 0123）→ `DiagnosticReport.status`**：
     - `O` / `I` / `S` → `registered`；`R` → `partial`；`P` → `preliminary`；`F` → `final`；**`C`（Corrected, final）→ `corrected`**；`X`（Order canceled）→ `cancelled`；
     - **致命缺失**：Table 0123 中 **`A` 的含义是 “Some, but not all, results available”（部分结果可用，绝不是 Amended！）**，且 Table 0123 **没有直接对应 FHIR `amended`、`appended` 或 `entered-in-error` 的标准码**（`A`/`M`/`N`/`Y`/`Z` 在官方 ConceptMap 中均为 `not mapped`）（来源：[Table HL70123 to DiagnosticReport Status Map](https://hl7.org/fhir/uv/v2mappings/ConceptMap-table-hl70123-queries-to-diagnostic-report-status.html)）。
   - **观测项级 `OBX-11`（HL7 Table 0085）→ `Observation.status`**：
     - `P` → `preliminary`；`F` → `final`；`X` → `cancelled`；
     - **`A`（Amended based on Placer demographic/context adjustments）→ `amended`**；
     - **`C`（Correction replacing a final result）→ `corrected`**；
     - **`D`（Deletes the OBX record）→ `entered-in-error`**；
     - **`W`（Post original as wrong, e.g., wrong patient）→ `entered-in-error`**；
     - `B`（Appended Report，终审后追加补充说明但原值未变）与 `V`（Verified）、`U`（状态升级为 final 且不重传原值）在 Observation 映射中均为 `not mapped`（因 FHIR `Observation.status` 无 `appended` 枚举，而 FHIR R5 `DiagnosticReport.status` 明确定义了 `amended`、`corrected`、`appended`、`entered-in-error` 四个终审后状态）（来源：[Table HL70085 to Observation Status Map](https://hl7.org/fhir/uv/v2mappings/ConceptMap-table-hl70085-to-observation-status.html)、[FHIR R5 DiagnosticReport Status](https://hl7.org/fhir/R5/valueset-diagnostic-report-status.html)）。

### 值得借鉴（判断）

- **在 `diagnostic-report-feed` 端口实现“双字段 + 历史状态感知”的修订状态机**：接入医院 LIS/RIS 的 `ORU^R01` 时，**严禁只看 `OBR-25`**；适配器必须同时解析 `OBR-25`（Table 0123）与全部子段 `OBX-11`（Table 0085），并结合本地 SQLite 中该申请单/报告已持久化的前置状态综合判定 FHIR R5 `DiagnosticReport.status`：
  - 若 `OBR-25=C` 或任一子项 `OBX-11=C` → `corrected`；
  - 若子项出现 `OBX-11=A`（无 `C`）→ `amended`；若出现 `OBX-11=B` → `appended`；
  - 若子项出现 `OBX-11=D/W`，或已进入 `final` 后再收到 `OBR-25=X` → 映射为 **`entered-in-error`**（并触发危急值撤销与临床已阅重提醒，而非直接物理删除原记录）；若从未进入 `final` 就收到 `OBR-25=X` → `cancelled`。
- **用 `(MSH-3, MSH-4, MSH-10)` 做传输层去重，用 `(ORC-2 Placer Order Number, ORC-3 Filler Order Number, OBR-7/OBR-22)` 做业务级幂等与版本防回退**：MLLP 重发常换新 `MSH-10` 却携带旧状态快照，因此业务幂等绝不能只靠 `MSH-10`，必须叠加业务主键与时间戳/状态单调序校验（例如拒绝让过期的 `P` 覆盖本地已提交的 `F`/`C`）。
- **单进程 Node.js 挂载 MLLP 监听器的隔离策略**：若在 `live` 模式启用原生 MLLP 入站（或对接院内集成引擎转发的 HTTP 桥接），必须遵守“收包即落原始入站暂存表/队列并立即回 `AA` ACK，再由事务外异步消费者逐条转译执行 `CommandExecutor`”，避免在 MLLP TCP 回调中阻塞 SQLite 写锁或因下游慢导致上游 HIS/LIS 队列积压。

### 不应借鉴或不适配（判断）

- **不应在被研究系统核心内核中引入 HL7 v2 通用编解码/ESB 引擎**：HL7 v2 存在大量厂商方言（Z-segments、GBK/UTF-8 编码混用、非标 `OBX-11`/`OBR-25` 滥用）。如果医院已有院内集成引擎（如 Mirth/NextGen Connect、Rhapsody 或国产 ESB），应优先让集成引擎终结 MLLP 并转为 HTTP/JSON 窄端口调用；仅在无集成引擎的科室直连场景下，将极简 MLLP 适配器作为独立可选 `optional` 模块挂载。
- **不应用 `ORM^O01` 作为主动回写医嘱的首选协议**：`ORM^O01` 缺少细粒度业务校验与乐观锁语义，L3 回写应优先走医院 HIS 提供的幂等 HTTP/WebService 医嘱草稿接口或受控集成平台服务，避免向 HIS 裸发无状态 v2 医嘱消息引发重复开单或计费错乱。

---

## 5. IHE 互操作规范族（PIX/PDQ、PIXm/PDQm、ATNA、MHD/XDS）

### 版本与许可证

- **IHE IT Infrastructure (ITI) Technical Framework（事实）**：核心最终文本为 **Revision 20.2**（发布日期 `2025-11-11`，Final Text，HTML 在线版；其中 Vol 1 Ch 5 PIX、Ch 8 PDQ、Ch 9 ATNA 标注 Rev 20.0 `2023-08-04`，Ch 10 XDS.b 与 Vol 2 `ITI-20` 标注 Rev 20.2 `2025-11-11`）（来源：[IHE ITI TF Vol 1](https://profiles.ihe.net/ITI/TF/Volume1/index.html)）。
- **FHIR 移动/轻量规范族（事实）**：
  - **PIXm**：当前发布版 **`3.1.0`**（Trial-Implementation，Active as of `2025-11-04`，`ihe.iti.pixm#3.1.0`，基于 FHIR R4 `4.0.1`）（来源：[IHE PIXm v3.1.0](https://profiles.ihe.net/ITI/PIXm/index.html)）；
  - **PDQm**：当前发布版 **`3.2.0`**（Trial-Implementation，Active as of `2025-11-04`，`ihe.iti.pdqm#3.2.0`，基于 FHIR R4 `4.0.1`）（来源：[IHE PDQm v3.2.0](https://profiles.ihe.net/ITI/PDQm/index.html)）；
  - **MHD**：当前发布版 **`4.2.5`**（Publication，Active as of `2026-10-18`，`ihe.iti.mhd#4.2.5`，基于 FHIR R4 `4.0.1`）（来源：[IHE MHD v4.2.5](https://profiles.ihe.net/ITI/MHD/index.html)）；
  - **BALP**（RESTful ATNA 审计内容伴生规范）：当前发布版 **`1.1.4`**（Trial-Implementation，Active as of `2025-10-31`，`ihe.iti.balp#1.1.4`，基于 FHIR R4 `4.0.1`）（来源：[IHE BALP v1.1.4](https://profiles.ihe.net/ITI/BALP/index.html)）。
- **许可证与版权（事实）**：IHE Technical Framework 正文依据 [IHE General Introduction Ch 9](https://profiles.ihe.net/GeneralIntro/ch-9.html) 授予不可撤销、全球性、永久、免版税的非排他复制与分发许可（不含底层第三方标准如 HL7/DICOM 版权）；FHIR IG 机读元数据中 MHD `4.2.5` 与 BALP `1.1.4` 声明为 **`CC-BY-4.0`**，PIXm/PDQm 历史 IG JSON 声明为 `CC-BY-SA-4.0`（3.1.0/3.2.0 对应最新 JSON 路径未单独核实）（来源：[IHE General Intro Ch 9](https://profiles.ihe.net/GeneralIntro/ch-9.html)、[MHD JSON](https://profiles.ihe.net/ITI/MHD/ImplementationGuide-ihe.iti.mhd.json)、[BALP JSON](https://profiles.ihe.net/ITI/BALP/ImplementationGuide-ihe.iti.balp.json)）。

### 架构要点（事实）

1. **患者主索引与交叉引用：PIX/PDQ（HL7 v2）vs PIXm/PDQm（FHIR REST）**：
   - **PIX**（ITI TF Vol 1 Ch 5）：跨多标识域维护患者 ID 映射，不规定具体匹配算法；事务包含 `ITI-8`（Patient Identity Feed，HL7 v2 ADT）、`ITI-9`（PIX Query）、`ITI-10`（PIX Update Notification，当发生合并/变更时通知消费方）及 HL7 v2/v3 扩展 `ITI-30`（来源：[IHE PIX Ch 5](https://profiles.ihe.net/ITI/TF/Volume1/ch-5.html)）。
   - **PDQ**（ITI TF Vol 1 Ch 8）：按人口学条件检索患者及可选就诊信息，事务为 `ITI-21`（HL7 v2 人口学查询）与 `ITI-22`（含就诊信息查询）（来源：[IHE PDQ Ch 8](https://profiles.ihe.net/ITI/TF/Volume1/ch-8.html)）。
   - **PIXm / PDQm**：面向轻量 Web/移动端的 RESTful 替代。PIXm 定义 `[ITI-83]`（Patient Identity Cross-reference Query，`$ihe-pix` 运算）与 `[ITI-104]`（Patient Identity Feed FHIR，支持建/改/删）；PDQm 定义 `[ITI-78]`（FHIR `Patient` Search）与 `[ITI-119]`（Patient Demographics Match，`$match` 运算）（来源：[IHE PIXm](https://profiles.ihe.net/ITI/PIXm/index.html)、[IHE PDQm](https://profiles.ihe.net/ITI/PDQm/index.html)）。
2. **审计与节点认证：ATNA + RESTful ATNA + BALP**：
   - **ATNA**（ITI TF Vol 1 Ch 9）：定义安全节点/安全应用四要素——节点认证（双向 TLS）、用户认证、安全通信加密与集中审计日志；核心事务为 `[ITI-19]`（Node Authentication）、`[ITI-20]`（Record Audit Event，原基于 Syslog/RFC 3881/DICOM Part 15，经 RESTful ATNA 更新后支持 FHIR `AuditEvent` 上报）以及 `[ITI-81]`（Retrieve ATNA Audit Event，FHIR `AuditEvent` 检索，Trial Implementation）（来源：[IHE ATNA Ch 9](https://profiles.ihe.net/ITI/TF/Volume1/ch-9.html)、[ITI-20](https://profiles.ihe.net/ITI/TF/Volume2/ITI-20.html)、[ITI-81](https://profiles.ihe.net/ITI/TF/Volume2/ITI-81.html)）。
   - **BALP**：提供面向 FHIR RESTful 读写、OAuth/SAML 令牌与隐私披露的可复用 `AuditEvent` 审计模式，补齐了纯 ATNA 只管传输管道、不管细粒度 REST 审计内容的缺口（来源：[IHE BALP](https://profiles.ihe.net/ITI/BALP/index.html)）。
3. **临床文档共享：XDS.b（SOAP/ebXML）vs MHD（FHIR REST）**：
   - **XDS.b**（ITI TF Vol 1 Ch 10）：面向“亲和域（Affinity Domain）”跨机构文档共享，区分文档注册库（Registry，存元数据）与文档存储库（Repository，存原始文档如 CDA/PDF），核心事务基于 SOAP/ebXML RIM：`ITI-41`（Provide and Register）、`ITI-42`（Register）、`ITI-18`（Registry Stored Query）、`ITI-43`（Retrieve Document Set）等（来源：[IHE XDS.b Ch 10](https://profiles.ihe.net/ITI/TF/Volume1/ch-10.html)）。
   - **MHD**：轻量 RESTful 文档访问层（常作为 XDS.b 前置网关），使用 FHIR `DocumentReference`、`List`（SubmissionSet）与 `Binary`，定义 `[ITI-65]`（Provide Document Bundle）、`[ITI-66]`（Find Document Lists）、`[ITI-67]`（Find Document References）、`[ITI-68]`（Retrieve Document）、`[ITI-105]`（Simplified Publish）与 `[ITI-106]`（Generate Metadata）（来源：[IHE MHD](https://profiles.ihe.net/ITI/MHD/index.html)）。

### 值得借鉴（判断）

- **PIX/PIXm 的多域标识符交叉引用思想 → `patient-encounter-feed` 端口**：医院内门诊号、住院号、LIS 样本患者号、医保个人编号常属不同标识域（Assigning Authority），且存在患者合并（如急诊无名氏合并至实名档案）。被研究系统已有 `Identifier` + `system` URI 规范（`docs/architecture/storage.md`），应借鉴 PIX/PIXm 在端口边界维护 `(domain_system, external_patient_id) -> internal_patient_logical_id` 交叉映射表，并显式处理类似 `ITI-10` / `ADT^A40` 的合并事件（避免合并后形成双档案或错绑历史检查报告）。
- **RESTful ATNA（`ITI-20`）+ BALP 模式 → 升级既有 `audit_log` / `AuditEvent` 投影**：被研究系统已有 append-only `audit_log` 与只读 `AuditEvent` 投影（`docs/architecture/security-and-reliability.md`），且明确指出当前尚未记录 `client`、`delegator`、普通读取与错误码；在 `live` 院内部署对接集中审计日志库时，采用 BALP 的 OAuth/代理主体（区分登录医生 vs 智能体代表执行）字段模式与 RESTful `ITI-20` 异步外发（经现有 `persistent outbox`），成本极低且无需引入传统 Syslog/XML 栈。
- **MHD（`ITI-67` / `ITI-68` / `ITI-105`）思想 → `external-evidence-source` 与 `external-clinical-write`（文书归档）**：专科智能体在读取外院/本院历史 CDA/PDF 病历或向医院电子病历文档库回写已签批结构化文书（如专科随访小结/会诊意见）时，MHD 的 `DocumentReference`（元数据索引）与正文分离模型非常契合被研究系统 `BlobStorePort` + SQLite 元数据分离的存储架构。

### 不应借鉴或不适配（判断）

- **不应实现完整 IHE XDS.b（SOAP + ebXML RIM + Registry/Repository 双服务拓扑）**：XDS.b 是面向区域多机构亲和域的重型 SOAP/XML 基础设施，与单进程 Node.js（Hono）+ SQLite 单实例定位严重背离；若医院底层恰好是 XDS.b（或国产类 XDS 文档库），应由外围网关或独立适配器做协议终结，不进核心代码。
- **不应把被研究系统建设成院内 EMPI（PIX Manager）权威源**：在 `live` 模式下，医院既有 EMPI / HIS 才是患者身份权威源，被研究系统仅作 **PIX Consumer / PDQ Consumer**（只消费、缓存映射与响应合并通知，绝不反向裁决全院主索引）。
- **IHE FHIR Profile 全部基于 R4（4.0.1）**：PIXm 3.1.0、PDQm 3.2.0、MHD 4.2.5、BALP 1.1.4 均基于 R4，不可直接将其 StructureDefinition 加载进被研究系统的 R5 `5.0.0` 存储与校验链路，只能借鉴交互契约或在边界适配层转译。

---

## 6. 中国卫生信息技术标准（WS/T 447、WS/T 500 及交互演进 WS/T 846）

> 说明：本节严格限定于技术架构、交互服务模型与文档数据结构，不涉及任何测评体系、合规审查或监管政策分析。由于国家卫生健康委员会官网（`nhc.gov.cn`）返回 `HTTP 412` 无法直接拉取标准全文 PDF，以下凡标注“仅据搜索摘要，未读原文”的条目均来自公开检索摘要，具体 WSDL/XSD 细节标注为“未核实”。

### 版本与许可证

- **WS/T 447-2014《基于电子病历的医院信息平台技术规范》（事实，仅据搜索摘要，未读原文）**：推荐性中华人民共和国卫生行业标准，由原国家卫生计生委发布（`2014-05-30` 发布，`2014-10-01` 实施）（官方通告链接：[nhc.gov.cn](https://www.nhc.gov.cn/wjw/s9497/201406/a2014514701f4e76b14f3446f6318937.shtml)，页面抓取遇 HTTP 412 未读正文）。
- **WS/T 500-2016《电子病历共享文档规范》（共 53 个部分，WS/T 500.1-2016 至 WS/T 500.53-2016）（事实，仅据搜索摘要，未读原文）**：由原国家卫生计生委以国卫通〔2016〕12号发布（官方通告链接：[nhc.gov.cn](https://www.nhc.gov.cn/fzs/c100048/201609/838b5c270b834ca98779e65e41789d8f.shtml)，页面抓取遇 HTTP 412 未读正文）。
- **相关技术演进——WS/T 846—2024《医院信息平台交互标准》（共 11 个部分，WS/T 846.1—2024 至 WS/T 846.11—2024）（事实，仅据搜索摘要，未读原文）**：由国家卫生健康委员会于 `2024-10-28` 发布、`2025-04-01` 施行，将医院信息平台交互服务系统化拆分为 11 项独立交互标准（官方通告链接：[nhc.gov.cn](https://www.nhc.gov.cn/wjw/zcwjtg/202411/308603c60d554dd49052b5bfb3a9d391.shtml)，页面抓取遇 HTTP 412 未读正文）。
- **许可证（事实）**：属于中国推荐性卫生行业标准（`WS/T`），非开源软件许可证体系；标准文本版权与再分发受中国国家/行业标准出版发行规定约束（具体再分发许可条款未核实）。

### 架构要点（事实，仅据搜索摘要，未读原文）

1. **WS/T 447-2014 平台集成拓扑与交互模式**：
   - 定位以电子病历为核心的医院信息平台（HIP），技术参考架构普遍采用 **SOA / ESB（企业服务总线）** 模式，连接院内 HIS、EMR、LIS、PACS/RIS 等业务系统及外部区域平台（来源：搜索摘要）。
   - 交互协议栈：核心服务接口基于 **HTTP/HTTPS + SOAP WebService**，交互消息封装采用 **HL7 v3 XML（RIM 模型）**（来源：搜索摘要）。
   - 四大类交互服务模式：
     1. **基础服务**：主数据/术语字典服务与患者主索引（EMPI）身份注册/查询（借鉴 IHE PIX/PDQ 与 HL7 v3 如 `PRPA_IN201301UV02`）；
     2. **电子病历整合服务**：面向门急诊/住院诊疗过程的数据注册、订阅与检索；
     3. **电子病历档案服务**：借鉴 IHE XDS 理念，围绕临床文档库提供**文档注册（Register）→ 检索（Retrieve/Query）→ 订阅推送（Subscribe/Notification）**机制；
     4. **跨区域平台交互服务**（来源：搜索摘要；具体 WSDL 操作名、错误码枚举与超时指标未核实）。
2. **WS/T 846-2024 的 11 分部交互域拆分**：将原平台交互能力细分为总则（.1）、个人信息（.2）、机构（.3）、人员（.4）、术语（.5）、文档注册查询（.6）、就诊（.7）、医嘱（.8）、申请单（.9）、预约（.10）、状态信息（.11）共 11 个部分；其底层传输是否已由纯 SOAP/HL7 v3 扩展支持 REST/JSON，因未读标准正文，**未核实**（来源：搜索摘要）。
3. **WS/T 500-2016 的 53 类 CDA 共享文档模型**：
   - 基于 **HL7 CDA Release 2（R2）** 进行本土化模板约束，根注册模型为 `POCD_MT000040`，严格划分**文档头（Header：文档唯一 ID、类型码、患者/作者/机构参与者、关联就诊）**与**文档体（Body：结构化 Section 与 Entry）**（来源：搜索摘要）。
   - 覆盖 53 类临床文档，包括病历概要（.1）、门急诊病历（.2）、西药/中药处方（.4/.5）、检查报告（.6）、检验报告（.7）、治疗记录（.8）直至出院小结（.53）等（来源：搜索摘要）。
   - 采用国家统一 OID 命名体系（如卫生信息共享文档编码体系 `2.1.6.156.10011.2.4`，各模板有独立 `templateId/@root` 如 `2.1.6.156.10011.2.1.1.*`），数据元绑定 `WS 445` 电子病历基本数据集与 ICD-10 / LOINC / ICD-9-CM-3 编码（来源：搜索摘要；53 个部分逐项 OID 与 XPath 约束未核实）。

### 值得借鉴（判断）

- **这是中国公立医院 `live` 落地最现实的院内既成接口面**：与欧美医院普遍具备 FHIR/SMART/CDS Hooks 不同，中国二、三级医院信息平台（ESB）最常现成提供的就是符合 WS/T 447（及逐步演进的 WS/T 846）的服务编目与 WS/T 500 CDA 共享文档。被研究系统的 11 个窄端口几乎可以与 WS/T 846 的 11 分部逐一呼应（如 `staff-identity` ↔ .4 人员服务、`patient-encounter-feed` ↔ .2 个人 + .7 就诊、`service-request-feed` ↔ .9 申请单、`diagnostic-report-feed` ↔ .6 文档 + WS/T 500.6/.7、`medication-list` ↔ .8 医嘱 + WS/T 500.4/.5、`critical-alert-status` ↔ .11 状态服务）。
- **“文档模型（CDA）与事件消息分离”的解析边界**：WS/T 500 的检查/检验/门急诊病历/出院小结 CDA 文档本身具备极高的临床语义结构化程度，且作为不可变快照存储于医院 CDR（临床数据中心）。被研究系统的 `external-evidence-source` 与 `diagnostic-report-feed` 适配器应优先支持解析关键 6–8 类 WS/T 500 CDA（.1 病历概要、.2 门诊病历、.4 西药处方、.6 检查报告、.7 检验报告、.53 出院小结），将其无损映射为内部只读外部来源档案（`Case Source` / 外部只读命名空间）或 FHIR R5 `DiagnosticReport`/`Observation`/`MedicationStatement`。
- **以“薄 SOAP/XML 适配网关”隔离复杂性**：建议在被研究系统外部或可选适配层中封装 WS/T 447 / WS/T 846 的 SOAP/HL7 v3 报文编解码，将 XML/OID/CDA 细节全部挡在 11 个窄端口之外，确保核心业务模块与 FHIR R5 内部存储保持纯粹的 TypeScript/Zod 契约。

### 不应借鉴或不适配（判断）

- **不应在系统内部采用 HL7 v3 RIM / CDA XML 作为存储或内部事件模型**：HL7 v3 与 CDA R2 的 XML 嵌套极深、Schema 维护成本高、与 TypeScript + Zod + FHIR R5 JSON + SQLite 单进程技术栈严重格格不入；系统内部已签署文书继续坚持 FHIR R5 `Composition`/`Bundle`/`Provenance` JSON，仅在对外对接医院 CDR 时做边界转换。
- **不应照搬 WS/T 447 的重型 ESB/SOA 中间件拓扑**：被研究系统明确约束为单 Node.js 进程 + SQLite WAL 单节点部署，绝不自建企业服务总线；院内集成时应作为轻量化消费者/提供者接入医院既有 ESB，或直接对接单院接口网关。
- **WS/T 447 / WS/T 500 缺少计费支付门禁与患者端交互定义**：`payment-gate-policy`、`charge-capture` 与 `patient-channel` 均不在 WS/T 447/500 核心覆盖范围内，不能强行套用临床文档标准，必须对接医院 HIS 计费接口与独立患者通道协议。

---

## 对比表

| 维度 | SMART App Launch | CDS Hooks | FHIR R5 Subscriptions / Backport | HL7 v2.x + MLLP | IHE（PIX/PDQ/m、ATNA、MHD/XDS） | WS/T 447 / WS/T 500（含 WS/T 846） |
| --- | --- | --- | --- | --- | --- | --- |
| **核验版本（2026-12-06）** | 2.2.0（STU 2.2，2024-04-30） | 2.0.1（STU 2 R2，2025-03-12）；3.0.0-ballot 投票中 | R5 5.0.0（2023-03-26，Draft）；Backport 1.1.0（2023-01-11） | v2.9（2019-12-06，摘要）；v2-to-FHIR 1.0.0（2025-10-07） | ITI TF Rev 20.2（2025-11-11）；PIXm 3.1.0、PDQm 3.2.0、MHD 4.2.5、BALP 1.1.4 | WS/T 447-2014、WS/T 500-2016（53部分）、WS/T 846-2024（11部分，摘要） |
| **许可证** | CC-BY-4.0 | CC-BY-4.0（正文）/ CC0-1.0（IG JSON） | CC0-1.0 | HL7 IP 政策（v2正文，摘要）；CC0-1.0（v2-to-FHIR） | IHE 免费分发许可；CC-BY-4.0（MHD/BALP） | 中国卫生行业标准（非开源许可） |
| **FHIR 基线** | R4 制品，兼容 DSTU2–R5 | R4 / R4B（R5 未明文声明） | R5 原生；Backport 覆盖 R4/R4B | 非 FHIR（v2-to-FHIR 基线 R4） | 传统为 v2/v3/SOAP；移动族为 R4 | 非 FHIR（HL7 v3 / CDA R2） |
| **传输与编码** | HTTPS + OAuth2 + OIDC + JSON | HTTPS + REST JSON | HTTPS `rest-hook` / WS / JSON | TCP MLLP（`0x0B..0x1C0D`）+ ER7 管道符 | MLLP / SOAP+ebXML / Syslog 或 FHIR REST | HTTP SOAP + HL7 v3 XML / CDA R2 XML（846 协议细节未核实） |
| **鉴权与安全** | OAuth2 + PKCE(S256) + `openid fhirUser` + Backend JWT | 非对称 JWT（推荐 RS384/ES384，禁 HMAC）+ `fhirAuthorization` | 通道自定义 Header/OAuth2 + 最小载荷 | 协议无内建鉴权/加密（依赖专线或 TLS 隧道） | ATNA 双向 TLS + IUA/OAuth + BALP 审计 | 依赖院内 ESB 网关/WS-Security（具体细节未核实） |
| **投递 / 顺序 / 修订语义** | 请求-响应；无切人同步 | 同步阻塞请求-响应；同 `id` 覆盖旧卡；Feedback 允许多次重复 | Best-effort；靠 `eventsSinceSubscriptionStart` 检漏 + `$events` 补拉 | TCP 保序 + 应用 ACK；修订分散在 `OBR-25` 与 `OBX-11` 且表意不对称 | PIX `ITI-10` 推合并；XDS/MHD 文档替换关系；ATNA 仅记审计 | 注册/检索/订阅模式；CDA 文档版本/替换头字段（细节未核实） |
| **国内医院现网渗透率（判断）** | 极低（主要见于跨国/科研试点） | 极低 | 极低（少数新建 FHIR 中台） | 中高（尤其 LIS/RIS/监护/集成引擎） | 理念渗透高（国内标准多派生自 IHE），原生端点少 | 极高（二三级医院集成平台与 CDR 事实底座） |
| **单进程 Node+SQLite 适配度（判断）** | 高（作为 Client 极轻） | 高（仅限确定性规则或预计算摘要） | 高（与 `outbox` / 水位表契合） | 中（需独立入站缓冲，忌阻塞写锁） | 移动族（PIXm/PDQm/MHD/BALP）高；XDS.b 低 | 边界适配器中；核心直用低（XML 过重） |

---

## 对目标架构的建议

### 一、逐项技术路线建议

| 标准 / 规范 | 采纳结论 | 核心理由（判断） |
| --- | --- | --- |
| **SMART App Launch 2.2.0** | **借鉴思想后自研主路径 + 保留可选兼容适配器** | 国内医院普遍无 SMART Authorization Server，不能作为唯一 L2 入口；但其 `LaunchContext`（`patient`/`encounter`/`need_patient_banner`/`intent`/`fhirContext`）与 Scopes v2 权限收敛语法较好，应沉淀为内部统一模型，并以可选插件兼容国际/具备 SMART 能力的 EHR。 |
| **CDS Hooks 2.0.1** | **借鉴思想后自研 + 可选 L2 适配面** | 适合把 `cds` 确定性引擎及后台预计算好的变更集提示投影给支持 CDS Hooks 的 HIS；严禁同步调 LLM、严禁启用 `systemActions`；其“禁用 HMAC、强制 `aud`/`jti`/JWKS”安全约束应直接用于系统所有跨系统 JWT 验签。 |
| **FHIR R5 Subscriptions + Backport 1.1.0** | **借鉴思想后自研事件消费契约 + 可选标准客户端** | R5 Subscriptions 仍为 Draft 且国内少见，但 `handshake` + `heartbeat` + 单调事件序号缺口检测 + `id-only` 回查 + 补拉对账范式，可直接固化为 4 个 Feed 端口的统一可靠性基线；对接 R4 FHIR 中台时可按 Backport 1.1.0 消费。 |
| **HL7 v2.x + MLLP** | **仅作可选边车/协议适配器（优先由院内集成引擎转 HTTP）** | 国内 LIS/RIS 与检验检查流高度依赖 v2；必须内置 `OBR-25 + OBX-11 + 本地前置状态` 的三元修订映射器处理 `amended`/`corrected`/`appended`/`entered-in-error`，并采用“先落暂存再异步执行 Command”保护 SQLite 单写者。 |
| **IHE PIX/PDQ & PIXm/PDQm** | **借鉴多域映射与合并语义后自研（仅做 Consumer）** | 绝不自建院内 EMPI，但在 `patient-encounter-feed` 端口必须维护多标识域映射表并支持患者合并事件处理；若医院提供 PIXm/PDQm 端点则直接对接。 |
| **IHE ATNA + BALP** | **借鉴思想升级现有 `audit_log` / `AuditEvent`** | 沿用现有 SQLite 事务内审计 + `outbox` 异步投递架构，借鉴 BALP 补全人类操作者与智能体代理主体（delegator/client）区分及 RESTful `ITI-20` 外发选项；不引入传统 Syslog/XML 栈。 |
| **IHE XDS.b vs MHD** | **XDS.b 不采用；MHD 借鉴思想** | XDS.b 的 SOAP/ebXML 过重；借鉴 MHD 的 `DocumentReference` 元数据与正文分离模式服务于 `external-evidence-source` 与文书归档回写。 |
| **WS/T 447 / WS/T 500 / WS/T 846** | **在外部适配层对接（核心层不采用 HL7 v3 / CDA 模型）** | 国内医院 `live` 落地绕不开集成平台（WS/T 447/846）与 CDA 共享文档（WS/T 500）；应以独立协议转换网关将 SOAP/HL7 v3/CDA 翻译为 11 个窄端口的 JSON/Zod 契约，绝不让 XML/RIM 污染核心业务与 FHIR R5 存储。 |

---

### 二、回答问题 1：11 个窄端口的标准映射与可靠性合同

下表将全部 11 个窄端口逐一映射到国内 `live` 主流接口、国际/FHIR 候选标准与传输方式，并定义面向单进程 Node.js + SQLite WAL + Saga 架构的**幂等、顺序、重试、修订语义**底线：

| 窄端口 | 候选标准（国内 live 主选 / 国际或 FHIR 备选） | 推荐传输方式 | 幂等语义（Idempotency） | 顺序语义（Ordering） | 重试语义（Retry） | 修订语义（Revision） |
| --- | --- | --- | --- | --- | --- | --- |
| **1. `staff-identity`** | 国内：医院 IAM / 企微·钉钉内网 SSO / WS/T 846.4 人员服务；国际：OIDC + SMART `fhirUser` / LDAP | 同步 HTTPS（OIDC/JWT/REST）或定时全量+增量同步 | 以 `(org_domain, external_staff_id)` upsert；L2 票据以 `jti` 一次性消费去重（TTL≥票据有效期） | 状态生效以权威源版本号或 `updated_at` 推进；离职/吊销优先于普通资料更新 | 读取/JWKS 拉取指数退避有界重试；验签失败、权限不足、吊销（`401/403`）**严禁重试** | 停用/转科仅标记 `active=false` 或关闭旧 `PractitionerRole`，**绝不物理删除**，保留历史审计与签名溯源 |
| **2. `patient-encounter-feed`** | 国内：WS/T 447/846.2+.7（EMPI/就诊）、HL7 v2 `ADT^A01/A02/A03/A08/A11/A40`；国际：IHE PIXm/PDQm + FHIR Subscriptions | 院内 ESB 推送 HTTP Webhook / MLLP 桥接 + 定时游标对账 | 患者映射以 `(id_system, external_pid)`；就诊以 `(source_system, visit_no)`；事件以 `source_event_id` 去重 | 同一患者/就诊按事件时间戳 + 状态机合法迁移防乱序（如拒绝过期 `A01` 覆盖已 `A03` 出院）；支持缺口号触发回查 | 瞬态错误（5xx/SQLite busy）按退避重试；业务冲突进死信待人工对账 | 必须支持 **取消挂号/入院（`A11`）** 与 **患者合并（`A40`/`ITI-10`）**：合并保留原 ID 重定向指针（类似 `Patient.link`），禁止静默覆写丢历史 |
| **3. `service-request-feed`** | 国内：WS/T 846.9 申请单服务、HL7 v2 `ORM^O01`/`OML^O21`；国际：FHIR `ServiceRequest` + Subscriptions | ESB HTTP 推送 / MLLP 桥接 / 增量轮询 | 以 `(source_system, placer_order_no)` 或 `(filler_order_no)` 为业务幂等键 | 同一申请单按状态单调演进（`draft -> active -> completed / revoked`），附带源版本号或更新时间防旧态回滚 | 仅对网络/5xx 重试；未知患者引用先触发 `patient-encounter-feed` 补查，仍缺失则入延迟重试队列 | 区分“执行前撤销”（`revoked`）与“作废误录”（`entered-in-error`）；变更检查项目/标本要求须显式记录版本并作废旧草稿关联 |
| **4. `diagnostic-report-feed`** | 国内：WS/T 500.6/.7（检查/检验 CDA）+ WS/T 846.6、HL7 v2 `ORU^R01`；国际：FHIR `DiagnosticReport`/`Observation` + Subscriptions（推荐 `id-only` 回查） | ESB HTTP 推送 / MLLP 桥接 + `id-only` 回查权威最新版 | 以 `(source_system, filler_report_no, report_revision_no/content_hash)` 去重 | 同报告严禁乱序覆盖：校验 `revision_no` / `issued` 与状态阶梯（`preliminary < final < amended/corrected/appended/entered-in-error`） | 推送瞬态失败退避重试；解析失败（缺必填项/编码非法）进隔离队列不阻塞其他报告 | **核心红线**：按 `OBR-25 + OBX-11 + 本地前置状态` 准确落为 `amended`/`corrected`/`appended`/`entered-in-error`；**终审后修订永不静默覆写原版**，必须保留历史快照并重新点亮医生未阅提醒 |
| **5. `critical-alert-status`** | 国内：WS/T 846.11 状态交互服务、院内危急值平台 REST/SOAP；国际：FHIR `Communication`/`Flag`/`Task` + Subscriptions | 低延迟 HTTPS Webhook + `heartbeat` 保活 + 高频轮询兜底 | 以 `(source_system, alert_id, state_seq)` 幂等；医生签收/处置回传必须带确定性 `idempotency_key` | 状态严格单调（`raised -> notified -> acknowledged -> acted/cancelled`），且必须携带关联 `diagnostic_report` 的版本号 | 高优先级短间隔退避重试，超过 SLA 阈值触发院内告警（不得静默丢弃） | 若原检验报告被更正或 `entered-in-error` 撤回，危急值必须支持同步置为 `revoked/entered-in-error` 并通知已阅医生 |
| **6. `medication-list`** | 国内：WS/T 846.8 医嘱服务、WS/T 500.4/.5 处方 CDA、HL7 v2 `RDE`/`OMP`；国际：FHIR `MedicationRequest`/`MedicationDispense`/`MedicationStatement` | 按就诊按需同步拉取（带短缓存）+ 变更事件失效 | 以 `(source_system, order_no, order_seq)` 与快照哈希去重 | 长临医嘱停嘱/校对/改量按医嘱版本序严格应用，防止“已停嘱药物”被旧缓存复活误导用药安全校验 | 读取失败快速重试 1–2 次后显式降级为“用药列表陈旧/不可用”警示，**禁止静默返回空列表** | 区分停嘱（`stopped`）、撤销（`cancelled`）、发药退药（`MedicationDispense` 冲减）与患者自报外院用药（独立来源标记，不混入本院医嘱） |
| **7. `payment-gate-policy`** | 无通用临床国际标准；国内：HIS 收费/医保状态查询 REST 或 WebService；国际：可投影为只读策略查询 | 同步短超时 HTTPS 查询（带短 TTL 冻结 token 或实时查） | 纯只读查询天然幂等；若签发放行凭证则绑定 `(request_id, charge_version)` | 以收费状态单调位（`unpaid -> paid / exempted -> refunded`）与 HIS 返回的权威账单版本为准 | 仅针对网络超时做 1–2 次快速重试；不可用时默认 **fail-closed**（拒绝静默放行，允许急诊绿色通道走显式授权覆盖） | 退费或收费更正必须使先前缓存的放行态失效；遵循现有 `outpatient_investigation_billing` 原则，缺失字段绝不视作豁免 |
| **8. `charge-capture`** | 国内：HIS 计费/划价接口（REST/SOAP）、HL7 v2 `DFT^P03`（仅辅）；国际：FHIR `ChargeItem`（仅数据模型参考） | 经 `persistent outbox` 异步或 Saga 同步调 HIS 幂等写接口 | **强幂等**：每次划价必须携带业务确定性 `idempotency_key`（如 `charge:{encounterId}:{sourceItemId}:{rev}`） | 补计与冲减严格按时间序与原费用 ID 关联；住院结算后严禁改写原 `ChargeItem`，只追加调整项 | 明确 `transient` 才重试；超时/断流归类 **`ambiguous`**，必须先按原 `idempotency_key` 对账查单，**严禁换键重发** | 退费/冲正永不物理删除原费用，采用独立红冲/负向调整记录显式引用原 `charge_id` |
| **9. `external-clinical-write`** | 国内：HIS 医嘱草稿/病历草稿回写接口、WS/T 846.6（文书归档）+ WS/T 500 CDA；国际：FHIR `Task`/草稿写 API、IHE MHD `ITI-105` | 医生签批变更集后，由服务端 **Saga 经 `outbox` 按序调用** HTTPS/SOAP | **强幂等 + 乐观锁**：每步携带 `changeset_id + step_index` 确定性幂等键及目标上下文 `expected_version` | 严格按变更集拓扑序执行（如先诊断/病历草稿，再检查申请/处方草稿）；前置步失败或 `ambiguous` 立即中止后续步 | 仅对明确未落盘的瞬态错误有界重试；结果未知标 `ambiguous` 并挂起待对账/人工介入，**禁止自动盲重或自动补偿删除已落盘临床记录** | 优先回写为“待确认草稿”或不可变新版本文书（`replaces` 引用前版）；若 HIS 不支持回写修订，须在变更集审批前明示为一次性追加 |
| **10. `external-evidence-source`** | 国内：WS/T 500 CDA 共享文档库、WS/T 846.6 检索、本地指南库；国际：IHE MHD `ITI-67/68`、FHIR `DocumentReference`/`Binary` | 只读 HTTPS/SOAP 按需拉取 + 内容 SHA-256 校验与本地缓存 | 以 `(source_system, document_id, content_sha256)` 天然幂等 | 按文档生成时间与 `replaces` 链排序，列表优先展示最新有效版并折叠被替代旧版 | 读失败指数退避重试；超时降级标注“外院/历史资料暂不可达”，不阻塞主诊疗 | 严格只读隔离在外部来源命名空间，**绝不伪装为本院签署记录**；来源撤回或替代时沿指纹/引用链标记失效 |
| **11. `patient-channel`** | 无单一医疗标准；国内：医院公众号/小程序/院内 H5（经公网反向代理暴露患者端）+ 短信/模板消息；国际：SMART Standalone Patient Launch / FHIR `QuestionnaireResponse` / `Communication` | 公网反代 → 单节点 Hono HTTPS/SSE；出站消息经 `outbox` | 患者提交表单/问卷/扫码上传均带前端生成 `client_submission_id`；消息推送以 `outbox_event_id` 去重 | 患者会话消息按服务端单调 `seq` 排序；扫码上传资料按上传时间入外部隔离队列 | 出站模板消息由 `outbox` 租约回收重试；患者端提交超时后前端复用同一 `client_submission_id` 查重 | 患者自填/上传资料（如外院化验单照片/自测血压）打明确 `patient-supplied` 标记，医生修订或确认后生成新临床记录，不覆盖原始提交件 |

---

### 三、回答问题 2：现有四个接入等级（L0.5 / L1 / L2 / L3）是否足够？SMART 与 CDS Hooks 应如何定位？

**核心判断：现有的四个接入等级（`L0.5 扫码上传 → L1 只读旁路 → L2 诊间上下文拉起 → L3 受控回写`）在业务纵深和医院部署对接认知上已经足够清晰且完备，不应把 SMART App Launch 或 CDS Hooks 升格为第 5 个或第 6 个接入等级。**

理由与分层落位如下：

1. **接入等级应按“医院给与的业务耦合深度与风险边界”划分，而不应按“具体传输协议”划分**：
   - `L0.5`：零院内系统对接，仅患者/医生扫码上传资料（写外部隔离输入）；
   - `L1`：只读旁路接入（拉取/订阅患者、就诊、检验检查、医嘱，零写入、零嵌入 HIS UI）；
   - `L2`：诊间上下文联动（进入医生正在看诊的当前患者/就诊上下文，提供原位辅助与提示，仍不向 HIS 写入正式业务数据）；
   - `L3`：受控回写（医生签批变更集后，由服务端 Saga 经 `external-clinical-write` / `charge-capture` 等写端口向 HIS 提交受控草稿或归档文书）。
   如果把 SMART 或 CDS Hooks 单独设成接入等级，就会把“协议选型”与“集成深度”混为一谈——同样是 L2 诊间拉起，国内医院用自定义票据、国际医院用 SMART App Launch，业务耦合深度完全相同。
2. **SMART App Launch 的定位**：属于 **`L2` 内部的身份与上下文拉起协议适配器**（实现 `staff-identity` + `launch-context` 解析），与国内自定义短命票据并列为 L2 的两种 `LaunchAdapter`，向上统一输出同一个 `ResolvedLaunchContext`（当前医生、岗位、患者、就诊、`intent`、`need_patient_banner`、`fhirContext`）。
3. **CDS Hooks 的定位**：属于 **`L2` 的同步诊中触发子形态（可视作 `L2-Push / L2b` 卡片提示，与 `L2-Launch / L2a` 界面拉起互补）**，而不是独立端口或新等级：
   - 协议面上，CDS Hooks 是一个**入站适配层**（类似系统现有 `fhir-interop` 可选模块），由宿主 HIS 在 `patient-view` / `order-select` / `order-sign` 时同步回调本系统 `cds` 模块（或已预计算的变更集摘要）；
   - 若卡片仅做提示或经 `SMART Link` 拉起本系统工作台，仍严格停留在 **L2**；
   - 若卡片进一步返回 `suggestions` 供 HIS 原生按钮直接修改医嘱草稿（且经医生点击确认），则本质上跨越到了 **L3（受控回写）** 的一种由 HIS 端代执行的变体，但必须关闭 `systemActions` 以守住“无人工签批不写入”的红线。

---

### 四、回答问题 3：自定义“诊间免登拉起”票据方案 vs SMART App Launch——采用、兼容还是保留？

**核心判断：应“保留自定义短命票据作为国内 `live` 模式的默认 L2 主方案，同时在统一的内部 `LaunchContext` 抽象下兼容 SMART App Launch 2.2.0 适配器”——既不要用 SMART 替代自定义方案，也不要把前端/会话层写死在自定义票据细节上。**

#### 详细技术对比（事实 + 判断）

| 对比维度 | 被研究系统自定义票据方案 | SMART App Launch 2.2.0（EHR Launch） | 适配性评估（判断） |
| --- | --- | --- | --- |
| **宿主 HIS 改造成本** | 极低：HIS 仅需拼接一条带签名短命票据的 URL（或 POST 表单）打开新页签/`iframe`，无需实现 OAuth2/OIDC/FHIR Server | 极高：HIS 必须实现 `.well-known/smart-configuration`、OAuth2 授权/令牌端点、PKCE(S256)、OIDC `fhirUser` 及 FHIR REST API | **国内决定性因素**：国内多数商用 HIS 短期内难以提供完整的 SMART 授权服务器（判断，无统计来源）；自定义方案是唯一可在国内医院数天内落地的 L2 方案 |
| **单次拉起往返与延迟** | 1 次服务端换会话（新页签 303 重定向或 `iframe` 种 Cookie/换短命前端令牌），亚秒级完成 | 至少 3 次网络交互（Discovery → Authorize 重定向 → Token 换取 + 往往还需回查 `fhirUser`/`Patient`） | 自定义方案在院内低配终端与旧版浏览器壳中更轻快、故障面更小 |
| **签名与密钥安全** | 支持 HMAC-SHA256 或 JWT RS256；`exp - iat <= 60s` + `jti` 防重放 | OAuth2 授权码一次性消费 + PKCE S256 + 可选非对称客户端认证（`private_key_jwt`） | 自定义方案中 **RS256/ES256 明显优于 HMAC-SHA256**（参见 CDS Hooks 禁止对称签名的理由：共享密钥一旦在 HIS 多节点或日志中泄露即全线失守且无法区分签发方）；建议将 RS256/ES256 设为推荐项，HMAC-SHA256 仅作为老旧 HIS 无法做非对称签名时的降级兼容 |
| **会话建立与 `iframe` 跨站约束** | 新页签 `SameSite=Lax + 303`；跨站 `iframe` 用 `SameSite=None; Secure; Partitioned` | 规范不规定 Cookie 策略，实际部署在跨站 `iframe` 中同样遭遇第三方 Cookie 封锁与 `state`/`code_verifier` 丢失痛点 | 自定义方案在浏览器现代安全语义上**比 SMART 规范正文想得更透彻**，但存在两个必须提前补洞的院内实操坑（见下文） |
| **上下文扩展与数据授权耦合** | 票据只解决“身份 + 当前患者/就诊上下文”，临床数据仍走独立 L1 窄端口，职责解耦 | 一次 OAuth 流同时解决身份、上下文与 FHIR 数据访问 Scope | 被研究系统本就通过 11 个窄端口读医院数据，**解耦身份拉起与数据拉取反而更符合模块化单体边界** |
| **生态与国际医院复用** | 私有契约，每接一家厂商需确认字段映射 | 国际主流 EHR（Epic、Oracle Health 等）原生开箱支持 | 在 `identity` 模块抽象统一 `LaunchExchangeService`，外挂 `CustomTicketLaunchAdapter` 与可选 `SmartLaunchAdapter`，两者产出完全相同的 `better-auth` 会话 + `LaunchContext` |

#### 对自定义方案的两个关键加固建议（判断）

1. **警惕院内网 `iframe` 场景下 `SameSite=None; Secure; Partitioned` 的两个真实失效条件**：
   - `Secure` 与 CHIPS（`Partitioned`）**强制要求 HTTPS（且浏览器信任证书）**，而大量中国医院内网 HIS 医生站仍运行在纯 HTTP 或自签名证书环境；
   - 大量国产 HIS 客户端内嵌的是**老旧 Chromium/CEF/WebView（甚至 IE 内核封装）**，不支持 `Partitioned` 属性或对跨站 `iframe` 重定向种 Cookie 行为不一致。
   - **建议**：在保留新页签（`SameSite=Lax + 303`，优先推荐，兼容所有内网环境与 HTTP/HTTPS）和现代跨站 `iframe`（`SameSite=None; Secure; Partitioned`，要求院内配置可信 HTTPS 证书）的同时，明确**不允许把长期 Cookie 或裸票据放进 `localStorage`**；若遇到不支持 `Partitioned` Cookie 且必须内嵌的旧版 HIS 壳，可提供“票据一次换取内存态短命会话令牌（Bearer，仅存 JS 内存、不可持久化、刷新即需宿主重签 60 秒票据）”的受控降级模式，并严格限定 `frame-ancestors` 白名单。
2. **收紧自定义票据的密码学与上下文校验契约**：
   - 将 **非对称 JWT（`RS256` / `ES256` / `RS384` / `ES384`）+ `kid` 密钥轮换** 设为默认推荐，仅在对接老旧 HIS 无法签发非对称密钥时显式开启 `HMAC-SHA256`；
   - 借鉴 CDS Hooks 强制校验 `aud`（精确匹配拉起兑换端点 URL）与 `iss` 白名单；
   - 在自定义票据载荷中直接对齐 SMART 2.2.0 的上下文语义字段（`sub`/`staffId`、`role`、`patientId`、`encounterId`、`intent`、`needPatientBanner`、`contextRefs`），使未来新增 `SmartLaunchAdapter` 时前端和业务内核**零改动**。

---

### 五、被研究系统需要做出的关键架构决策点

1. **决策点 1：是否将“院内协议转换网关（SOAP / HL7 v3 / CDA / MLLP → 11 窄端口 JSON）”放在单节点主进程之外（独立可插拔边车/外围适配器）还是内置为 `optional` 模块？**
   - 建议：优先复用医院既有集成引擎（ESB）终结 SOAP/MLLP 并直接回调或被拉取为窄端口 JSON；无 ESB 时，将 MLLP/SOAP/CDA 适配层作为独立可开关的 `optional` 模块或轻量同机边车，确保核心单进程与 FHIR R5 模型不被 XML/HL7 v2 方言污染。
2. **决策点 2：R4 外部生态（SMART / CDS Hooks / Backport / IHE 移动族）与内部 FHIR R5 `5.0.0` 的版本转换边界划在哪里？**
   - 建议：严格坚持核心内部唯一 FHIR R5 `5.0.0`，所有 R4 互操作输入输出仅在最外层协议适配器完成字段级显式投影（例如 `DiagnosticReport` / `Observation` / `Patient` / `Encounter` 窄子集），不引入通用全量 R4↔R5 转换引擎。
3. **决策点 3：自定义 L2 拉起在无 HTTPS 证书的院内网旧版 HIS 浏览器壳中，是否允许降级为“强制新页签（`SameSite=Lax + 303`）”或“内存态短命 Bearer 令牌”？**
   - 建议：默认优先新页签 + 同源/内网 HTTPS 反向代理；跨站 `iframe` 仅在可信 HTTPS + `frame-ancestors` 白名单条件下启用，拒绝在无 TLS 的跨站 `iframe` 中放松 Cookie 安全属性。
4. **决策点 4：L1/L2 数据端口的权威性与本地 SQLite 缓存策略如何划界？**
   - 建议：在 `live` 模式下，通过 11 个窄端口读入的医院既有事实必须落入只读外部命名空间/缓存投影（带源系统 ID、源版本号与拉取时间），遵循现有“一表一主、禁止双向修改”铁律；智能体与医生新建的待签批变更集归属本系统 `domain-native` 表，签批后经 Saga 回写外部系统并通过回流 Feed 对账收敛。
5. **决策点 5：`diagnostic-report-feed` 遇到 `amended` / `corrected` / `entered-in-error` 修订时，对已生成但尚未签批的智能体变更集采取何种失效策略？**
   - 建议：借鉴 `docs/architecture/storage.md` 冻结快照与 `expectedVersion` 机制，变更集绑定所依据的报告/检验版本指纹；一旦收到修订或撤回事件，自动将关联未签批变更集置为 `stale`（禁止一键签批），强制医生查阅修订差异后重新确认或重跑推理。

---

## 来源清单

### 直接抓取并核验原文的一手来源
1. HL7 SMART App Launch IG v2.2.0（Overview / EHR Launch / Scopes & Launch Context / Best Practices / Backend Services / 版本清单 / 机读 IG 元数据）：
   - https://hl7.org/fhir/smart-app-launch/index.html
   - https://hl7.org/fhir/smart-app-launch/app-launch.html
   - https://hl7.org/fhir/smart-app-launch/scopes-and-launch-context.html
   - https://hl7.org/fhir/smart-app-launch/best-practices.html
   - https://hl7.org/fhir/smart-app-launch/backend-services.html
   - https://hl7.org/fhir/smart-app-launch/package-list.json
   - https://hl7.org/fhir/smart-app-launch/ImplementationGuide-hl7.fhir.uv.smart-app-launch.json
2. HL7 CDS Hooks v2.0.1（规范正文 / 版本清单 / 机读 IG 元数据）：
   - https://cds-hooks.hl7.org/index.html
   - https://cds-hooks.hl7.org/package-list.json
   - https://cds-hooks.hl7.org/ImplementationGuide-hl7.fhir.uv.cds-hooks.json
3. HL7 FHIR R5 v5.0.0（Subscriptions 框架 / License / DiagnosticReport Status 值集）：
   - https://hl7.org/fhir/R5/subscriptions.html
   - https://hl7.org/fhir/R5/license.html
   - https://hl7.org/fhir/R5/valueset-diagnostic-report-status.html
4. HL7 Subscriptions R5 Backport IG v1.1.0（Home / Components / Channels / Payload Types / Handling Errors / 版本清单 / 机读 IG 元数据）：
   - https://hl7.org/fhir/uv/subscriptions-backport/index.html
   - https://hl7.org/fhir/uv/subscriptions-backport/components.html
   - https://hl7.org/fhir/uv/subscriptions-backport/channels.html
   - https://hl7.org/fhir/uv/subscriptions-backport/payloads.html
   - https://hl7.org/fhir/uv/subscriptions-backport/errors.html
   - https://hl7.org/fhir/uv/subscriptions-backport/package-list.json
   - https://hl7.org/fhir/uv/subscriptions-backport/ImplementationGuide-hl7.fhir.uv.subscriptions-backport.json
5. HL7 Version 2 to FHIR IG v1.0.0（Index / Message Maps / ORU_R01 / Table HL70123 / Table HL70085 / 机读 IG 元数据）：
   - https://hl7.org/fhir/uv/v2mappings/index.html
   - https://hl7.org/fhir/uv/v2mappings/message_maps.html
   - https://hl7.org/fhir/uv/v2mappings/ConceptMap-message-oru-r01-to-bundle.html
   - https://hl7.org/fhir/uv/v2mappings/ConceptMap-table-hl70123-queries-to-diagnostic-report-status.html
   - https://hl7.org/fhir/uv/v2mappings/ConceptMap-table-hl70085-to-observation-status.html
   - https://hl7.org/fhir/uv/v2mappings/ImplementationGuide-hl7.fhir.uv.v2mappings.json
6. IHE IT Infrastructure Technical Framework（Rev 20.2 / 20.0）与 FHIR 移动规范族（PIXm / PDQm / MHD / BALP / 版权许可）：
   - https://profiles.ihe.net/ITI/TF/Volume1/index.html
   - https://profiles.ihe.net/ITI/TF/Volume1/ch-5.html
   - https://profiles.ihe.net/ITI/TF/Volume1/ch-8.html
   - https://profiles.ihe.net/ITI/TF/Volume1/ch-9.html
   - https://profiles.ihe.net/ITI/TF/Volume1/ch-10.html
   - https://profiles.ihe.net/ITI/TF/Volume2/ITI-20.html
   - https://profiles.ihe.net/ITI/TF/Volume2/ITI-81.html
   - https://profiles.ihe.net/ITI/TF/Volume2/ch-C.html
   - https://profiles.ihe.net/GeneralIntro/ch-9.html
   - https://profiles.ihe.net/ITI/PIXm/index.html
   - https://profiles.ihe.net/ITI/PDQm/index.html
   - https://profiles.ihe.net/ITI/MHD/index.html
   - https://profiles.ihe.net/ITI/MHD/ImplementationGuide-ihe.iti.mhd.json
   - https://profiles.ihe.net/ITI/BALP/index.html
   - https://profiles.ihe.net/ITI/BALP/ImplementationGuide-ihe.iti.balp.json

### 仅据搜索摘要（未直接读取原文）的官方来源
7. HL7 v2.9 产品简介与 MLLP Release 2 产品简介（直接抓取返回空页面，仅据搜索摘要）：
   - https://www.hl7.org/implement/standards/product_brief.cfm?product_id=185
   - https://www.hl7.org/implement/standards/product_brief.cfm?product_id=55
8. 中国国家卫生健康委员会标准发布通告（抓取遇 `HTTP 412`，仅据搜索摘要，未读标准全文 PDF）：
   - WS/T 447-2014：https://www.nhc.gov.cn/wjw/s9497/201406/a2014514701f4e76b14f3446f6318937.shtml
   - WS/T 500-2016（国卫通〔2016〕12号）：https://www.nhc.gov.cn/fzs/c100048/201609/838b5c270b834ca98779e65e41789d8f.shtml
   - WS/T 846-2024（国卫通〔2024〕14号）：https://www.nhc.gov.cn/wjw/zcwjtg/202411/308603c60d554dd49052b5bfb3a9d391.shtml

### 本地只读背景文档
- [system.md](../architecture/system.md)
- [storage.md](../architecture/storage.md)
- [security-and-reliability.md](../architecture/security-and-reliability.md)
- [architecture-reference-decisions.md](architecture-reference-decisions.md)
- [2026-11-24-cpg-cdshooks-cardx-mcode-pack-alignment.md](2026-11-24-cpg-cdshooks-cardx-mcode-pack-alignment.md)
