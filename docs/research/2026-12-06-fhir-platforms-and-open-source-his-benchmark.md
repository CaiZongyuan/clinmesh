# 研究领域 R1：FHIR 平台与开源 HIS/EMR 架构基线一手对标报告

核验日期：2026-12-06；证据范围：五大参考项目的官方 GitHub 仓库源码、官方 Release 记录、LICENSE 文件与官方文档原文（`medplum.com/docs`、`raw.githubusercontent.com` 各固定标签源码与文档），仅少量未能读取原文的边缘细节已明确标注“仅据搜索摘要，未读原文”或“未核实”。

收录前抽查：GitHub 当前 latest release 为 Medplum v5.2.18（2026-11-20）、HAPI FHIR v9.0.0（2026-11-18）、OpenEMR v8_5_0（2026-10-27），与报告所列版本核对见正文；架构要点的源码出处沿用报告所列官方仓库路径，收录时未逐条复读。

---

## 1. Medplum（`v5.1.30` 至 `v5.2.18` 增量对标）

> 说明：仓内既有研究（[architecture-reference-decisions.md](architecture-reference-decisions.md)）已评估 Medplum `5.1.30` 的整体技术栈（TypeScript、Express、PostgreSQL、Redis、BullMQ、按资源类型拆表与 Node VM Bot）。本节仅补充 `v5.1.30` 之后的增量演进，并聚焦指定的五个核心专题。

### 版本与许可证

- **版本**：`v5.2.18`（发布于 2026-11-20；同时维护 `v5.1.45` 修复线，发布于 2026-10-31）。来源：https://github.com/medplum/medplum/releases/tag/v5.2.18 、https://github.com/medplum/medplum/releases.atom
- **许可证**：Apache License 2.0（SPDX: `Apache-2.0`）。来源：https://github.com/medplum/medplum/releases/tag/v5.2.18 （仓内源码头 `SPDX-License-Identifier: Apache-2.0`，见 https://raw.githubusercontent.com/medplum/medplum/v5.2.18/packages/server/src/fhir/accesspolicy.ts ）

### 架构要点（事实）

1. **项目隔离模型（Project Isolation）与 `v5.2.x` 增量**
   - `Project` 是顶层资源容器与隔离边界；普通成员在单一 Project 内的身份无法跨 Project 访问资源；跨 Project 只读共享参考数据通过 `Project.link` 显式声明，并在仓库构建时经 `getAllowedProjects()` 展开为只读可查项目列表。来源：https://www.medplum.com/docs/access/projects 、https://raw.githubusercontent.com/medplum/medplum/v5.2.18/packages/server/src/fhir/accesspolicy.ts
   - `v5.2.14`（#11053）引入 **Project-scoped `Login` 资源**，使登录态本身受 Project 边界约束；`v5.2.18`（#11429）强制 `ClientApplication` 外部身份提供方回调必须走单客户端专属路径 `/auth/external/<clientId>`，废弃共享 `/auth/external`（除非超管显式开启 `legacyExternalAuth`），且开放患者自注册需显式开启 `Project.setting.openPatientRegistration`（#11363）。来源：https://github.com/medplum/medplum/releases.atom
   - `v5.2.18` 的 `Repository` 构造参数已引入 `routing: { kind: 'project-shard', shardId }` 路由结构，为按项目分片预留基础设施。来源：https://raw.githubusercontent.com/medplum/medplum/v5.2.18/packages/server/src/fhir/accesspolicy.ts

2. **AccessPolicy、Compartment 与 `meta.accounts`（含 `v5.2.x` 增量）**
   - `AccessPolicy` 支持参数化复合策略（`buildAccessPolicy(membership)` 替换策略参数）、按资源类型配置 `criteria` 搜索谓词、`compartment` 引用限制，以及字段级 `readonlyFields`、`hiddenFields` 与 `writeConstraint`。来源：https://www.medplum.com/docs/access/access-policies 、https://raw.githubusercontent.com/medplum/medplum/v5.2.18/packages/server/src/fhir/accesspolicy.ts
   - 单 Project 内部细粒度隔离（如按患者或子租户/服务线）依赖 `meta.compartment` 与 `meta.accounts` 标记配合参数化 `AccessPolicy` 的 `criteria` 匹配。`v5.2.13`（#11172）强化了服务端受控合并 `meta.accounts`，防止客户端篡改覆盖。来源：https://www.medplum.com/docs/access/access-policies 、https://github.com/medplum/medplum/releases.atom
   - 权限求交与委派顺序在 `getAccessPolicyForLogin()` 中显式固化：支持 `onBehalfOfMembership`（并在 `v5.2.17` #11371 中向 `/auth/me` 与 MCP 转发 On-Behalf-Of 委派身份），依次叠加 `buildAccessPolicy` → `applyProjectAdminAccessPolicy` → `applySmartScopes`（`v5.2.13` 起 SMART scope 同样收窄 Project Admin 规则，且超管禁止携带 SMART scope）→ `applyBotSystemReadonly`（仅超管可设置 `Bot.system`）。来源：https://raw.githubusercontent.com/medplum/medplum/v5.2.18/packages/server/src/fhir/accesspolicy.ts 、https://github.com/medplum/medplum/releases.atom
   - `v5.2.15`（#11214）与 `v5.2.16`（#11266）分别为 `Bot` 与 `ClientApplication` 新增默认 `AccessPolicy`，收紧服务账号的默认最小权限；`v5.2.15`（#11292）将 `Bot/$deploy` 限制为仅管理员可执行。来源：https://github.com/medplum/medplum/releases.atom

3. **Subscriptions 与 Bots**
   - **Subscriptions**：基于 FHIR R4 `Subscription` 资源，通过 BullMQ（Redis 队列）异步执行 `rest-hook` 推送与 Bot 触发，支持指数退避重试（上限 19 次 / 约 72–80 小时、120 秒单次超时、失败追踪自动禁用 `subscription-failure-tracker`）、HMAC 签名、出站 SSRF 检查（`isAllowedOutboundUrlForQueue` / `safeFetch`）、WebSocket 发布频道（Redis Pub/Sub）以及预提交同步钩子（`isPreCommitSubscription`）。每个 Project 持久化活跃 Subscription 存在 **1,000 条加载上限**（不含缓存的 WebSocket 监听器），触发历史写入 `AuditEvent`。来源：https://www.medplum.com/docs/subscriptions 、https://raw.githubusercontent.com/medplum/medplum/v5.2.18/packages/server/src/workers/subscription.ts
   - **Bots**：支持 3 种运行时——`awslambda`（含流式 SSE）、`vmcontext`（Node VM 沙箱）、`fission`（Kubernetes Serverless）；执行时以 `runAs` 对应的 `ProjectMembership` 签发受限 access token 与 secrets，运行耗时和结果统一记入 `AuditEvent`。来源：https://www.medplum.com/docs/bots/bot-basics 、https://raw.githubusercontent.com/medplum/medplum/v5.2.18/packages/server/src/bots/execute.ts

4. **SMART on FHIR 支持**
   - 服务端实现 **SMART App Launch 2.0.0**，在 `smartConfigurationHandler` 中发布 `/.well-known/smart-configuration`，支持 `permission-v1` 与 `permission-v2`（`.cruds` 正则校验与 `patient|user|system` 上下文）、`authorize-post`、`client-confidential-asymmetric`（`private_key_jwt` + JWKS）、`client-confidential-symmetric`、`client-public`、`context-ehr-patient`、`context-ehr-encounter`，并在 `ClientApplication.launchUri` 配置 EHR Launch 入口。来源：https://www.medplum.com/docs/integration/smart-app-launch 、https://raw.githubusercontent.com/medplum/medplum/v5.2.18/packages/server/src/fhir/smart.ts

5. **FHIR R5 支持现状**
   - `v5.2.18` 服务端 CapabilityStatement 硬编码 `fhirVersion: '4.0.1'`，官方服务端仍为纯 R4。来源：https://raw.githubusercontent.com/medplum/medplum/v5.2.18/packages/server/src/fhir/metadata.ts
   - 仅据搜索摘要，未读原文：Medplum 曾探索过 R5 实验性支持，但开发优先级已回调至 R4；官方 `v5.2.18` 文档中未见 R5 服务端发布计划，具体 R5 路线状态**未核实**。

### 值得借鉴（判断）

1. **权限单调收窄管道与 `On-Behalf-Of` 委派（落点：`identity` 模块、`agent-runtime` 与“照护团队”授权）**
   - Medplum 的 `getAccessPolicyForLogin()` 把「基础成员策略 → 角色/管理规则 → 调用凭证 scope（只能收窄不能放大）→ 敏感系统字段只读锁」串成确定性交集管道，且为 Bot/ClientApplication 强制最小默认策略。目标系统在演进 `live` 模式的照护团队授权、以及内置临床助手 / 外部 Agent 代理医生起草变更集时，可直接借鉴该“多因子交集 + 显式 `onBehalfOf` 委派上下文 + 服务账号最小默认策略”设计，确保 Agent 权限严格小于等于当次登录医生的照护团队范围。
2. **服务端受控的 `meta.compartment` / 归属标记合并与 `hiddenFields` / `readonlyFields`（落点：`FhirRepository` 与字段级边界）**
   - Medplum 在写路径上由服务端强制合并 `meta.accounts`，拒绝客户端伪造归属标签；这一思路非常适合目标系统在 SQLite `fhir_resource` 侧维护服务端计算的“照护团队/专科切片/就诊归属索引”（如独立归属关联表），避免授权过滤依赖客户端传入的 JSON 字段，并能继续保持“授权下推 SQL”的原则。
3. **只读 `Project.link` 模型（落点：`sandbox` 与 `live` 双世界、参考目录与专病知识包）**
   - Medplum 用“主写项目 + 只读链接项目”分离业务事实与共享参考数据，与目标系统 `Operational SQLite` + 只读 `Reference/Guideline SQLite` / `Hospital Configuration Pack` 的物理隔离高度呼应；在 `live` 模式下多专科轻量切片共享院内主数据字典时，可沿用“主数据只读挂载、切片业务隔离写入”的语义。
4. **出站推送失败追踪与自动熔断 + SSRF 守卫（落点：`OutboxDispatcher`、`external-clinical-write`、`patient-channel`）**
   - Medplum Subscription worker 的 `subscription-failure-tracker`（连续失败自动熔断禁用）和出站白名单 `safeFetch`，非常适合直接增强目标系统现有 SQLite `Outbox` 派发器对接院内 HIS/LIS/RIS 端口时的故障隔离能力，防止单一下游接口宕机拖垮单进程事件循环。

### 不应借鉴或不适配（判断）

1. **Redis + BullMQ + AWS Lambda/Fission/Node VM Bot 运行时**：依赖多进程、常驻缓存/队列中间件及云函数或高风险动态代码沙箱，与目标系统“单 Node.js 进程 + 文件型 SQLite、零强制常驻中间件、院内网单节点部署、禁止任意动态脚本执行业务写操作”的约束直接冲突。
2. **Project 分片路由（`project-shard`）与每资源独立 PostgreSQL 表**：面向云端多租户 SaaS 横向扩展，在目标系统单医院单节点 SQLite 场景下徒增复杂度，无收益。
3. **FHIR R4 `4.0.1` 数据模型与通用 FHIR 写路径**：目标系统固定 R5 `5.0.0` 且坚持“FHIR 只读 + 显式业务 Command / 签批后 Saga 写入”，不应引入 Medplum 的 R4 资源定义或把通用 FHIR CRUD 作为业务状态机入口。
4. **预提交同步 Subscription（`isPreCommitSubscription`）调用外部逻辑**：在 SQLite 单写者短事务（`< 1s`）约束下，同步事务内绝不能执行外部钩子或网络 IO。

---

## 2. HAPI FHIR JPA Server

### 版本与许可证

- **版本**：核心库 `v9.0.0`（发布于 2026-11-18；同时 `v8.8.3` 维护分支发布于 2026-12-04）；官方启动器 `hapi-fhir-jpaserver-starter` 为 `image/v9.0.0-1`（发布于 2026-11-26）。来源：https://github.com/hapifhir/hapi-fhir/releases/tag/v9.0.0 、https://github.com/hapifhir/hapi-fhir/releases.atom 、https://github.com/hapifhir/hapi-fhir-jpaserver-starter/releases/tag/image/v9.0.0-1
- **许可证**：Apache License 2.0（SPDX: `Apache-2.0`）。来源：https://raw.githubusercontent.com/hapifhir/hapi-fhir/v9.0.0/hapi-fhir-jpaserver-model/src/main/java/ca/uhn/fhir/jpa/model/entity/StorageSettings.java

### 架构要点（事实）

1. **Interceptor 扩展机制（`@Interceptor` / `@Hook` / `Pointcut`）**
   - HAPI FHIR 统一了客户端与服务端拦截器框架：任意类只要提供带 `@Hook(Pointcut.XXX)` 注解的公开方法即可注册到请求或存储管线的特定切入点（`Pointcut` 枚举），框架按参数签名注入上下文对象（如 `RequestDetails`、资源实例、异常等），无需继承特定基类。来源：https://raw.githubusercontent.com/hapifhir/hapi-fhir/v9.0.0/hapi-fhir-docs/src/main/resources/ca/uhn/hapi/fhir/docs/interceptors/interceptors.md
   - **`AuthorizationInterceptor` 的读写不对称机制与 `_has` 侧信道防护**：写操作在进入存储层前按请求 URL 与子操作通知（sub-operation notification，如 conditional update / patch）预判拦截；**读操作则先执行查询生成响应，再在返回客户端前逐资源审查**（文档明确指出这带来额外数据库读取开销，但可覆盖 `_include`/`_revinclude`）。针对反向链式查询 `_has`（过滤但不返回关联资源）的推理泄漏风险，`AuthorizationInterceptor` 额外要求校验 `_has` 遍历路径必须落在授权 compartment 内或拥有整类读权限。来源：https://raw.githubusercontent.com/hapifhir/hapi-fhir/v9.0.0/hapi-fhir-docs/src/main/resources/ca/uhn/hapi/fhir/docs/security/authorization_interceptor.md

2. **Partitioning（分区与多租户）**
   - JPA Schema 在 `HFJ_RESOURCE`、`HFJ_RES_VER`、`HFJ_RESLINK` 与全部 `HFJ_SPIDX_*` 索引表上统一增加 `PARTITION_ID` 与 `PARTITION_DATE` 两列；创建资源时触发 `Pointcut.STORAGE_PARTITION_IDENTIFY_CREATE`，读取时触发 `Pointcut.STORAGE_PARTITION_IDENTIFY_READ`（可返回多个分区名/ID，实现跨区联合查询）。来源：https://raw.githubusercontent.com/hapifhir/hapi-fhir/v9.0.0/hapi-fhir-docs/src/main/resources/ca/uhn/hapi/fhir/docs/server_jpa_partitioning/partitioning.md 、https://raw.githubusercontent.com/hapifhir/hapi-fhir/v9.0.0/hapi-fhir-docs/src/main/resources/ca/uhn/hapi/fhir/docs/server_jpa/schema.md
   - 支持 **Request Tenant 分区**（如 URL 路径 `/fhir/P1/Patient`）和 **Patient ID 分区模式**（`patient_id_partitioning_mode`），但文档列出多项刚性限制：全库共享单一资源 ID 空间（建议强制 UUID ID 策略防 ID 枚举）；Conformance/术语/定义类资源（`CapabilityStatement`、`CodeSystem`、`ValueSet`、`SearchParameter`、`StructureDefinition`、`Questionnaire`、`Group` 等）不可分区，只能放 `DEFAULT` 分区；Patient ID 分区下链式搜索受限；不支持跨分区 `_history`；单一全局 `CapabilityStatement`。来源：https://raw.githubusercontent.com/hapifhir/hapi-fhir/v9.0.0/hapi-fhir-docs/src/main/resources/ca/uhn/hapi/fhir/docs/server_jpa_partitioning/partitioning.md 、https://raw.githubusercontent.com/hapifhir/hapi-fhir-jpaserver-starter/master/src/main/resources/application.yaml

3. **Subscriptions 与 R5 Topic-Based 机制**
   - HAPI FHIR 在 **R5 与 R4B 原生支持基于 `SubscriptionTopic` 的主题订阅**，并在 R4 通过 Subscription Backport IG 提供部分支持；此外提供 `SubscriptionTopicDispatcher`，允许业务扩展显式以“业务事件”驱动主题通知（自动在投递 Bundle 首位组装 `SubscriptionStatus`），而不必完全依赖通用资源 CRUD 匹配。分区感知方面，默认分区订阅可通过 `subscription-cross-partition` 扩展订阅跨分区事件。来源：https://raw.githubusercontent.com/hapifhir/hapi-fhir/v9.0.0/hapi-fhir-jpaserver-subscription/src/main/java/ca/uhn/fhir/jpa/topic/SubscriptionTopicDispatcher.java 、https://raw.githubusercontent.com/hapifhir/hapi-fhir/v9.0.0/hapi-fhir-docs/src/main/resources/ca/uhn/hapi/fhir/docs/server_jpa_partitioning/partitioning.md
   - 官方 `jpaserver-starter` README 明确警示：默认自带的 `ActiveSubscriptionTopicCache` 与 `IChannelFactory` 均为**进程内内存实现**，多实例部署必须替换为外部消息代理与共享缓存，且 starter 默认**不包含安全认证实现与企业级审计日志**。来源：https://raw.githubusercontent.com/hapifhir/hapi-fhir-jpaserver-starter/master/README.md

4. **FHIR R5 与数据库支持**
   - `hapi-fhir` 支持多版本模型（DSTU2/DSTU3/R4/R4B/R5），`8.2.0` 文档表中 R5 `5.0.0` 列在版本支持矩阵内（表格标注为 draft 配色样式；`9.0.0` 表格是否已切换为 green release 样式因文档未更新到 `9.0.0` 行，**未核实**）；`jpaserver-starter` 的 `application.yaml` 支持直接将 `hapi.fhir.fhir_version` 配置为 `R5`。来源：https://raw.githubusercontent.com/hapifhir/hapi-fhir/v9.0.0/hapi-fhir-docs/src/main/resources/ca/uhn/hapi/fhir/docs/getting_started/versions.md 、https://raw.githubusercontent.com/hapifhir/hapi-fhir-jpaserver-starter/master/src/main/resources/application.yaml
   - 生产官方支持数据库为 **PostgreSQL、MS SQL Server、Oracle**；CockroachDB 为实验性；**MariaDB 已弃用**；开发测试默认内嵌 H2；**不支持 SQLite**，且运行依赖 JDK 17+ / Spring Boot / Hibernate JPA。来源：https://raw.githubusercontent.com/hapifhir/hapi-fhir/v9.0.0/hapi-fhir-docs/src/main/resources/ca/uhn/hapi/fhir/docs/server_jpa/database_support.md 、https://raw.githubusercontent.com/hapifhir/hapi-fhir-jpaserver-starter/master/README.md

### 值得借鉴（判断）

1. **业务事件驱动的 `SubscriptionTopic` 语义（落点：`DomainEventBus`、`Outbox` 与 `critical-alert-status` / `diagnostic-report-feed` / `patient-channel`）**
   - HAPI 的 `SubscriptionTopicDispatcher` 印证了一个关键工程判断：临床工作流事件（如危急值上报、检查报告签发、变更集签批）应当由显式业务事件触发，而非仅靠底层资源表变更去反向猜业务语义。目标系统若未来在 `fhir-interop` 或内部端口对外暴露 FHIR R5 `SubscriptionTopic` 风格通知，只需把现有 `Outbox` 领域事件投影为标准 Topic 负载即可，无需引入通用搜索条件匹配引擎。
2. **显式生命周期 `Pointcut` 契约与子操作声明（落点：`kernel/CommandExecutor` 与 L0–L4 模块装配）**
   - 目标系统已有 L0–L4 静态显式模块注册；当未来需要面向医院现场扩展横切关注点（例如 `live` 模式下的院内审计转发、`payment-gate-policy` 门禁插件、L3 回写前的院方自定义校验）时，可借鉴 HAPI 枚举化、强类型的有限 `Pointcut` 思路——在 `CommandExecutor` 暴露极少数受控钩子点（如 `BEFORE_AUTHORIZE`、`BEFORE_COMMIT_IN_TX`、`AFTER_COMMIT`），而不是放任模块随意包裹或猴子补丁核心服务。
3. **分区键全表贯穿与“元数据/定义类资源不分区”的边界划分（落点：`sandbox`/`live` 双世界与 `workspace_id + epoch` 隔离）**
   - HAPI 把 `PARTITION_ID` 贯穿主表、历史表、引用表与全部索引表，同时明确定义/术语资源放在共享默认分区，这与目标系统 `(workspace_id, epoch)` 主键前缀 + 只读 `Reference/Guideline SQLite` 的结构高度契合；更重要的是，HAPI 明确总结的“跨分区 ID 空间冲突风险（必须用 UUID）”和“单一 CapabilityStatement 与租户视图不一致”问题，提醒目标系统在多专科切片或 `sandbox`/`live` 切换时，`CapabilityStatement` 与 Operation Catalog 必须随当前装配的 Runtime Assembly Profile 动态生成，而不能静态写死。
4. **`_has` 反向链与查询侧信道审计意识（落点：`fhir-interop` 白名单搜索）**
   - HAPI 专门修补 `_has` 遍历越权推理泄漏，强化了目标系统现有“严格白名单 SearchParameter + 授权条件必须下推 SQL + 未知参数直接 `400 OperationOutcome`”策略的正确性。

### 不应借鉴或不适配（判断）

1. **`AuthorizationInterceptor` 的“先查库、后在内存过滤响应”读授权模式**：与目标系统“授权必须下推 SQL（防 total、排序、分页和时间差侧信道泄漏）”的既有铁律直接相悖，不应采用。
2. **JVM / Spring / Hibernate JPA 重型运行时与多表 `HFJ_*` 通用索引体系**：最低需 JDK 17+、完整关系型数据库（PostgreSQL/SQL Server/Oracle），不支持 SQLite，与单 Node.js 进程 + `better-sqlite3` 轻量部署体量完全不匹配。
3. **默认内存型 Subscription 队列/缓存**：重启即丢失未投递事件，不如目标系统已有的持久化 SQLite `Outbox` + 租约回收机制可靠。

---

## 3. OpenMRS 3（O3）

### 版本与许可证

- **版本**：
  - 后端平台 `openmrs/openmrs-core`：`2.8.10`（发布于 2026-10-06）。来源：https://github.com/openmrs/openmrs-core/releases/tag/2.8.10
  - 前端微前端内核 `openmrs/openmrs-esm-core`：`v11.0.0`（发布于 2026-10-06）。来源：https://github.com/openmrs/openmrs-esm-core/releases/tag/v11.0.0
  - O3 参考发行版 `openmrs/openmrs-distro-referenceapplication`：`3.8.0`（发布于 2026-10-20）。来源：https://github.com/openmrs/openmrs-distro-referenceapplication/releases/tag/3.8.0
  - 后端 FHIR 模块 `openmrs/openmrs-module-fhir2`：主干 `5.0.0-SNAPSHOT`（基于 HAPI FHIR 的 DSTU3 与 R4 结构，不含 R5；最新正式 release 标签未从受限 API 取回，**未核实**）。来源：https://raw.githubusercontent.com/openmrs/openmrs-module-fhir2/master/pom.xml
- **许可证**：Mozilla Public License, Version 2.0 附加 Healthcare Disclaimer（`openmrs-core` 另含 Exhibit B `Incompatible With Secondary Licenses` 声明）。来源：https://raw.githubusercontent.com/openmrs/openmrs-core/2.8.10/LICENSE 、https://raw.githubusercontent.com/openmrs/openmrs-esm-core/v11.0.0/LICENSE

### 架构要点（事实）

1. **O3 前端微前端与 Extension/Slot 架构**
   - **App Shell + 动态远程模块**：O3 以 `@openmrs/esm-app-shell` 为宿主容器，结合 `single-spa` 生命周期与 `@openmrs/esm-dynamic-loading`（基于 Webpack Module Federation dynamic remotes）在运行时按需动态加载独立发布的前端模块（ESM 包）；模块通过声明式 `routes.json` 向宿主注册页面（`pages`）、扩展（`extensions`）、弹窗（`modals`）以及对后端模块的最低版本依赖（`backendDependencies`，如 `"webservices.rest": ">=2.2.0"`）。来源：https://raw.githubusercontent.com/openmrs/openmrs-esm-core/v11.0.0/README.md 、https://raw.githubusercontent.com/openmrs/openmrs-esm-core/v11.0.0/packages/framework/esm-dynamic-loading/README.md 、https://raw.githubusercontent.com/openmrs/openmrs-esm-core/v11.0.0/packages/apps/esm-primary-navigation-app/src/routes.json
   - **三层扩展状态机与实例区分**：`esm-extensions` 源码严格区分三个概念——**Extension**（模块注册的组件定义，以 `name` 标识，声明 `privileges`、`featureFlag`、`displayExpression` 与 `order`）、**Extension Instance**（在某个 Slot 内的可配置实例，以 `name#suffix` 标识，允许同一组件以不同配置多次挂载）以及 **Extension Rendering**（页面上的某一次实时渲染副本，如表格每一行）。来源：https://raw.githubusercontent.com/openmrs/openmrs-esm-core/v11.0.0/packages/framework/esm-extensions/src/store.ts
   - **四态派生计算管道**：Slot 内最终展示项按 `attached`（代码/manifest 挂载）+ `configured`（实施方/管理员 JSON 配置增删排序）→ `assigned`（合并结果）→ `displayed`（结合当前会话 `sessionStore` 权限、`featureFlagsStore` 与 `@openmrs/esm-expression-evaluator` 安全表达式求值后的可见项）派生，并通过 `dirtySlots` 脏标记与有界重算（`maxRecomputationPasses = 20`）防止循环刷新。来源：https://raw.githubusercontent.com/openmrs/openmrs-esm-core/v11.0.0/packages/framework/esm-extensions/src/extensions.ts

2. **后端 `.omod` 模块系统与扩展点（`openmrs-core`）**
   - **硬依赖与可选感知分离**：后端模块（`.omod`）在 `config.xml` 中显式声明 `requiredModules`（硬依赖，缺失则跳过启动）与 `awareOfModules`（可选协作，存在时才激活协同能力，缺失不影响自身启动），由 `ModuleFactory.getModulesInStartupOrder()` 构建依赖图做拓扑排序并检测环依赖（`CycleException`）。来源：https://raw.githubusercontent.com/openmrs/openmrs-core/2.8.10/api/src/main/java/org/openmrs/module/Module.java 、https://raw.githubusercontent.com/openmrs/openmrs-core/2.8.10/api/src/main/java/org/openmrs/module/ModuleFactory.java
   - **两阶段加载与 Spring 刷新**：`ModuleFactory.startModuleInternal()` 在启动阶段先注册各模块类加载器与包，**刻意推迟 AOP `advicePoints` 挂载，等待全部模块加载并完成 Spring `ApplicationContext` 统一刷新后再装入跨模块切面**，避免模块 A 增强模块 B 时 B 尚未就绪。模块通过 `ModuleActivator` 实现细粒度 6 阶段生命周期回调：`willStart` → `willRefreshContext` → `contextRefreshed` → `started` → `willStop` → `stopped`。来源：https://raw.githubusercontent.com/openmrs/openmrs-core/2.8.10/api/src/main/java/org/openmrs/module/ModuleFactory.java 、https://raw.githubusercontent.com/openmrs/openmrs-core/2.8.10/api/src/main/java/org/openmrs/module/ModuleActivator.java
   - **扩展点与 FHIR2 复合适配层**：旧式后端通过 `Extension`（按 `pointId` 挂载）与 `AdvicePoint`（Spring AOP 拦截任意 Service 方法）实现扩展；现代 API 层（如 `openmrs-module-fhir2`）则在 FHIR `ResourceProvider` 下分为 `Service`（复合路由器，委托多个 `FhirResourceHandler` 处理“单个 FHIR 资源映射多个内部领域对象”的情况，如 FHIR `Encounter`）、`Translator`（双向/单向对象翻译）与直连 Hibernate 的专用 `Dao`（绕过原服务层以把 FHIR Search 编译为单次 SQL 避免内存过滤）。来源：https://raw.githubusercontent.com/openmrs/openmrs-core/2.8.10/api/src/main/java/org/openmrs/module/Extension.java 、https://raw.githubusercontent.com/openmrs/openmrs-module-fhir2/master/README.md

3. **部署拓扑**
   - O3 参考发行版 `3.8.0` 的官方 `docker-compose.yml` 包含 4 个容器：`gateway`（反向代理）、`frontend`（静态微前端包托管）、`backend`（Java/Tomcat 运行 OpenMRS Core + `.omod`）与 `db`（MariaDB 10.11.7）。来源：https://raw.githubusercontent.com/openmrs/openmrs-distro-referenceapplication/3.8.0/docker-compose.yml

### 值得借鉴（判断）

1. **后端 `requiredModules` vs `awareOfModules` + 两阶段“先注册、后连线/刷新”（落点：`kernel/ModuleHost` 与 L0–L4 模块装配）**
   - 目标系统已实现“L0–L4 分层 + 硬依赖与可选协作 + 先注册后连接”，与 OpenMRS `ModuleFactory` 的拓扑排序和 `willStart`/`started` 阶段高度同构。值得进一步吸收的是 OpenMRS 的两项细化实践：
     - ① 为前端切片声明 **`backendDependencies`（模块/契约版本前置检查）**，当专科轻量切片只启用部分后端模块时，前端工作台可在装配期精确禁用或隐藏缺少对应后端模块的卡片/入口，而不是等点击后才吃 `503 MODULE_DISABLED`；
     - ② 区分 `willStart`（仅注册端口与表所有权，禁止调用他模块服务）与 `started`（全部端口连接完成后再启动后台轮询/Outbox 消费），避免可选端口尚未绑定时的竞态初始化。
2. **前端编译期/同仓静态化的 Extension Slot + 实施方 JSON 编排模型（落点：`apps/web` 的 `shell/` + 专科轻量切片工作台）**
   - 目标系统不需要 Webpack Module Federation 运行时跨仓动态拉包，但极其适合借鉴 O3 的 **Slot + Extension Instance（`name#suffix`）+ 权限/特性开关/条件表达式四态过滤** 思想：在单一 Vite + React 19 SPA 内，不同专科轻量切片（如冠心病切片 vs 肿瘤切片）或不同接入等级（L0.5/L1/L2/L3）通过声明式配置决定各临床工作台 Slot 渲染哪些模块组件、顺序以及可见条件，且同一组件可按不同配置实例化，无需为每个专科硬拷贝一套页面。
3. **`fhir2` 的 `Composite Service + Translator + 直连 SQL Dao` 分层（落点：11 个窄端口对接既有 HIS/EMR 时的适配层）**
   - 医院现场单类标准概念（如 `patient-encounter-feed` 或 `diagnostic-report-feed`）常分散在院内多个异构源表中。`fhir2` 把“协议入口、多源 Handler 路由、单向/双向 Translator、下推查询 Dao”拆清的做法，可直接用于设计 11 个窄端口在 `live` 模式下的医院适配器骨架。

### 不应借鉴或不适配（判断）

1. **运行时 Webpack Module Federation / `single-spa` 跨仓微前端拆分**：目标系统是单进程 SPA 单体，强行引入独立构建、import map 与跨微前端共享状态会大幅增加前端打包、版本漂移与 TypeScript 端到端类型校验成本，与现行 `packages/contracts` 严格强类型契约背道而驰。
2. **Spring AOP `AdvicePoint` 动态切入任意业务 Service 方法与独立 Module ClassLoader**：动态字节码/代理拦截会破坏目标系统用 AST 静态门禁（`verify:boundaries`）维护的显式 `PortRegistry` 边界与 100% 一表一主所有权，且极难排查并发事务边界。
3. **Java/Tomcat + MariaDB 多容器重栈与 R4/DSTU3-only `fhir2`**：与单 Node.js + SQLite 及 FHIR R5 `5.0.0` 基线不适配。

---

## 4. Bahmni

### 版本与许可证

- **版本**：Bahmni 为多仓组合发行版。关键组件在核验日状态如下：
  - `Bahmni/bahmni-core`：最新 GitHub Release 为 `1.3.0`（发布于 2025-10-10），`master` 持续演进。来源：https://github.com/Bahmni/bahmni-core/releases/tag/1.3.0
  - `Bahmni/bahmni-docker`（无 GitHub Release tag，按 `.env` 镜像版本管理）：`bahmni-standard/.env` 固定 `CONFIG=1.0.0`、`OPENMRS=1.1.2`、`OPENELIS=1.0.0`、`ODOO=1.0.0`（Odoo 16）、`ODOO_CONNECT=1.0.0`；`bahmni-lite/.env` 升级至 `OPENMRS=2.0.0`、`BAHMNI_WEB=2.0.0`、`CRATER=1.0.0`。来源：https://raw.githubusercontent.com/Bahmni/bahmni-docker/master/bahmni-standard/.env 、https://raw.githubusercontent.com/Bahmni/bahmni-docker/master/bahmni-lite/.env
  - `Bahmni/openerp-atomfeed-service`：`pom.xml` 为 `1.1.0-SNAPSHOT`，依赖 `atomfeed` `1.10.2-SNAPSHOT`。来源：https://raw.githubusercontent.com/Bahmni/openerp-atomfeed-service/master/pom.xml
  - 底层库 `ICT4H/atomfeed`：README 标注发布示例版本 `0.9.1`（Maven Central 最新版未核实）。来源：https://raw.githubusercontent.com/ICT4H/atomfeed/master/README.md
- **许可证（多组件异构）**：
  - `Bahmni/bahmni-core`：`1.3.0` 标签为 GNU AGPL v3.0，`master` 分支已切换为 **MPL 2.0 附加 Healthcare Disclaimer**；`Bahmni/openmrs-module-bahmniapps` 为 **MPL 2.0**；`Bahmni/openerp-atomfeed-service` 为 **GNU AGPL v3.0**；`Bahmni/bahmni-docker` 为 **MIT**；`ICT4H/atomfeed` 为 **Apache 2.0**。来源：https://raw.githubusercontent.com/Bahmni/bahmni-core/1.3.0/LICENSE 、https://raw.githubusercontent.com/Bahmni/bahmni-core/master/LICENSE 、https://raw.githubusercontent.com/Bahmni/openerp-atomfeed-service/master/LICENSE 、https://raw.githubusercontent.com/Bahmni/bahmni-docker/master/LICENSE 、https://raw.githubusercontent.com/ICT4H/atomfeed/master/README.md

### 架构要点（事实）

1. **子系统解耦与基于 AtomFeed 的 Pull-on-Notify 事件流集成**
   - Bahmni 将医院核心业务拆分为独立外部系统：EMR（OpenMRS + MySQL）、检验 LIS（Standard 版为 OpenELIS + PostgreSQL，Lite 版为 `bahmni-lab`）、计费/库存 ERP（Standard 版为 Odoo 16 + PostgreSQL，Lite 版为 Crater + MySQL），辅以 PACS 集成（`dcm4chee` + `pacs-integration` + PostgreSQL）、报表库（`bahmni-mart` + Metabase + PostgreSQL）和术语服务（`snowstorm-lite`）。来源：https://raw.githubusercontent.com/Bahmni/bahmni-docker/master/bahmni-standard/docker-compose.yml 、https://raw.githubusercontent.com/Bahmni/bahmni-docker/master/bahmni-lite/docker-compose.yml
   - **通信模式（轻量事件通知 + REST 回拉）**：发布者（如 OpenMRS 经 `org.ict4h.openmrs.openmrs-atomfeed` 模块）在数据库 `event_records` 表持久化轻量事件条目（`id`、`uuid`、`title`、`uri`、`object`、`category`、`tags`、`timestamp`，支持按自增序号或时间戳分片分页，唯一同步点为数据库）；下游消费同步服务（如 `openerp-atomfeed-service` / `odoo-connect`、`crater-atomfeed` 或 OpenELIS 内置消费者）通过定时批处理轮询 Atom Feed，收到事件通知后**再回调发布者的 REST API 拉取完整业务对象**，转换并写入下游数据库。来源：https://raw.githubusercontent.com/Bahmni/openerp-atomfeed-service/master/README.md 、https://raw.githubusercontent.com/ICT4H/atomfeed/master/README.md 、https://raw.githubusercontent.com/ICT4H/atomfeed/master/atomfeed-server/src/main/java/org/ict4h/atomfeed/server/domain/EventRecord.java 、https://raw.githubusercontent.com/Bahmni/bahmni-core/1.3.0/bahmnicore-omod/src/main/resources/config.xml

2. **四张账簿表与死信隔离机制**
   - 发布端维护 `event_records`（按 `category` 如 patient、encounter、lab、drug 分类）；消费端维护三张状态表：`markers`（记录某 Feed 已成功处理的最后游标/URI，支持断点续传）、`event_records_offset_marker`（缓存偏移加速扫描）和 `failed_events`（隔离处理失败的事件，避免单条脏数据阻塞主 Feed 消费，并由独立重试任务异步重放）。来源：https://raw.githubusercontent.com/Bahmni/openerp-atomfeed-service/master/README.md
   - 提供独立运维面板 `atomfeed-console`，直连各子系统数据库（如 OpenMRS DB、Odoo DB）查看消费游标滞后与 `failed_events` 错误栈。来源：https://raw.githubusercontent.com/Bahmni/bahmni-docker/master/bahmni-standard/docker-compose.yml 、仅据搜索摘要，未读原文（Bahmni Wiki `/atomfeed-console` 运维说明）。
   - `openerp-atomfeed-service` 还支持通过实现 `SaleOrderParameterProvider` 接口并以 Spring XML + JAR 扩展销售单参数，避免改写核心同步代码。来源：https://raw.githubusercontent.com/Bahmni/openerp-atomfeed-service/master/README.md

### 值得借鉴（判断）

1. **“轻量事件信封（Claim-Check）+ 游标 `markers` + 独立死信队列 `failed_events`”模式（落点：`patient-encounter-feed`、`service-request-feed`、`diagnostic-report-feed`、`medication-list` 与 `Outbox`）**
   - Bahmni 的 AtomFeed 本质上是“无需独立 MQ 中间件、完全依托关系数据库实现可断点续传的 pull-based feed + 死信隔离”：
     - **对入站只读旁路端口（L1 接入的 4 个 feed 类窄端口）**：目标系统在 `live` 模式对接既有 HIS/LIS/RIS 时，不需要引入 Kafka/RabbitMQ；在 SQLite 内维护按端口/数据源划分的 `ingest_markers`（消费游标/高水位）与 `ingest_failed_events`（单条映射失败隔离表，如院内未知药品/检验编码导致校验失败时不阻塞整条患者流），即可在单进程内实现极高韧性的 L1 旁路摄取。
     - **对出站 `Outbox`（`charge-capture`、`external-clinical-write`、`patient-channel`）**：采用“轻量事件引用 + 按需拉取最新快照（Claim-Check）”可避免在 `outbox_event` 载荷中堆积过时的大段临床数据，同时保留独立死信视图与受控人工重放能力。
2. **消费端“单条失败隔离、不阻塞全局进度”与面向运维的可观测控制台（落点：`Outbox` 与管理员运维视图）**
   - 医院现场最常见的集成故障是主数据字典不同步（如新开检验项未映射）。Bahmni 把异常事件转入 `failed_events` 并独立重试，主游标继续前进的设计，直接对应目标系统在 L1 旁路中防止“一条异常检验报告卡死全院推送”的刚需；需注意与目标系统既有 `ambiguous`（结果未知，禁止盲目自动重放）语义结合：校验/映射错误入 `failed_events` 可修字典后重放，外部写超时未知则进 `ambiguous` 先对账再决定。
3. **单一数据库作为唯一同步点（落点：单进程 + SQLite 部署体量）**
   - `ICT4H/atomfeed` 明确以数据库为唯一持久化同步状态，不强依赖外部消息中间件，这一理念与目标系统单节点 SQLite 零外部常驻中间件原则天然契合。

### 不应借鉴或不适配（判断）

1. **多系统、多异构数据库拼装架构（MySQL + 多个 PostgreSQL + 20+ Docker 容器）**：`bahmni-standard` 需要同时维护 OpenMRS(MySQL)、OpenELIS(PostgreSQL)、Odoo(PostgreSQL)、dcm4chee(PostgreSQL)、Mart/Metabase(PostgreSQL) 及多套独立同步连接器与明文凭证，运维复杂度极高，与目标系统“单进程模块化单体 + 单 SQLite 主库”定位截然相反。
2. **Atom XML 格式与高频轮询直连他库运维**：在现代院内集成与进程内模块化通信中，无需采用老旧的 Atom XML 协议（JSON/NDJSON 或类型化内部 `Outbox` 表更简洁）；`atomfeed-console` 跨库直连他系统数据库的方式也违背目标系统“窄端口隔离、不直查他模块/外部私有表”的边界红线。
3. **全异步最终一致拼装核心临床事务**：Bahmni 因 EMR 与 ERP/LIS 物理分库，挂号/开单/收费/发药之间不可避免地存在跨库延迟和同步漂移；目标系统在 `sandbox` 与自有核心切片内部已拥有 SQLite 单事务强一致能力，仅应在跨越医院既有 HIS/LIS/RIS 边界的窄端口处采用异步 feed / 幂等 Saga，切忌把内部模块通信降级成 AtomFeed 轮询。

---

## 5. OpenEMR

### 版本与许可证

- **版本**：`v8_5_0`（OpenEMR 8.5.0，发布于 2026-10-27）。来源：https://github.com/openemr/openemr/releases/tag/v8_5_0 、https://github.com/openemr/openemr/releases.atom
- **许可证**：GNU General Public License v3.0（SPDX: `GPL-3.0`）。来源：https://github.com/openemr/openemr/releases/tag/v8_5_0 （仓库 `LICENSE` 文件，API 文档确认开源主仓见 https://raw.githubusercontent.com/openemr/openemr/v8_5_0/Documentation/api/README.md ）

### 架构要点（事实）

1. **FHIR R4 API 边界与能力覆盖**
   - 严格基于 **FHIR R4（`4.0.1`）**，对外同时提供三套分离的 API 表面：OpenEMR 原生业务 REST API（`/apis/{site}/api`，需 `api:oemr` scope）、标准 FHIR R4 API（`/apis/{site}/fhir`，需 `api:fhir` scope）以及实验性患者门户 API（`/apis/{site}/portal`，需 `api:port` scope），通过 URL 中的 `{site}` 支持多站点（Multisite）。来源：https://raw.githubusercontent.com/openemr/openemr/v8_5_0/Documentation/api/README.md 、https://raw.githubusercontent.com/openemr/openemr/v8_5_0/Documentation/api/FHIR_API.md
   - 支持 **30+ 种 FHIR R4 资源**（涵盖管理类 `Patient`/`Practitioner`/`PractitionerRole`/`CareTeam`/`Encounter`/`Appointment`/`Group`、临床类 `AllergyIntolerance`/`Condition`/`Procedure`/`CarePlan`/`Goal`/`Task`、诊断类 `Observation`/`DiagnosticReport`/`ServiceRequest`/`Specimen`/`Media`、用药类 `Medication`/`MedicationRequest`/`MedicationDispense`/`Immunization`、文档类 `DocumentReference`/`Binary`、财务 `Coverage`、安全 `Provenance` 与术语 `ValueSet`），以及 Bulk Data Export v2.0.0（`$export`）和 `DocumentReference/$docref`；**无 FHIR R5 支持，文档中未见 FHIR Subscription 实现（未核实是否有社区插件）**。来源：https://raw.githubusercontent.com/openemr/openemr/v8_5_0/Documentation/api/FHIR_API.md
   - 写能力刻意收窄：绝大多数临床资源偏向读取/搜索投影，文档中显式标出完整读写语义的包括 `Patient`（create 等）与 `Task`（read/search/create/update），复杂内部业务操作仍通过内部 Service 层或标准 REST API 完成。来源：https://raw.githubusercontent.com/openemr/openemr/v8_5_0/Documentation/api/FHIR_API.md 、https://raw.githubusercontent.com/openemr/openemr/v8_5_0/Documentation/api/DEVELOPER_GUIDE.md

2. **SMART on FHIR v2.2.0 与细粒度授权模型**
   - 完整实现 **SMART on FHIR v2.2.0**、OAuth 2.0（RFC 6749）、OpenID Connect 1.0 与 PKCE（公共客户端强制），发布 `/fhir/.well-known/smart-configuration`，支持 POST 方式授权请求（`POST /oauth2/{site}/authorize`）、非对称客户端认证（`private_key_jwt` + `jwks_uri`）和 Token 自省（`POST /oauth2/{site}/introspect`）。来源：https://raw.githubusercontent.com/openemr/openemr/v8_5_0/Documentation/api/SMART_ON_FHIR.md
   - **`.cruds` 细粒度 Scope + 分类查询过滤（Granular Scopes）**：支持 `<context>/<Resource>.<permissions>[?<query>]` 语法，其中 `<context>` 严格区分 `patient/`（单患者上下文）、`user/`（登录医务人员权限内多患者）与 `system/`（后台无用户上下文）；权限位严格按 `cruds` 顺序组合（如 `.rs` 只读搜索、`.cud` 只写不读），并支持按 `category` 参数进一步收窄到资源子集（如 `patient/Observation.rs?category=...|vital-signs` 或 `DocumentReference.rs?category=...|clinical-note`），同时向后兼容 SMART v1 `.read`/`.write`。来源：https://raw.githubusercontent.com/openemr/openemr/v8_5_0/Documentation/api/AUTHORIZATION.md
   - **诊间 EHR Launch 机制**：在医生端患者摘要页以独立卡片（**SMART Enabled Apps**）发起拉起，要求客户端已启用且显式持有 `launch` scope（且申请 `user/*` scope 的临床应用需管理员审批）；点击 Launch 后携带 `iss`（FHIR 基址）与单次有效的 opaque `launch` token 跳转外部应用，换取 Access Token 时在响应体返回绑定后的 `patient`、`encounter` 与 `fhirUser`（如 `Practitioner/789`）上下文。来源：https://raw.githubusercontent.com/openemr/openemr/v8_5_0/Documentation/api/SMART_ON_FHIR.md

3. **部署与技术栈**
   - 基于 PHP `>=8.3.0` + MySQL/MariaDB（传统 Web 服务器 + PHP-FPM/Apache 架构），单机可部署但依赖外部 MySQL/MariaDB 进程，不支持 SQLite。来源：https://raw.githubusercontent.com/openemr/openemr/v8_5_0/composer.json 、https://raw.githubusercontent.com/openemr/openemr/v8_5_0/Documentation/api/DEVELOPER_GUIDE.md

### 值得借鉴（判断）

1. **L2 诊间上下文拉起的最小标准握手契约（落点：L2 接入等级、`staff-identity` 与 `patient-encounter-feed`）**
   - 目标系统 L2 目标是“由医院既有 HIS/EMR 在诊间拉起专科智能体工作台并传入当前医生、患者与就诊上下文”。OpenEMR 的 SMART EHR Launch 流程（`iss` + 一次性 opaque `launch` token → 服务端换取绑定 `fhirUser` + `patient` + `encounter` 的短期会话/令牌，并要求预注册审批）是较好的 L2 协议基线：即便国内医院既有 HIS 并非标准 SMART Host，也可在 `staff-identity` 端口抽象同一“一次性不透明上下文票据（opaque launch ticket）→ 服务端后端反查验真”的握手模式，杜绝把 `patientId`/`doctorId` 明文挂在 URL 参数里被篡改的风险。
2. **三类 API 表面物理分 scope（`api:fhir` / `api:oemr` / `api:port`）与面向患者端的强收窄模型（落点：`patient-channel` 公网反代暴露面）**
   - OpenEMR 用显式顶层前缀 scope 隔离临床 API、标准 FHIR 与患者门户 API，且在 `patient/` 上下文下天然锁死单一患者ID并可用 `?category=...` 裁剪可见子集（例如只让患者看特定分类的检验/随访文档，屏蔽未审或内部临床笔记）。目标系统在 `live` 模式下“公网只经反向代理暴露 `patient-channel`”时，应借鉴这种“独立门户凭证域 + 强制单患者上下文绑定 + 分类级白名单投影”的双重护栏。
3. **SMART v2 `.cruds` + 分类过滤语法用于细粒度 Agent / 外部端口授权（落点：`Agent Capability Grant` 与外部集成凭证）**
   - 目标系统当前已有单岗位私有 `Agent Capability Grant` 和 Operation allowlist；若未来演进为按资源/分类收窄只读访问（如某专科随访 Agent 仅可读 `Observation?category=vital-signs` 与 `laboratory`，不可读精神心理/社会史记录），OpenEMR 落地的 SMART v2 分类过滤语义是清晰且零歧义的参考格式。

### 不应借鉴或不适配（判断）

1. **GPL-3.0 源码直接复用**：许可证具有强传染性，仅可参考公开标准与文档思想，不可拷贝代码。
2. **PHP 8.3 + MySQL/MariaDB 技术栈与多站点 PHP 进程模型**：与目标系统单 Node.js + SQLite 架构完全异构。
3. **FHIR R4 绑定与全量 Bulk `$export` / CCD-A `$docref`**：超出目标系统 R5 `5.0.0` 及专科轻量切片边界；且 OpenEMR 缺少现代事件流/Subscription 机制，对 L1 实时旁路推送无借鉴价值。

---

## 对比表

| 维度 | Medplum (`v5.2.18`) | HAPI FHIR JPA (`v9.0.0`) | OpenMRS 3 (`Core 2.8.10` / `ESM v11.0.0`) | Bahmni (`Core 1.3.0` / `Docker 1.0–2.0`) | OpenEMR (`v8_5_0`) |
| --- | --- | --- | --- | --- | --- |
| **许可证** | Apache-2.0 | Apache-2.0 | MPL-2.0 + Healthcare Disclaimer | 异构（Core master MPL-2.0 / 1.3.0 AGPL-3.0；atomfeed-service AGPL-3.0；docker MIT；ICT4H atomfeed Apache-2.0） | GPL-3.0 |
| **FHIR 版本与 R5 现状** | 服务端固定 R4 `4.0.1`（R5 路线未核实） | 支持 DSTU2–R5 `5.0.0`；R5 原生 `SubscriptionTopic` | `fhir2` 仅 DSTU3 + R4，无 R5 | 依托 OpenMRS，以私有 REST/AtomFeed 为主 | 固定 R4 `4.0.1`，无 R5 |
| **模块与扩展机制** | Bots（Lambda/VM/Fission）+ Subscriptions | 统一 `@Hook` + 枚举 `Pointcut` 拦截器链 | 前端 Slot/Extension（四态过滤+MF）；后端 `.omod`（`required`/`awareOf`+两阶段刷新+AOP） | 继承 OpenMRS `.omod` + 同步连接器 Spring 扩展接口 | 内部 PHP Service + 多 API 面（`/api`、`/fhir`、`/portal`） |
| **子系统事件 / 集成模式** | R4 Subscription + BullMQ(Redis) + Webhook/WS + 失败熔断 | 内存/外部 MQ 通道 + R5 `SubscriptionTopicDispatcher` 业务事件派发 | 前后端解耦 REST + FHIR；后端无内置跨系统事件流 | 数据库 `event_records` + AtomFeed 拉取 + 消费 `markers` + `failed_events` 死信表 | 同步 REST/FHIR + Bulk `$export`，无内置事件订阅流 |
| **授权与患者范围模型** | `Project`（含只读 `link`）+ `AccessPolicy`（参数化/`criteria`/`compartment`/`meta.accounts`/字段级）+ `onBehalfOf` + SMART v2 交集 | `AuthorizationInterceptor`（写前检、读后审 + `_has` 校验）+ `PARTITION_ID` 分区（含 Patient ID 分区） | 细粒度 Privilege + 前端 Slot 权限/表达式过滤（无原生 FHIR compartment 策略引擎） | 沿用 OpenMRS 角色权限，跨子系统多为服务账号全量同步 | OAuth2 + SMART v2.2.0（`patient`/`user`/`system` + `.cruds` + `?category=` 过滤）+ EHR Launch |
| **核心运行栈与 DB** | Node/TS + PostgreSQL + Redis + 对象存储 | Java 17+ / Spring + PostgreSQL / SQL Server / Oracle（不支持 SQLite） | Java/Tomcat + MariaDB + Nginx/Webpack 多容器 | 20+ 容器（OpenMRS/MySQL + OpenELIS/Odoo/PG + 多同步器） | PHP 8.3+ + MySQL/MariaDB |
| **单进程 + SQLite 适配度** | 协议与授权模型高适配；物理层（PG/Redis/BullMQ/Lambda）不适配 | 拦截点与 Topic 语义高适配；JVM/JPA 与读后过滤不适配 | 后端两阶段装配与前端 Slot 配置高适配；动态 MF 与 AOP 不适配 | 数据库驱动游标/死信/Claim-Check 极高适配；多库多容器拓扑完全不适配 | EHR Launch 握手与分面 Scope 高适配；PHP/MySQL 栈不适配 |

---

## 对目标架构的建议

### 一、对四个核心架构问题的回答

#### 1. 模块与扩展机制：相比现有 L0–L4 模块装配，有哪些可借鉴之处？

目标系统现有的 `ModuleHost`（L0 `kernel/` + L1–L4 16 模块、区分硬依赖与可选协作、先注册后连接、`exit code 75` 受管重启与 `lastKnownGood` 回滚、AST 静态边界与 100% 一表一主所有权）在后端隔离严密性上已经优于 OpenMRS AOP 与 HAPI 全局反射拦截。可补充借鉴三点：
- **借鉴 OpenMRS `ModuleActivator` 的两阶段细化与前端 `backendDependencies`**：把 `ModuleHost` 启动显式拆为 `register`（仅声明表所有权、注册 Port 契约与元数据，禁止任何业务调用）→ `wire`（解析硬依赖与可选协作 Port）→ `start`（启动 Outbox 消费与定时任务）；同时前端切片清单显式声明依赖的后端模块与窄端口集合，在进入工作台前完成功能裁剪，避免运行期暴露无效入口触发 `503`。
- **借鉴 OpenMRS 3 的“静态化 Slot + Extension Instance + 四态可见性”**：不引入微前端动态加载，但在单一 Vite + React 19 SPA 内为临床工作台定义受控的 UI Slot（如患者头栏、诊间侧卡、医嘱质控卡、L2 快捷操作区），让不同专科切片与 L0.5–L3 接入等级通过声明式配置决定挂载哪些组件实例、顺序和权限/条件表达式。
- **借鉴 HAPI 的有限强类型 `Pointcut` 契约**：针对医院现场差异化的薄扩展（如 `payment-gate-policy` 的院内预付费/欠费规则、`external-clinical-write` 回写前校验），在 `CommandExecutor` 固定极少数强类型同步前置/异步后置扩展点，严禁自由 AOP 切入模块内部。

#### 2. 子系统之间的事件 / feed 集成模式：对 11 个窄端口与 Outbox 有何启发？

11 个窄端口天然分为 **入站读流（L1）**、**上下文/策略查询（L2）** 和 **出站受控写/通知（L3 与患者端）** 三类，五大对标项目给出极清晰的分治策略：
- **入站 feed 端口（`patient-encounter-feed`、`service-request-feed`、`diagnostic-report-feed`、`critical-alert-status`、`medication-list`）**：借鉴 **Bahmni AtomFeed 的三件套（`markers` 游标 + `failed_events` 单条死信隔离 + Claim-Check 按需拉取）**，在 SQLite 内为每个外部源维护持久化水位游标与隔离死信表；配合 **OpenMRS `fhir2` 的 `Translator + Handler`** 分层把院内异构 HIS/LIS/RIS 载荷统一归一化为内部 R5 投影，单条编码缺失进入死信表告警而不阻塞全院临床数据流。
- **出站写与通知端口（`charge-capture`、`external-clinical-write`、`patient-channel`）**：在现有持久化 SQLite `Outbox`（已具备 `lease` 与 `ambiguous` 状态）之上，叠加 **HAPI `SubscriptionTopicDispatcher` 的显式业务主题事件建模**（医生签批变更集 → Saga 逐步执行既有 Command → 写入带幂等键的明确业务主题 Outbox 记录），并叠加 **Medplum Subscription worker 的失败追踪自动熔断（circuit breaker）与出站 SSRF 白名单守卫**。同时坚持现有红线：`ambiguous` 必须先经幂等键查单对账，绝不退化为盲目重放。
- **诊间实时上下文与证据查询（`staff-identity`、`payment-gate-policy`、`external-evidence-source`）**：走同步窄端口调用 + 有界超时 + 明确降级（不经过异步 feed），其中 `staff-identity` 在 L2 接入时借鉴 **OpenEMR SMART EHR Launch 的一次性 opaque ticket 服务端反查换取上下文**。

#### 3. 授权模型（项目、角色、患者范围）：对“照护团队（care-team）”范围授权有何启发？

结合 Medplum（`Project` + 参数化 `AccessPolicy` + `meta.compartment` + `onBehalfOf` + SMART scope 交集）、HAPI（分区键全表贯穿 + `_has` 防越权推理）与 OpenEMR（`patient/`/`user/`/`system/` 三级上下文 + `?category=` 分类裁剪），目标系统的照护团队授权应按以下原则落地：
- **严格交集公式（单调收窄）**：沿用并扩展现有授权交集为：
  `认证主体（人类会话 / L2 Launch 票据 / 患者门户会话） ∩ 委派声明（若为 Agent 则绑定 onBehalfOf 人类身份，权限绝不超集） ∩ 作用域边界（sandbox/live + workspace_id + epoch） ∩ 岗位与操作白名单 ∩ 照护团队关系集合（SQL 下推） ∩ 可选资源分类过滤`。
- **服务端受控的照护团队物化关系表（借鉴 Medplum `meta.accounts` 服务端合并，摒弃 HAPI 读后过滤）**：在 SQLite 内维护服务端权威的 `care_team_membership` / `patient_care_scope` 关系表（由挂号接诊、住院分床/主治指派、专科入组、会诊授权或 L1 `patient-encounter-feed` 同步写入，拒绝客户端伪造），所有列表、搜索与 FHIR R5 读取都在 SQL `JOIN / EXISTS` 层下推过滤，确保分页总数、排序与延迟不泄漏越权患者。
- **独立 `patient-channel` 门户域（借鉴 OpenEMR `api:port` 与 `patient/` 强锁定）**：公网反向代理仅放行独立前缀路由，令牌强制绑定单一 `patient_id` 且默认应用最小字段/分类白名单，绝不复用院内员工会话体系。
- **Agent 变更集与签批隔离（借鉴 Medplum Bot 最小默认策略 + `onBehalfOf`）**：智能体在起草阶段仅拥有当前医生照护团队内的只读视图与草稿/变更集提交权；医生签批后，服务端 Saga 必须在签批提交事务内**重验签批人的当前照护团队资格与资源版本**，并以签批人类身份作为正式 Command 的执行主体（同时在审计中记录 `onBehalfOf` / 触发来源为 Agent 变更集）。

#### 4. 部署体量：哪些做法适配单进程 + SQLite，哪些不适配？

- **高度适配单进程 + SQLite 的做法**：
  - 数据库作为唯一异步同步与持久化状态点（Bahmni AtomFeed 的 `markers`/`failed_events` 思路 + 目标系统现有 SQLite `Outbox` 租约恢复）。
  - 编译期静态装配的模块化单体 + 声明式 UI Slot 配置（OpenMRS 后端拓扑装配 + O3 逻辑层 Slot 思想，去掉动态微前端壳）。
  - 写时索引 + 授权下推 SQL + 统一 `fhir_resource`/`fhir_history` 表加作用域前缀（HAPI `PARTITION_ID` 贯穿索引思想，去掉多表爆炸）。
  - 单进程内轻量熔断器、有界重试、出站 SSRF 校验与一次性 Launch Ticket 内存/SQLite 短生命期校验表。
- **明确不适配的做法**：
  - Medplum 的 PostgreSQL 专属特性、Redis 缓存/PubSub、BullMQ 独立 worker 集群、AWS Lambda / Fission / Node VM 动态 Bot 执行器。
  - HAPI 的 JVM/Hibernate 重量栈、多表 `HFJ_SPIDX_*`、以及依赖外部 MQ 的多节点 Subscription 广播。
  - OpenMRS 3 的运行时 Webpack Module Federation 多仓独立部署与 Spring AOP 动态代理。
  - Bahmni 的 20+ 容器异构多库拼装与跨库直连控制台。
  - OpenEMR 的 PHP/MySQL 运行栈。

---

### 二、逐项采纳建议（直接采用 / 借鉴思想后自研 / 不采用）

| 能力项 | 建议分类 | 核心理由与目标架构落点 |
| --- | --- | --- |
| **SMART App Launch v2.2.0 协议表面（`/.well-known/smart-configuration`、`.cruds` 语法、EHR Launch `iss`+`launch` 握手规范）** | **直接采用（标准子集）** | 在 `live` 模式 L2 接入及未来开放标准客户端时，直接按 HL7 SMART v2.2.0 规范定义握手参数与 scope 语法，零自造轮子；不照搬 OpenEMR/Medplum 实现代码。 |
| **基于数据库的入站游标（`markers`）+ 单条死信隔离（`failed_events`）+ Claim-Check 拉取** | **借鉴思想后自研** | 源自 Bahmni/ICT4H AtomFeed；落于 SQLite 专有表服务 5 个 L1 feed 窄端口，原生兼容单进程 SQLite 且无缝衔接现有 `ambiguous` 失败语义。 |
| **多因子单调收窄授权管道（成员策略 ∩ 角色 ∩ 照护团队关系表 ∩ `onBehalfOf` ∩ Scope/分类过滤）** | **借鉴思想后自研** | 综合 Medplum `accesspolicy.ts` 与 OpenEMR 分类过滤；以 SQLite 服务端权威照护团队表下推 SQL，补齐当前缺失的 `care-team` 边界与 Agent 委派链。 |
| **业务事件驱动的 Topic 投递 + 出站失败自动熔断 + SSRF 白名单** | **借鉴思想后自研** | 综合 HAPI `SubscriptionTopicDispatcher` 与 Medplum `subscription.ts`；直接增强现有 SQLite `OutboxDispatcher`，保障 L3 回写与患者端推送不阻塞主进程。 |
| **前端同仓声明式 UI Slot / Extension Instance + `backendDependencies` 前置裁剪** | **借鉴思想后自研** | 源自 OpenMRS 3 `esm-extensions` 与 `routes.json`；在单一 Vite + React 19 SPA 内支撑专科轻量切片与 L0.5–L3 界面裁剪，零微前端运行时税。 |
| **`ModuleHost` 细化 `register -> wire -> start` 三阶段 + 有限强类型 `Pointcut`** | **借鉴思想后自研** | 综合 OpenMRS `ModuleFactory`/`ModuleActivator` 与 HAPI 枚举 `Pointcut`；保留静态 AST 边界守卫，满足医院现场薄定制（如 `payment-gate-policy`）。 |
| **动态 `CapabilityStatement` / Operation Catalog 随装配 Profile 投影** | **借鉴思想后自研** | 吸取 HAPI 分区文档指出的“全局静态 CapabilityStatement 与租户/切片失真”教训，按当前启用的专科切片模块动态生成。 |
| **Medplum 物理栈（PG 按资源拆表、Redis、BullMQ、Lambda/VM Bot）** | **不采用** | 违背单进程 + SQLite 零常驻中间件定位，且动态脚本沙箱与“仅经签批变更集 + 既有 Command 执行”安全模型冲突。 |
| **HAPI 读后内存过滤授权（`AuthorizationInterceptor` 读路径）与 JVM/JPA 栈** | **不采用** | 存在分页/排序/时序侧信道泄漏且耗费 SQLite 读带宽；技术栈与部署体量不匹配。 |
| **OpenMRS 运行时 Module Federation 微前端与 Spring AOP 切面** | **不采用** | 破坏单一 SPA 端到端类型契约与静态模块边界门禁，增加医院单节点现场运维复杂度。 |
| **Bahmni 多库多容器拼装与 Atom XML 轮询协议** | **不采用** | 过度重型，跨库延迟会破坏本系统自有模块的单事务强一致优势。 |
| **任何参考项目的 FHIR R4 `4.0.1` 服务端模型** | **不采用** | 本系统已固定 FHIR R5 `5.0.0`，绝不混入 R4 内部模型（仅在对接外部 R4 医院接口的窄端口适配器边缘按需做单向/受控协议翻译）。 |

---

### 三、目标架构需要做出的关键决策点

1. **照护团队（Care-Team）真相源与更新时机**：在 `live` 模式下，照护团队归属（接诊医生、管床/主治组、专科随访团队、跨科会诊临时授权、紧急破窗 `break-glass`）是以医院既有 HIS 同步（`patient-encounter-feed`）为唯一来源，还是允许本系统专科切片内维护本地团队成员表并设置过期时间（TTL）？
2. **L2 诊间拉起协议选型**：国内公立医院既有 HIS/EMR 多数未实现标准 SMART App Launch。`staff-identity` 端口是否采用“内部统一抽象为一次性 Opaque Launch Ticket 换取会话，对外提供 SMART EHR Launch 适配器 + 院内 SSO/工号加密票据适配器”双实现？
3. **L1 旁路摄取的协议翻译边界（R4/私有接口 → R5）**：对标显示主流开源 EMR/FHIR 平台（Medplum、OpenMRS `fhir2`、OpenEMR）当前生产面仍以 R4 或私有 REST 为主。当 `live` 模式对接外部 R4/HL7 v2/院内私有 WebService 时，是否在 5 个 feed 窄端口适配器内部一次性归一化为系统内部领域 DTO + R5 投影，而不把任何 R4 结构泄漏进 L2 临床模块？
4. **Saga 执行 L3 `external-clinical-write` 时的部分失败与人工介入策略**：医生签批包含多步操作的变更集后，若其中涉及 `external-clinical-write` 或 `charge-capture` 出现 `ambiguous`（院内 HIS 超时未返回），Saga 是立即暂停整条链等待运维/医生查单对账，还是允许将本地已提交步骤与外部待对账步骤解耦显示，且是否设置明确的对账超时升级机制？
5. **`sandbox` 与 `live` 双世界在同一单进程内的隔离粒度**：生产院内部署时是否强制以启动配置锁定单世界（`live` 进程绝不允许加载 `case-simulation` 模块或合成账号），还是允许同一部署通过类似 Medplum `Project` 隔离并存演练工作区与真实工作区？（从风险隔离角度强烈建议评估“部署期物理锁定单模式” vs “运行期双工作区”的边界。）
6. **专科轻量切片的 UI 组合方式**：是否正式为 `apps/web` 引入受控的声明式 UI Slot 注册表（同仓静态编译、按 Runtime Assembly Profile + 接入等级 L0.5–L3 裁剪），以及是否要求前端切片清单显式声明对后端模块与 11 个窄端口的依赖契约？

---

## 来源清单

### Medplum（核验日：2026-12-06）
- Release `v5.2.18`：https://github.com/medplum/medplum/releases/tag/v5.2.18
- Releases Atom Feed（`v5.2.10`–`v5.2.18`、`v5.1.45`）：https://github.com/medplum/medplum/releases.atom
- 服务端 CapabilityStatement（`fhirVersion: '4.0.1'`）：https://raw.githubusercontent.com/medplum/medplum/v5.2.18/packages/server/src/fhir/metadata.ts
- 服务端授权与项目链接实现：https://raw.githubusercontent.com/medplum/medplum/v5.2.18/packages/server/src/fhir/accesspolicy.ts
- 服务端 SMART 配置与 Scope 解析：https://raw.githubusercontent.com/medplum/medplum/v5.2.18/packages/server/src/fhir/smart.ts
- 服务端 Subscription Worker 实现：https://raw.githubusercontent.com/medplum/medplum/v5.2.18/packages/server/src/workers/subscription.ts
- 服务端 Bot 执行引擎：https://raw.githubusercontent.com/medplum/medplum/v5.2.18/packages/server/src/bots/execute.ts
- 官方文档（Access Policies / Projects / Subscriptions / Bots / SMART / External IdP）：
  - https://www.medplum.com/docs/access/access-policies
  - https://www.medplum.com/docs/access/projects
  - https://www.medplum.com/docs/subscriptions
  - https://www.medplum.com/docs/bots/bot-basics
  - https://www.medplum.com/docs/integration/smart-app-launch
  - https://www.medplum.com/docs/auth/external-identity-providers

### HAPI FHIR JPA Server（核验日：2026-12-06）
- Release `v9.0.0` 与 Releases Feed：https://github.com/hapifhir/hapi-fhir/releases/tag/v9.0.0 、https://github.com/hapifhir/hapi-fhir/releases.atom
- Starter Release `image/v9.0.0-1`、README 与配置：https://github.com/hapifhir/hapi-fhir-jpaserver-starter/releases/tag/image/v9.0.0-1 、https://raw.githubusercontent.com/hapifhir/hapi-fhir-jpaserver-starter/master/README.md 、https://raw.githubusercontent.com/hapifhir/hapi-fhir-jpaserver-starter/master/src/main/resources/application.yaml
- Interceptors 文档：https://raw.githubusercontent.com/hapifhir/hapi-fhir/v9.0.0/hapi-fhir-docs/src/main/resources/ca/uhn/hapi/fhir/docs/interceptors/interceptors.md
- AuthorizationInterceptor 文档：https://raw.githubusercontent.com/hapifhir/hapi-fhir/v9.0.0/hapi-fhir-docs/src/main/resources/ca/uhn/hapi/fhir/docs/security/authorization_interceptor.md
- Partitioning 文档与 JPA Schema 文档：https://raw.githubusercontent.com/hapifhir/hapi-fhir/v9.0.0/hapi-fhir-docs/src/main/resources/ca/uhn/hapi/fhir/docs/server_jpa_partitioning/partitioning.md 、https://raw.githubusercontent.com/hapifhir/hapi-fhir/v9.0.0/hapi-fhir-docs/src/main/resources/ca/uhn/hapi/fhir/docs/server_jpa/schema.md
- 数据库支持与 FHIR 版本矩阵文档：https://raw.githubusercontent.com/hapifhir/hapi-fhir/v9.0.0/hapi-fhir-docs/src/main/resources/ca/uhn/hapi/fhir/docs/server_jpa/database_support.md 、https://raw.githubusercontent.com/hapifhir/hapi-fhir/v9.0.0/hapi-fhir-docs/src/main/resources/ca/uhn/hapi/fhir/docs/getting_started/versions.md
- SubscriptionTopic 派发源码与许可证头：https://raw.githubusercontent.com/hapifhir/hapi-fhir/v9.0.0/hapi-fhir-jpaserver-subscription/src/main/java/ca/uhn/fhir/jpa/topic/SubscriptionTopicDispatcher.java 、https://raw.githubusercontent.com/hapifhir/hapi-fhir/v9.0.0/hapi-fhir-jpaserver-model/src/main/java/ca/uhn/fhir/jpa/model/entity/StorageSettings.java

### OpenMRS 3（核验日：2026-12-06）
- `openmrs-core` `2.8.10` Release、LICENSE 与模块源码：https://github.com/openmrs/openmrs-core/releases/tag/2.8.10 、https://raw.githubusercontent.com/openmrs/openmrs-core/2.8.10/LICENSE 、https://raw.githubusercontent.com/openmrs/openmrs-core/2.8.10/api/src/main/java/org/openmrs/module/Module.java 、https://raw.githubusercontent.com/openmrs/openmrs-core/2.8.10/api/src/main/java/org/openmrs/module/ModuleFactory.java 、https://raw.githubusercontent.com/openmrs/openmrs-core/2.8.10/api/src/main/java/org/openmrs/module/ModuleActivator.java 、https://raw.githubusercontent.com/openmrs/openmrs-core/2.8.10/api/src/main/java/org/openmrs/module/Extension.java
- `openmrs-esm-core` `v11.0.0` Release、LICENSE、README 与 Extension/Dynamic Loading/Routes 源码：https://github.com/openmrs/openmrs-esm-core/releases/tag/v11.0.0 、https://raw.githubusercontent.com/openmrs/openmrs-esm-core/v11.0.0/LICENSE 、https://raw.githubusercontent.com/openmrs/openmrs-esm-core/v11.0.0/README.md 、https://raw.githubusercontent.com/openmrs/openmrs-esm-core/v11.0.0/packages/framework/esm-extensions/src/extensions.ts 、https://raw.githubusercontent.com/openmrs/openmrs-esm-core/v11.0.0/packages/framework/esm-extensions/src/store.ts 、https://raw.githubusercontent.com/openmrs/openmrs-esm-core/v11.0.0/packages/framework/esm-dynamic-loading/README.md 、https://raw.githubusercontent.com/openmrs/openmrs-esm-core/v11.0.0/packages/apps/esm-primary-navigation-app/src/routes.json
- O3 参考发行版 `3.8.0` 与部署拓扑：https://github.com/openmrs/openmrs-distro-referenceapplication/releases/tag/3.8.0 、https://raw.githubusercontent.com/openmrs/openmrs-distro-referenceapplication/3.8.0/docker-compose.yml
- FHIR2 模块架构与版本依赖：https://raw.githubusercontent.com/openmrs/openmrs-module-fhir2/master/README.md 、https://raw.githubusercontent.com/openmrs/openmrs-module-fhir2/master/pom.xml

### Bahmni（核验日：2026-12-06）
- `bahmni-core` `1.3.0` Release、LICENSE 与模块配置：https://github.com/Bahmni/bahmni-core/releases/tag/1.3.0 、https://raw.githubusercontent.com/Bahmni/bahmni-core/1.3.0/LICENSE 、https://raw.githubusercontent.com/Bahmni/bahmni-core/master/LICENSE 、https://raw.githubusercontent.com/Bahmni/bahmni-core/1.3.0/bahmnicore-omod/src/main/resources/config.xml
- `openerp-atomfeed-service` README、LICENSE 与 `pom.xml`：https://raw.githubusercontent.com/Bahmni/openerp-atomfeed-service/master/README.md 、https://raw.githubusercontent.com/Bahmni/openerp-atomfeed-service/master/LICENSE 、https://raw.githubusercontent.com/Bahmni/openerp-atomfeed-service/master/pom.xml
- `bahmni-docker` README、LICENSE、Standard 与 Lite 拓扑及版本变量：https://raw.githubusercontent.com/Bahmni/bahmni-docker/master/README.md 、https://raw.githubusercontent.com/Bahmni/bahmni-docker/master/LICENSE 、https://raw.githubusercontent.com/Bahmni/bahmni-docker/master/bahmni-standard/docker-compose.yml 、https://raw.githubusercontent.com/Bahmni/bahmni-docker/master/bahmni-standard/.env 、https://raw.githubusercontent.com/Bahmni/bahmni-docker/master/bahmni-lite/docker-compose.yml 、https://raw.githubusercontent.com/Bahmni/bahmni-docker/master/bahmni-lite/.env
- 底层 AtomFeed 库与 OpenMRS 发布器：https://raw.githubusercontent.com/ICT4H/atomfeed/master/README.md 、https://raw.githubusercontent.com/ICT4H/atomfeed/master/atomfeed-server/src/main/java/org/ict4h/atomfeed/server/domain/EventRecord.java 、https://raw.githubusercontent.com/ICT4H/openmrs-atomfeed/master/README.md

### OpenEMR（核验日：2026-12-06）
- Release `v8_5_0` 与 Releases Feed：https://github.com/openemr/openemr/releases/tag/v8_5_0 、https://github.com/openemr/openemr/releases.atom
- 官方 API / FHIR / SMART / Authorization / Developer 文档与运行时依赖：
  - https://raw.githubusercontent.com/openemr/openemr/v8_5_0/Documentation/api/README.md
  - https://raw.githubusercontent.com/openemr/openemr/v8_5_0/Documentation/api/FHIR_API.md
  - https://raw.githubusercontent.com/openemr/openemr/v8_5_0/Documentation/api/SMART_ON_FHIR.md
  - https://raw.githubusercontent.com/openemr/openemr/v8_5_0/Documentation/api/AUTHORIZATION.md
  - https://raw.githubusercontent.com/openemr/openemr/v8_5_0/Documentation/api/DEVELOPER_GUIDE.md
  - https://raw.githubusercontent.com/openemr/openemr/v8_5_0/composer.json

### 本次标注“未核实”的条目汇总
1. Medplum `v5.2.18` 官方关于 FHIR R5 后续支持路线图的一手声明原文。
2. HAPI FHIR `v9.0.0` 官方版本矩阵中 R5 支持级别是否已由 `8.2.0` 文档的 draft 样式升级为 release 样式。
3. `openmrs/openmrs-module-fhir2` 最新正式 release 标签版本号（已核实主干 `pom.xml` 为 `5.0.0-SNAPSHOT` 且仅含 DSTU3/R4 依赖）。
4. `ICT4H/atomfeed` 在 Maven Central 的最新正式发布版本号（README 示例为 `0.9.1`，Bahmni `openerp-atomfeed-service` 引用 `1.10.2-SNAPSHOT`）。
5. OpenEMR `v8_5_0` 是否存在非文档化的社区 FHIR Subscription 插件。
