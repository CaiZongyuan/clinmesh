import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { isForbiddenPublicSource } from '../../public-manifest.ts'

export type MechanismTableGroup = 'fhir' | 'command' | 'audit' | 'outbox'

export interface MechanismTableColumn {
  readonly name: string
  readonly sqlType: string
  readonly constraints: string
  readonly migration: string
}

export interface MechanismTableSchema {
  readonly name: string
  readonly group: MechanismTableGroup
  readonly summary: string
  readonly primaryKey: string
  readonly uniqueConstraints: readonly string[]
  readonly foreignKeys: readonly string[]
  readonly columns: readonly MechanismTableColumn[]
  readonly docPath: string
  readonly docRoute: string
  readonly docSection: string
  readonly migrationPath: string
  readonly migrationLine: number
  readonly ddlNote?: string
}

export type MechanismArchZone = 'edge' | 'tx' | 'storage' | 'async'
export type MechanismArchFilterTag = 'main' | 'audit' | 'outbox' | 'recovery'

export interface MechanismConceptModule {
  readonly id: string
  readonly name: string
  readonly subtitle: string
  readonly zone: MechanismArchZone
  readonly filterTags: readonly MechanismArchFilterTag[]
  readonly owns: readonly string[]
  readonly forbids: readonly string[]
  readonly docCitation: string
  readonly docRoute: string
  readonly codeAnchorIds: readonly string[]
}

export type MechanismSequenceId = 'happy' | 'idempotency' | 'recovery'

export interface MechanismSequenceDiagram {
  readonly id: MechanismSequenceId
  readonly label: string
  readonly caption: string
  readonly summary: string
  readonly docCitation: string
  readonly docRoute: string
  readonly codeAnchorIds: readonly string[]
  readonly chart: string
}

export type MechanismFailureClass =
  | 'validation'
  | 'authorization'
  | 'conflict'
  | 'transient'
  | 'ambiguous'
  | 'invariant'

export type MechanismRetryPolicy =
  | 'no-retry'
  | 'refresh-then-resubmit'
  | 'query-receipt-first'
  | 'bounded-retry'

export interface MechanismFailureRow {
  readonly id: string
  readonly failureClass: MechanismFailureClass
  readonly failureClassZh: string
  readonly errorCode: string
  readonly httpStatus: string
  readonly trigger: string
  readonly txAndAuditBehavior: string
  readonly retryPolicy: MechanismRetryPolicy
  readonly retryPolicyLabel: string
  readonly forbiddenAction: string
  readonly recoveryAction: string
  readonly docCitation: string
  readonly docRoute: string
}

export type MechanismSourceLayer =
  | 'contracts'
  | 'http-identity'
  | 'command-core'
  | 'sqlite-storage'
  | 'outbox'
  | 'tests'

export interface MechanismSourceAnchor {
  readonly id: string
  readonly layer: MechanismSourceLayer
  readonly label: string
  readonly symbol: string
  readonly path: string
  readonly lineNumber: number
  readonly totalLines: number
  readonly responsibility: string
  readonly docRef: string
  readonly docRoute: string
}

export interface MechanismAuthoritativeDoc {
  readonly path: string
  readonly route: string
  readonly title: string
  readonly summary: string
  readonly lineCount: number
}

export interface CommandMechanismProjection {
  readonly authoritativeDocs: readonly MechanismAuthoritativeDoc[]
  readonly conceptModules: readonly MechanismConceptModule[]
  readonly sequenceDiagrams: readonly MechanismSequenceDiagram[]
  readonly tables: readonly MechanismTableSchema[]
  readonly failureMatrix: readonly MechanismFailureRow[]
  readonly sourceAnchors: readonly MechanismSourceAnchor[]
  readonly stats: {
    readonly coreTableCount: number
    readonly failureClassCount: number
    readonly failureRowCount: number
    readonly sequenceDiagramCount: number
    readonly codeAnchorCount: number
    readonly testAnchorCount: number
  }
}

const ARCH_DOC_ROUTES = {
  fhirAndCommands: '/architecture/fhir-and-commands',
  storage: '/architecture/storage',
  securityAndReliability: '/architecture/security-and-reliability',
  testing: '/docs/testing',
} as const

const AUTHORITATIVE_DOC_SPECS = [
  {
    path: 'docs/architecture/fhir-and-commands.md',
    route: ARCH_DOC_ROUTES.fhirAndCommands,
    title: 'FHIR 与 Command 合同',
    summary: '统一 Command 信封、幂等五元组、乐观版本与预览提交合同',
  },
  {
    path: 'docs/architecture/storage.md',
    route: ARCH_DOC_ROUTES.storage,
    title: '存储、事务与 Outbox',
    summary: 'FHIR Store、SQLite STRICT/WAL 八步原子事务与 Outbox 租约',
  },
  {
    path: 'docs/architecture/security-and-reliability.md',
    route: ARCH_DOC_ROUTES.securityAndReliability,
    title: '安全、审计与可靠性',
    summary: '受信 ActorContext、六重授权交集、线性审计链与六类失败语义',
  },
] as const

const FAILURE_CLASSES: readonly MechanismFailureClass[] = [
  'validation',
  'authorization',
  'conflict',
  'transient',
  'ambiguous',
  'invariant',
]

const TABLE_GROUP_ORDER: Record<MechanismTableGroup, number> = {
  fhir: 0,
  command: 1,
  audit: 2,
  outbox: 3,
}

const SOURCE_LAYER_ORDER: Record<MechanismSourceLayer, number> = {
  contracts: 0,
  'http-identity': 1,
  'command-core': 2,
  'sqlite-storage': 3,
  outbox: 4,
  tests: 5,
}

const CONCEPT_MODULES: readonly MechanismConceptModule[] = [
  {
    id: 'comp-client',
    name: 'Web 工作台 / Agent CLI / 临床助手',
    subtitle: '前端表单、sessionStorage 隔离私稿与任务 Agent 入口',
    zone: 'edge',
    filterTags: ['main', 'recovery'],
    owns: [
      '为每次写意图生成独立 Idempotency-Key（8–128 字符）并在 sessionStorage 保存待恢复写意图。',
      '在请求信封中显式声明做决策时观察到的 expectedVersions（及高风险操作的预览 commitToken）。',
      'Web TanStack Query 在写成功后精确失效缓存并重新读取服务端事实，不复制状态机。',
    ],
    forbids: [
      '禁止绕过 Command 直接对 /fhir/R5/* 发起写操作或自报 Workspace/Epoch/岗位。',
      '禁止在网络中断结果未知时换新 Idempotency-Key 盲目重发。',
    ],
    docCitation: 'docs/architecture/storage.md · 浏览器未提交私稿',
    docRoute: ARCH_DOC_ROUTES.storage,
    codeAnchorIds: ['contracts-his-ops'],
  },
  {
    id: 'comp-http-id',
    name: 'HTTP 入口与 IdentityService',
    subtitle: 'X-Correlation-Id · assertTrustedMutation · resolveRequestActor',
    zone: 'edge',
    filterTags: ['main', 'recovery'],
    owns: [
      '生成不可由客户端指定的 X-Correlation-Id 并统一脱敏映射错误信封（apiErrorResponse）。',
      '通过 assertTrustedMutation() 守卫浏览器写请求可信 Origin（失败返回 403 CSRF_REJECTED）。',
      '从数据库权威重算 ActorContext（Better Auth 会话或 Agent Capability Grant 统一归一）。',
    ],
    forbids: [
      '禁止信任 Cookie/请求体中声明的 role、workspaceId 或 epoch。',
      '禁止在响应或 stderr 日志中泄漏原始异常堆栈、SQL 或敏感临床正文。',
    ],
    docCitation: 'docs/architecture/security-and-reliability.md · 认证与授权模型',
    docRoute: ARCH_DOC_ROUTES.securityAndReliability,
    codeAnchorIds: ['http-error-envelope', 'identity-csrf', 'identity-actor'],
  },
  {
    id: 'comp-executor',
    name: 'CommandExecutor 原子内核',
    subtitle: 'BEGIN IMMEDIATE · 查重 · 门禁 · 版本锁 · 审计 · 回执',
    zone: 'tx',
    filterTags: ['main', 'audit', 'recovery'],
    owns: [
      '以 commandRequestHash() 绑定 actingContext + expectedVersions + input + operation。',
      '在单次 BEGIN IMMEDIATE 事务中串行化幂等查重、assertActive、authorize、expectedVersions 与 handler 执行。',
      '主事务失败立即 ROLLBACK，并起独立短事务 #recordFailedAttempt() 记录无正文失败审计。',
    ],
    forbids: [
      '禁止在事务内等待浏览器或发起外部网络调用；不在 CommandExecutor 叠加应用层重试。',
      '禁止覆盖已完成回执，也不允许一次性凭据（replay="reject"）被二次重放。',
    ],
    docCitation: 'docs/architecture/fhir-and-commands.md · Idempotency & docs/architecture/storage.md · SQLite 事务',
    docRoute: ARCH_DOC_ROUTES.fhirAndCommands,
    codeAnchorIds: ['cmd-hash', 'cmd-execute', 'cmd-expected-versions', 'cmd-failed-audit'],
  },
  {
    id: 'comp-fhir-domain',
    name: '领域聚合与 FHIR Resource Store',
    subtitle: 'fhir_resource / fhir_history / fhir_sp_string + 领域业务表',
    zone: 'storage',
    filterTags: ['main'],
    owns: [
      '以 (workspace_id, epoch, ...) 复合主键与 ON DELETE RESTRICT 外键严格隔离每个数据世代。',
      'FhirRepository 同事务维护当前态、不可变历史与写时 Search 索引，按 owner_kind 区分只读投影。',
      '领域表以整数分金额、CHECK 枚举、库存下限与唯一分配键保护财务/临床不变量。',
    ],
    forbids: [
      '禁止 FHIR JSON 与领域表双向拥有同一事实；禁止在运行时执行任意 FHIRPath。',
      '禁止直接覆写已签署临床文书或历史资金快照。',
    ],
    docCitation: 'docs/architecture/storage.md · 数据架构与 SQLite 类型规则',
    docRoute: ARCH_DOC_ROUTES.storage,
    codeAnchorIds: ['sqlite-fhir-repo', 'sqlite-foundation-ddl', 'sqlite-workspace-repo'],
  },
  {
    id: 'comp-receipt-audit',
    name: '回执、线性审计链与 Action Trace',
    subtitle: 'command_receipt · command_effect · audit_head · audit_log · action_trace',
    zone: 'storage',
    filterTags: ['audit', 'recovery'],
    owns: [
      'command_receipt 同事务由 executing 转 completed，持久化 response_json 及三类追踪 ID。',
      'audit_head 通过 WHERE sequence=? AND hash=? 条件更新防分叉，同事务生成 FHIR AuditEvent 投影。',
      'action_trace 按 Scenario Run 顺序记录虚拟业务时间与 Effect 引用，支撑仿真重放评测。',
    ],
    forbids: [
      '禁止两个审计事件共享同一父 hash；禁止审计失败时仍提交业务写。',
      '禁止把原始请求正文、凭证或完整病历写入失败审计记录。',
    ],
    docCitation: 'docs/architecture/security-and-reliability.md · Provenance、AuditEvent 和日志',
    docRoute: ARCH_DOC_ROUTES.securityAndReliability,
    codeAnchorIds: ['cmd-audit-chain', 'cmd-read-receipt'],
  },
  {
    id: 'comp-outbox-recovery',
    name: 'OutboxDispatcher 与恢复端点',
    subtitle: 'outbox_event 租约调度 · /api/his/v1/command-receipts · payment.recover',
    zone: 'async',
    filterTags: ['outbox', 'recovery'],
    owns: [
      'OutboxRepository.claimNext() 以 lease_version 乐观锁与 leased_until 租约调度异步外部任务，崩溃自动回收。',
      'complete() 提交前重验 active Epoch，已关闭世代自动转 abandoned；外部未知严格保持 ambiguous。',
      'GET /api/his/v1/command-receipts 强制岗位一致只读恢复；外部未决资金通过 payment.recover 显式对账收敛。',
    ],
    forbids: [
      '禁止把 ambiguous 事件当作 retryable-failed 自动重领。',
      '禁止跨岗位或跨 Actor 读取他人 Command 回执。',
    ],
    docCitation: 'docs/architecture/storage.md · Outbox & docs/architecture/fhir-and-commands.md · 预览与提交',
    docRoute: ARCH_DOC_ROUTES.storage,
    codeAnchorIds: ['outbox-repo', 'outbox-dispatcher', 'http-receipt-endpoint', 'workflow-confirm-payment'],
  },
]

const SEQUENCE_DIAGRAMS: readonly MechanismSequenceDiagram[] = [
  {
    id: 'happy',
    label: '正常写入与 Outbox 派发',
    caption: '受控 Command 正常写入：HTTP 守卫 → SQLite BEGIN IMMEDIATE 原子事务 → 事务外 Outbox 租约调度',
    summary: '清晰标出“事务外预检 / BEGIN IMMEDIATE 强一致原子盒 / 事务外最终一致派发”三段边界。',
    docCitation: 'docs/architecture/storage.md · SQLite 事务 & Outbox',
    docRoute: ARCH_DOC_ROUTES.storage,
    codeAnchorIds: ['cmd-execute', 'outbox-repo', 'outbox-dispatcher'],
    chart: `sequenceDiagram
    autonumber
    participant C as 客户端 (Web / CLI)
    participant H as HTTP + IdentityService
    participant E as CommandExecutor
    participant DB as SQLite (WAL / STRICT)
    participant O as OutboxDispatcher

    C->>H: POST /api/his/v1/... (Idempotency-Key + expectedVersions + input)
    H->>H: 生成 X-Correlation-Id · assertTrustedMutation() · Zod 校验
    H->>DB: resolveRequestActor() 从数据库重算受信 ActorContext
    H->>E: execute(invocation, handler)
    E->>E: commandRequestHash(actingContext + expectedVersions + input)
    rect rgba(56, 139, 253, 0.08)
        Note over E,DB: BEGIN IMMEDIATE（单写者原子事务，< 1s，零网络 I/O）
        E->>DB: SELECT command_receipt（未命中）
        E->>DB: WorkspaceRepository.assertActive() + authorize()
        E->>DB: #checkExpectedVersions() 核对各 FHIR meta.versionId
        E->>DB: INSERT command_receipt (status='executing')
        E->>DB: handler 写入领域表 + fhir_resource/history/sp_string
        E->>DB: transaction.enqueue() → INSERT outbox_event (status='queued')
        E->>DB: #appendAudit() CAS 更新 audit_head + audit_log + AuditEvent
        E->>DB: #appendTrace() + INSERT command_effect
        E->>DB: UPDATE command_receipt SET status='completed', response_json=...
        E->>DB: COMMIT
    end
    E-->>C: 200 OK { data, effects, warnings, requestId, auditId }
    Note over O,DB: 事务外异步最终一致（不阻塞或反噬主响应）
    O->>DB: claimNext()（lease_owner / lease_version+1 / leased_until）
    O->>O: 调用外部模拟器处理器
    O->>DB: complete() 重验 active Epoch → status='completed'`,
  },
  {
    id: 'idempotency',
    label: '幂等重放与冲突分支',
    caption: '同一 Idempotency-Key 的三类分支：同载零写重放 vs 异载/换岗冲突 vs 一次性凭据禁止重放',
    summary: '体现 commandRequestHash 绑定岗位上下文的防误用设计，以及冲突时主事务回滚 + 独立脱敏失败审计的双事务机制。',
    docCitation: 'docs/architecture/fhir-and-commands.md · Idempotency',
    docRoute: ARCH_DOC_ROUTES.fhirAndCommands,
    codeAnchorIds: ['cmd-hash', 'cmd-execute', 'cmd-failed-audit'],
    chart: `sequenceDiagram
    autonumber
    participant C as 客户端
    participant E as CommandExecutor
    participant DB as SQLite (command_receipt / audit_log)

    C->>E: 重发请求（复用已有 Idempotency-Key）
    E->>E: 重新计算 requestHash（含 actingContext 岗位信息）
    E->>DB: BEGIN IMMEDIATE → SELECT command_receipt
    alt 哈希一致 且 status='completed' 且允许重放
        E->>E: storedCommandResponseSchema + dataSchema 校验
        E->>DB: COMMIT（零业务写入、零新审计、零新 Outbox）
        E-->>C: 200 OK 原样返回首次完整响应（同 requestId / auditId）
    else 哈希不一致（改入参 / 改版本 / 切换岗位）或 replay='reject'
        E->>DB: ROLLBACK（原回执与业务表完全不受影响）
        rect rgba(239, 68, 68, 0.08)
            Note over E,DB: 独立短事务 #recordFailedAttempt()
            E->>DB: BEGIN IMMEDIATE → assertKnown()
            E->>DB: INSERT audit_log (outcome='failed', 仅存 request_hash)
            E->>DB: INSERT AuditEvent (outcome='8') + action_trace ('failed')
            E->>DB: COMMIT
        end
        E-->>C: 409 Conflict { code: "IDEMPOTENCY_KEY_REUSED", correlationId }
    end`,
  },
  {
    id: 'recovery',
    label: '断网未知与对账恢复',
    caption: '结果未知后的两层恢复路径：① HTTP 断网走 /api/his/v1/command-receipts；② 外部未决走 payment.recover',
    summary: '强调 ClinMesh 的核心可靠性红线：绝不把超时或 ambiguous 当作普通失败换 key 盲目重做。',
    docCitation: 'docs/architecture/fhir-and-commands.md · 预览与提交 & docs/architecture/security-and-reliability.md · 失败语义',
    docRoute: ARCH_DOC_ROUTES.securityAndReliability,
    codeAnchorIds: ['http-receipt-endpoint', 'cmd-read-receipt', 'workflow-confirm-payment'],
    chart: `sequenceDiagram
    autonumber
    participant C as 客户端 (含 sessionStorage 挂起意图)
    participant API as HIS API (/command-receipts & /recover)
    participant DB as SQLite (command_receipt / collection_*)

    C->>API: POST /api/his/v1/payments/:previewId/actions/confirm (key-A)
    API->>DB: BEGIN IMMEDIATE → 写入全部状态 → COMMIT
    API--xC: 网络中断！响应丢失（客户端进入 ambiguous 未知态）
    Note over C: 严禁生成新 key-B 重发 POST！
    C->>API: GET /api/his/v1/command-receipts?operationId=payment.confirm&idempotencyKey=key-A
    API->>API: resolveReceiptActor() 强制校验同 Actor + 同 practitionerRoleId
    API->>DB: CommandExecutor.readReceipt()
    alt 命中 status='completed'
        API-->>C: 200 OK 返回原始完整 response（零写入恢复）
        Note over C: 结算本地挂起意图并刷新视图
    else 404 COMMAND_RECEIPT_NOT_FOUND
        API-->>C: 404（原事务未提交或已回滚；刷新版本后可安全决策）
    end
    opt 业务响应本身标明外部支付未决 (outcome='ambiguous', version=1)
        Note over C,DB: 余额检查 balance.unresolved > 0 锁定重复收费
        C->>API: POST /api/his/v1/payments/:paymentId/actions/recover (expectedPaymentVersion=1)
        API->>DB: 对账后仅追加 collection_resolution (version 1→2) 并放行下游 Outbox
        API-->>C: 200 OK 确定收敛
    end`,
  },
]

const FAILURE_DECISION_MATRIX: readonly MechanismFailureRow[] = [
  {
    id: 'f-validation-input',
    failureClass: 'validation',
    failureClassZh: '输入 / 契约校验失败',
    errorCode: 'INVALID_INPUT',
    httpStatus: '400',
    trigger: 'JSON 语法错、Zod schema 不通过、缺失或长度越界的 Idempotency-Key（非 8–128）、不支持的 FHIR Search 参数。',
    txAndAuditBehavior: '在进入 CommandExecutor 事务边界前即被 HTTP 层拦截；无数据库写，当前不写 audit_log。',
    retryPolicy: 'no-retry',
    retryPolicyLabel: '禁止重试',
    forbiddenAction: '原样重发同一错误请求。',
    recoveryAction: '修正请求头与 JSON payload 以符合 hisOperationCatalog Zod 契约后重新发起。',
    docCitation: 'security-and-reliability.md · 失败语义 & app.ts · invalidInputResponse',
    docRoute: ARCH_DOC_ROUTES.securityAndReliability,
  },
  {
    id: 'f-auth-csrf',
    failureClass: 'authorization',
    failureClassZh: '认证与权限拒绝',
    errorCode: 'CSRF_REJECTED / AUTHENTICATION_REQUIRED / AGENT_TOKEN_INVALID',
    httpStatus: '401 / 403',
    trigger: '浏览器写请求缺少白名单 Origin、未登录会话过期、或 Agent Capability Grant 无效/已过期/被撤销。',
    txAndAuditBehavior: '在进入 active Epoch 校验前被 IdentityService 拦截；无业务写，不写 audit_log。',
    retryPolicy: 'no-retry',
    retryPolicyLabel: '禁止重试',
    forbiddenAction: '通过修改客户端请求体角色或绕过 Origin 强行重试。',
    recoveryAction: '重新登录 Better Auth 会话，或向管理员申请新的有效 Agent Capability Grant。',
    docCitation: 'security-and-reliability.md · 认证 & identity-service.ts',
    docRoute: ARCH_DOC_ROUTES.securityAndReliability,
  },
  {
    id: 'f-auth-role',
    failureClass: 'authorization',
    failureClassZh: '岗位或操作越权',
    errorCode: 'ROLE_NOT_ALLOWED / OPERATION_NOT_ALLOWED',
    httpStatus: '403',
    trigger: '当前岗位不在该 Command 允许列表内、所选岗位在新 Epoch 无有效 PractitionerRole、或 Agent Grant 未授权目标 operationId。',
    txAndAuditBehavior: 'HTTP/Identity 层拒绝时不写审计；若在 CommandExecutor.authorize() 内拒绝则回滚并追加 outcome="failed" 审计。',
    retryPolicy: 'no-retry',
    retryPolicyLabel: '禁止重试',
    forbiddenAction: '隐式静默切岗或冒用系统角色（如 lis-system）。',
    recoveryAction: '显式通过服务端岗位切换动作切换到已授权岗位，或停止越权调用。',
    docCitation: 'security-and-reliability.md · 授权模型',
    docRoute: ARCH_DOC_ROUTES.securityAndReliability,
  },
  {
    id: 'f-conflict-idem',
    failureClass: 'conflict',
    failureClassZh: '幂等键复用冲突',
    errorCode: 'IDEMPOTENCY_KEY_REUSED',
    httpStatus: '409',
    trigger: '复用已有 Idempotency-Key 但载荷/expectedVersions/岗位上下文（actingContext）不同，或对 replay="reject" 的一次性凭据命令发起重放。',
    txAndAuditBehavior: '主事务 ROLLBACK（原 completed 回执绝对不受损），独立短事务记录不含正文的失败审计与 Action Trace。',
    retryPolicy: 'no-retry',
    retryPolicyLabel: '禁止原键重试',
    forbiddenAction: '试图覆盖原回执或忽略冲突重复提交。',
    recoveryAction: '若是新业务意图，必须生成全新 Idempotency-Key；若是想确认旧意图结果，改查 /api/his/v1/command-receipts。',
    docCitation: 'fhir-and-commands.md · Idempotency & command-executor.ts',
    docRoute: ARCH_DOC_ROUTES.fhirAndCommands,
  },
  {
    id: 'f-conflict-ver',
    failureClass: 'conflict',
    failureClassZh: '乐观并发版本冲突',
    errorCode: 'EXPECTED_VERSION_CONFLICT',
    httpStatus: '409',
    trigger: '#checkExpectedVersions() 检出任一目标 FHIR 资源 meta.versionId 与预期不等，或目标资源不存在/引用格式非法。',
    txAndAuditBehavior: '整笔 BEGIN IMMEDIATE 回滚（不留脏回执、不发 Outbox），独立短事务记录脱敏失败审计。',
    retryPolicy: 'refresh-then-resubmit',
    retryPolicyLabel: '刷新后重提',
    forbiddenAction: '不读取最新状态就机械把 expectedVersion + 1 盲目覆盖。',
    recoveryAction: '重新读取最新 FHIR/领域事实，核对业务变化（必要时重做预览），以新版本与新 Idempotency-Key 重新提交。',
    docCitation: 'fhir-and-commands.md · 版本与并发 & command-executor.ts',
    docRoute: ARCH_DOC_ROUTES.fhirAndCommands,
  },
  {
    id: 'f-conflict-context',
    failureClass: 'conflict',
    failureClassZh: '上下文/工作流状态冲突',
    errorCode: 'CONTEXT_INACTIVE / WORKFLOW_CONFLICT / INPATIENT_EPOCH_CONFLICT',
    httpStatus: '409',
    trigger: 'Workspace/Epoch 或 Scenario Run 已关闭/重置、5 分钟 commitToken 过期、预览已消费、或存在未决收款/退款阻塞新操作。',
    txAndAuditBehavior: '主事务回滚；对已知关闭 Epoch 仍保留 outcome="failed" 审计（见 command-executor.test.ts 迟到命令测试）。',
    retryPolicy: 'refresh-then-resubmit',
    retryPolicyLabel: '核验上下文后决策',
    forbiddenAction: '跨 Epoch 复用旧预览或旧会话请求继续写入新世代。',
    recoveryAction: '刷新当前活动 Epoch 与工作流状态；预览过期须重新 preview，未决资金须先 recover。',
    docCitation: 'security-and-reliability.md · 授权模型 & fhir-and-commands.md · 预览与提交',
    docRoute: ARCH_DOC_ROUTES.fhirAndCommands,
  },
  {
    id: 'f-transient-busy',
    failureClass: 'transient',
    failureClassZh: '瞬时忙 / 外部临时故障',
    errorCode: 'SQLite SQLITE_BUSY (>5s) / Outbox retryable-failed',
    httpStatus: '503 / Outbox failed',
    trigger: '高并发单写者等待超过 5 秒 busy_timeout，或 Outbox 外部模拟器返回明确可重试的瞬时失败（未产生未知副作用）。',
    txAndAuditBehavior: 'CommandExecutor 本身不叠加应用层事务重试；OutboxDispatcher 按指数退避更新 next_attempt_at，最多 maxAttempts 次（model-blocked 不消耗重试次数）。',
    retryPolicy: 'bounded-retry',
    retryPolicyLabel: '有界退避重试',
    forbiddenAction: '无限死循环重试或在未知是否落盘时更换 Idempotency-Key。',
    recoveryAction: '仅在确认 definitely_not_sent 或明确瞬时失败时执行有界退避重试；不确定时转入回执查询。',
    docCitation: 'storage.md · SQLite 事务 & Outbox & security-and-reliability.md · 失败语义',
    docRoute: ARCH_DOC_ROUTES.storage,
  },
  {
    id: 'f-ambiguous-net',
    failureClass: 'ambiguous',
    failureClassZh: '网络断连 / 外部结果未知',
    errorCode: 'outcome: ambiguous / outbox: ambiguous / COMMAND_RECEIPT_NOT_FOUND (404)',
    httpStatus: '断连 / 200(ambiguous) / 404',
    trigger: 'HTTP 响应在 COMMIT 后丢失，或外部支付/模拟器派发后崩溃/超时导致无法证实是否已生效。',
    txAndAuditBehavior: '服务端已提交回执永久保留；Outbox 置为 status="ambiguous" 停止自动重领；支付停留在未决 version=1 锁定重复收费。',
    retryPolicy: 'query-receipt-first',
    retryPolicyLabel: '先查回执 / 显式对账',
    forbiddenAction: '把超时或 ambiguous 当作普通失败直接换新 key 重做或自动重领 Outbox！',
    recoveryAction: '① 先用原 key + 原岗位查 GET /api/his/v1/command-receipts；② 若外部未决则显式调用 payment.recover / payment.multi-charge.recover 收敛。',
    docCitation: 'security-and-reliability.md · 失败语义 & fhir-and-commands.md · 预览与提交',
    docRoute: ARCH_DOC_ROUTES.securityAndReliability,
  },
  {
    id: 'f-invariant',
    failureClass: 'invariant',
    failureClassZh: '领域不变量违规',
    errorCode: 'WORKFLOW_CONFLICT / REGISTRATION_NUMBER_* / 库存不足 / 病案已归档',
    httpStatus: '409 / 422',
    trigger: '违反临床、财务或库存硬约束（如发药扣减破坏 quantity_on_hand >= delta、已归档病案再写、门诊号权威摘要校验失败）。',
    txAndAuditBehavior: 'SQLite CHECK/外键/条件更新或业务守卫触发整笔 ROLLBACK，并记录 outcome="failed" 审计。',
    retryPolicy: 'no-retry',
    retryPolicyLabel: '禁止重试，须改业务动作',
    forbiddenAction: '反复重发同一违反规则的命令，或绕过约束直接改表。',
    recoveryAction: '向操作者解释具体业务约束并改变业务动作（如更换可用批次、走更正/补充流程而非覆写已归档记录）。',
    docCitation: 'security-and-reliability.md · 失败语义 & storage.md · 门诊号发行状态',
    docRoute: ARCH_DOC_ROUTES.securityAndReliability,
  },
]

function compareAscii(a: string, b: string): number {
  if (a < b) return -1
  if (a > b) return 1
  return 0
}

function assertPublicPath(relPath: string): void {
  if (isForbiddenPublicSource(relPath)) {
    throw new Error(`extract-mechanisms: forbidden private path referenced: ${relPath}`)
  }
}

function readRepoUtf8(rootDir: string, relPath: string): string {
  assertPublicPath(relPath)
  return readFileSync(resolve(rootDir, relPath), 'utf8').replace(/\r\n/g, '\n')
}

function findLineNumber(content: string, needle: string, relPath: string): number {
  const lines = content.split('\n')
  const index = lines.findIndex(line => line.includes(needle))
  if (index === -1) {
    throw new Error(`extract-mechanisms: needle ${JSON.stringify(needle)} not found in ${relPath}`)
  }
  return index + 1
}

function parseCoreSqlTables(rootDir: string): MechanismTableSchema[] {
  const foundationPath = 'apps/server/drizzle/0000_foundation.sql'
  const roleMigPath = 'apps/server/drizzle/0042_command-receipt-role.sql'
  const agentMigPath = 'apps/server/drizzle/0043_dsh-agent-integration.sql'

  const foundation = readRepoUtf8(rootDir, foundationPath)
  const roleMig = readRepoUtf8(rootDir, roleMigPath)
  const agentMig = readRepoUtf8(rootDir, agentMigPath)

  const extraColumnsByTable = new Map<string, MechanismTableColumn[]>()
  for (const [migrationFile, sql] of [
    ['0042_command-receipt-role.sql', roleMig],
    ['0043_dsh-agent-integration.sql', agentMig],
  ] as const) {
    for (const line of sql.split('\n')) {
      const match = /^ALTER TABLE (\w+) ADD COLUMN (\w+)\s+([^;]+);/.exec(line.trim())
      if (match?.[1] !== undefined && match[2] !== undefined && match[3] !== undefined) {
        const list = extraColumnsByTable.get(match[1]) ?? []
        const typeParts = match[3].trim().split(/\s+/)
        list.push({
          name: match[2],
          sqlType: typeParts[0] ?? 'TEXT',
          constraints: typeParts.slice(1).join(' ') || 'NULLABLE',
          migration: migrationFile,
        })
        extraColumnsByTable.set(match[1], list)
      }
    }
  }

  const tableSpecs: readonly {
    readonly name: string
    readonly group: MechanismTableGroup
    readonly orderInGroup: number
    readonly summary: string
    readonly docPath: string
    readonly docRoute: string
    readonly docSection: string
    readonly ddlNote?: string
  }[] = [
    {
      name: 'fhir_resource',
      group: 'fhir',
      orderInGroup: 0,
      summary: '统一 FHIR R5 当前态表；不按资源类型拆表，通过 owner_kind 区分 fhir-native / domain-projection / fhir-native-immutable。',
      docPath: 'docs/architecture/storage.md',
      docRoute: ARCH_DOC_ROUTES.storage,
      docSection: 'FHIR Resource Store',
    },
    {
      name: 'fhir_history',
      group: 'fhir',
      orderInGroup: 1,
      summary: '同一逻辑资源每次变更的历史快照表，供 FHIR vread / history-instance 读取，不充当临床文书修订链。',
      docPath: 'docs/architecture/storage.md',
      docRoute: ARCH_DOC_ROUTES.storage,
      docSection: 'FHIR Resource Store',
    },
    {
      name: 'fhir_sp_string',
      group: 'fhir',
      orderInGroup: 2,
      summary: '写时同步维护的唯一 Search 索引表；每次资源写入在同事务整组删旧插新，支撑严格白名单检索与 db:reindex 重建。',
      docPath: 'docs/architecture/storage.md',
      docRoute: ARCH_DOC_ROUTES.storage,
      docSection: 'FHIR Resource Store',
    },
    {
      name: 'command_receipt',
      group: 'command',
      orderInGroup: 0,
      summary: '受控 Command 幂等与恢复核心表；BEGIN IMMEDIATE 内先插 executing，提交前转 completed 并持久化 response_json 与追踪 ID。',
      docPath: 'docs/architecture/fhir-and-commands.md',
      docRoute: ARCH_DOC_ROUTES.fhirAndCommands,
      docSection: 'Idempotency',
    },
    {
      name: 'command_effect',
      group: 'command',
      orderInGroup: 1,
      summary: '按顺序记录一次 Command 产生的全部可观察资源变化（created / updated 及新 versionId），外键强绑 command_receipt。',
      docPath: 'docs/architecture/security-and-reliability.md',
      docRoute: ARCH_DOC_ROUTES.securityAndReliability,
      docSection: 'Provenance、AuditEvent 和日志',
    },
    {
      name: 'audit_head',
      group: 'audit',
      orderInGroup: 0,
      summary: '每个 (workspace_id, epoch) 的哈希链头指针，以 WHERE sequence = ? AND hash = ? 条件更新保证线性链不分叉。',
      docPath: 'docs/architecture/security-and-reliability.md',
      docRoute: ARCH_DOC_ROUTES.securityAndReliability,
      docSection: 'Provenance、AuditEvent 和日志',
      ddlNote: '代码/迁移核对注记：security-and-reliability.md 概念描述中提及 audit_domain/version 字段，当前实际 SQLite 迁移（0000_foundation.sql）与 CommandExecutor 使用 (workspace_id, epoch, sequence, hash) 复合主键与条件更新实现同等功能。',
    },
    {
      name: 'audit_log',
      group: 'audit',
      orderInGroup: 1,
      summary: '权威 append-only 安全审计链（FHIR AuditEvent 为其只读投影），记录 Actor、岗位、操作、结果与规范化 request_hash，不存敏感正文。',
      docPath: 'docs/architecture/security-and-reliability.md',
      docRoute: ARCH_DOC_ROUTES.securityAndReliability,
      docSection: 'Provenance、AuditEvent 和日志',
    },
    {
      name: 'action_trace',
      group: 'audit',
      orderInGroup: 2,
      summary: '按 Scenario Run 顺序记录 Command 尝试、结果、Effect 引用与虚拟业务时间（virtual_timestamp），用于仿真重放与过程分析。',
      docPath: 'docs/architecture/security-and-reliability.md',
      docRoute: ARCH_DOC_ROUTES.securityAndReliability,
      docSection: 'Provenance、AuditEvent 和日志',
    },
    {
      name: 'outbox_event',
      group: 'outbox',
      orderInGroup: 0,
      summary: '事务内同写、事务外租约派发的持久事件表，承载外部模拟器异步联动，以 lease_version 与 status 防止并发重复提交与盲目重做。',
      docPath: 'docs/architecture/storage.md',
      docRoute: ARCH_DOC_ROUTES.storage,
      docSection: 'Outbox',
    },
  ]

  const lines = foundation.split('\n')

  const parsed = tableSpecs
    .slice()
    .sort((a, b) => (
      TABLE_GROUP_ORDER[a.group] - TABLE_GROUP_ORDER[b.group]
      || a.orderInGroup - b.orderInGroup
      || compareAscii(a.name, b.name)
    ))
    .map(spec => {
      const startIdx = lines.findIndex(line => line.trim() === `CREATE TABLE ${spec.name} (`)
      if (startIdx === -1) {
        throw new Error(`extract-mechanisms: CREATE TABLE ${spec.name} not found in ${foundationPath}`)
      }
      let endIdx = startIdx + 1
      while (endIdx < lines.length && !(lines[endIdx] ?? '').trim().startsWith(') STRICT')) {
        endIdx += 1
      }
      if (endIdx >= lines.length) {
        throw new Error(`extract-mechanisms: closing ") STRICT" for ${spec.name} not found in ${foundationPath}`)
      }
      const bodyText = lines.slice(startIdx + 1, endIdx).join('\n')

      const clauses: string[] = []
      let depth = 0
      let current = ''
      for (const ch of bodyText) {
        if (ch === '(') depth += 1
        if (ch === ')') depth -= 1
        if (ch === ',' && depth === 0) {
          clauses.push(current.replace(/\s+/g, ' ').trim())
          current = ''
        } else {
          current += ch
        }
      }
      if (current.trim() !== '') {
        clauses.push(current.replace(/\s+/g, ' ').trim())
      }

      const columns: MechanismTableColumn[] = []
      let primaryKey = ''
      const uniqueConstraints: string[] = []
      const foreignKeys: string[] = []

      for (const clause of clauses) {
        if (clause.startsWith('PRIMARY KEY')) {
          primaryKey = clause.replace(/^PRIMARY KEY\s*/, '')
        } else if (clause.startsWith('UNIQUE')) {
          uniqueConstraints.push(clause.replace(/^UNIQUE\s*/, ''))
        } else if (clause.startsWith('FOREIGN KEY')) {
          foreignKeys.push(clause)
        } else {
          const colMatch = /^(\w+)\s+(TEXT|INTEGER|REAL|BLOB)\s*(.*)$/.exec(clause)
          if (colMatch?.[1] !== undefined && colMatch[2] !== undefined) {
            columns.push({
              name: colMatch[1],
              sqlType: colMatch[2],
              constraints: (colMatch[3] ?? '').trim() || 'NULLABLE',
              migration: '0000_foundation.sql',
            })
          }
        }
      }

      for (const extra of extraColumnsByTable.get(spec.name) ?? []) {
        columns.push(extra)
      }

      uniqueConstraints.sort(compareAscii)
      foreignKeys.sort(compareAscii)

      return {
        name: spec.name,
        group: spec.group,
        summary: spec.summary,
        primaryKey,
        uniqueConstraints,
        foreignKeys,
        columns,
        docPath: spec.docPath,
        docRoute: spec.docRoute,
        docSection: spec.docSection,
        migrationPath: foundationPath,
        migrationLine: startIdx + 1,
        ...(spec.ddlNote === undefined ? {} : { ddlNote: spec.ddlNote }),
      }
    })

  return parsed
}

function extractSourceAnchors(rootDir: string): MechanismSourceAnchor[] {
  const specs: readonly {
    readonly id: string
    readonly layer: MechanismSourceLayer
    readonly label: string
    readonly symbol: string
    readonly path: string
    readonly needle: string
    readonly responsibility: string
    readonly docRef: string
    readonly docRoute: string
  }[] = [
    {
      id: 'contracts-his-ops',
      layer: 'contracts',
      label: 'HIS Operation Catalog 唯一权威目录',
      symbol: 'hisOperationErrorSchema / HisOperationDefinition',
      path: 'packages/contracts/src/his-operations.ts',
      needle: 'export const hisOperationErrorSchema',
      responsibility: '定义全部 HIS 与仿真操作的 canonical operation ID、HTTP/CLI 路径、风险分级、岗位 allowlist 与幂等/版本合同。',
      docRef: 'docs/architecture/fhir-and-commands.md#HIS Command API',
      docRoute: ARCH_DOC_ROUTES.fhirAndCommands,
    },
    {
      id: 'http-error-envelope',
      layer: 'http-identity',
      label: 'HTTP 统一错误映射与状态码分层',
      symbol: 'apiErrorResponse()',
      path: 'apps/server/src/app.ts',
      needle: 'function apiErrorResponse(',
      responsibility: '将 CommandConflictError、ExpectedVersionConflictError、WorkspaceContextError 统一映射为 409；将 CommandReceiptNotFoundError 映射为 404；屏蔽内部堆栈与 SQL。',
      docRef: 'docs/architecture/security-and-reliability.md#可观测性',
      docRoute: ARCH_DOC_ROUTES.securityAndReliability,
    },
    {
      id: 'http-receipt-endpoint',
      layer: 'http-identity',
      label: '公开 Command Receipt 恢复端点',
      symbol: 'GET /api/his/v1/command-receipts',
      path: 'apps/server/src/app.ts',
      needle: "app.get('/api/his/v1/command-receipts'",
      responsibility: '按 operationId + idempotencyKey 查询回执，并通过 resolveReceiptActor 强制校验当前岗位与 Agent Grant 授权。',
      docRef: 'docs/architecture/fhir-and-commands.md#65-idempotency',
      docRoute: ARCH_DOC_ROUTES.fhirAndCommands,
    },
    {
      id: 'http-payment-confirm',
      layer: 'http-identity',
      label: '代表性写命令 HTTP 入口（门诊支付确认）',
      symbol: 'POST /api/his/v1/payments/:previewId/actions/confirm',
      path: 'apps/server/src/modules/billing/http/routes.ts',
      needle: "router.post('/api/his/v1/payments/:previewId/actions/confirm'",
      responsibility: '依次执行 assertTrustedMutation、Zod 信封解析、resolveRequestActor 与 Idempotency-Key 头校验后进入 WorkflowService。',
      docRef: 'docs/architecture/fhir-and-commands.md#66-预览与提交',
      docRoute: ARCH_DOC_ROUTES.fhirAndCommands,
    },
    {
      id: 'identity-csrf',
      layer: 'http-identity',
      label: 'Origin / CSRF 写入守卫',
      symbol: 'IdentityService.assertTrustedMutation()',
      path: 'apps/server/src/modules/identity/application/identity-service.ts',
      needle: 'assertTrustedMutation(headers: Headers)',
      responsibility: '浏览器 Cookie 写请求强制校验可信 Origin（失败抛 CSRF_REJECTED）；纯 Agent Capability Grant 请求放行并转交 Token 校验。',
      docRef: 'docs/architecture/security-and-reliability.md#111-认证',
      docRoute: ARCH_DOC_ROUTES.securityAndReliability,
    },
    {
      id: 'identity-actor',
      layer: 'http-identity',
      label: '服务端受信 ActorContext 解析',
      symbol: 'IdentityService.resolveRequestActor() / resolveReceiptActor()',
      path: 'apps/server/src/modules/identity/application/identity-service.ts',
      needle: 'async resolveRequestActor(',
      responsibility: '从数据库重算 active Workspace/Epoch、Membership、PractitionerRole 与 Grant allowlist，绝不信任客户端自报身份。',
      docRef: 'docs/architecture/security-and-reliability.md#授权模型',
      docRoute: ARCH_DOC_ROUTES.securityAndReliability,
    },
    {
      id: 'cmd-hash',
      layer: 'command-core',
      label: '规范化请求指纹（含岗位上下文）',
      symbol: 'commandRequestHash()',
      path: 'apps/server/src/application/command-executor.ts',
      needle: 'export function commandRequestHash(',
      responsibility: '对 actingContext（岗位/科室/地点）+ expectedVersions + input + operation 排序后计算 SHA-256，防止同 key 换负载或换岗重用。',
      docRef: 'docs/architecture/fhir-and-commands.md#65-idempotency',
      docRoute: ARCH_DOC_ROUTES.fhirAndCommands,
    },
    {
      id: 'cmd-execute',
      layer: 'command-core',
      label: '受控 Command 原子执行引擎',
      symbol: 'CommandExecutor.execute()',
      path: 'apps/server/src/application/command-executor.ts',
      needle: 'execute<Input, Data>(',
      responsibility: '在单次 BEGIN IMMEDIATE 事务内串联查重、活跃上下文校验、authorize、expectedVersions、executing 回执、领域执行、审计链、Action Trace、Effect、completed 回执与提交后通知。',
      docRef: 'docs/architecture/storage.md#96-sqlite-事务',
      docRoute: ARCH_DOC_ROUTES.storage,
    },
    {
      id: 'cmd-read-receipt',
      layer: 'command-core',
      label: '按岗位绑定读取历史回执',
      symbol: 'CommandExecutor.readReceipt()',
      path: 'apps/server/src/application/command-executor.ts',
      needle: 'readReceipt(',
      responsibility: '强制按 (workspace_id, epoch, actor_id, practitioner_role_id, operation, idempotency_key) 检索已提交或执行中回执，未找到抛 404 COMMAND_RECEIPT_NOT_FOUND。',
      docRef: 'docs/architecture/fhir-and-commands.md#65-idempotency',
      docRoute: ARCH_DOC_ROUTES.fhirAndCommands,
    },
    {
      id: 'cmd-expected-versions',
      layer: 'command-core',
      label: '乐观并发 expectedVersions 校验',
      symbol: 'CommandExecutor.#checkExpectedVersions()',
      path: 'apps/server/src/application/command-executor.ts',
      needle: '#checkExpectedVersions(context: RepositoryContext',
      responsibility: '逐项读取 FHIR 资源核对 meta.versionId；格式非法、缺失或版本漂移均抛出 EXPECTED_VERSION_CONFLICT 并回滚整笔事务。',
      docRef: 'docs/architecture/fhir-and-commands.md#版本与并发',
      docRoute: ARCH_DOC_ROUTES.fhirAndCommands,
    },
    {
      id: 'cmd-audit-chain',
      layer: 'command-core',
      label: '同事务审计哈希链与 AuditEvent 投影',
      symbol: 'CommandExecutor.#appendAudit()',
      path: 'apps/server/src/application/command-executor.ts',
      needle: '  #appendAudit(',
      responsibility: '读取 audit_head 计算 SHA-256 哈希链、条件更新 head、写入 audit_log 并同事务创建只读 FHIR AuditEvent 投影。',
      docRef: 'docs/architecture/security-and-reliability.md#Provenance、AuditEvent 和日志',
      docRoute: ARCH_DOC_ROUTES.securityAndReliability,
    },
    {
      id: 'cmd-failed-audit',
      layer: 'command-core',
      label: '回滚后的独立失败审计落盘',
      symbol: 'CommandExecutor.#recordFailedAttempt()',
      path: 'apps/server/src/application/command-executor.ts',
      needle: '  #recordFailedAttempt(',
      responsibility: '主事务 ROLLBACK 后另起短事务写入 outcome=failed 的 audit_log 与 action_trace，仅留 requestHash，不落盘原始请求正文。',
      docRef: 'docs/architecture/fhir-and-commands.md#65-idempotency',
      docRoute: ARCH_DOC_ROUTES.fhirAndCommands,
    },
    {
      id: 'workflow-confirm-payment',
      layer: 'command-core',
      label: '典型业务 Command 实现（门诊收款确认与恢复）',
      symbol: 'OutpatientPaymentsService.confirmPayment() / recoverPayment()',
      path: 'apps/server/src/modules/billing/application/outpatient-payments.ts',
      needle: 'confirmPayment(input:',
      responsibility: '展示 preview/commit 签名 token 重验、余额不变量保护、领域聚合写入、FHIR ChargeItem 更新与 Outbox 下游入队的完整组合。',
      docRef: 'docs/architecture/fhir-and-commands.md#66-预览与提交',
      docRoute: ARCH_DOC_ROUTES.fhirAndCommands,
    },
    {
      id: 'sqlite-foundation-ddl',
      layer: 'sqlite-storage',
      label: '核心持久表 SQLite STRICT 架构定义',
      symbol: 'CREATE TABLE command_receipt / audit_log / outbox_event',
      path: 'apps/server/drizzle/0000_foundation.sql',
      needle: 'CREATE TABLE command_receipt (',
      responsibility: '以 (workspace_id, epoch, ...) 复合键、STRICT 类型、CHECK 枚举与 ON DELETE RESTRICT 外键在存储层强制数据不变量。',
      docRef: 'docs/architecture/storage.md#数据架构',
      docRoute: ARCH_DOC_ROUTES.storage,
    },
    {
      id: 'sqlite-workspace-repo',
      layer: 'sqlite-storage',
      label: 'Workspace / Epoch / Scenario Run 状态门禁',
      symbol: 'WorkspaceRepository.assertActive() / assertKnown()',
      path: 'apps/server/src/infrastructure/sqlite/workspace-repository.ts',
      needle: 'assertActive(context:',
      responsibility: '在事务内重验当前 Epoch 与 Scenario Run 是否处于 active 状态，阻止跨代迟到写入污染新 Epoch。',
      docRef: 'docs/architecture/security-and-reliability.md#授权模型',
      docRoute: ARCH_DOC_ROUTES.securityAndReliability,
    },
    {
      id: 'sqlite-fhir-repo',
      layer: 'sqlite-storage',
      label: 'FHIR Current / History / Search 原子仓储',
      symbol: 'FhirRepository.create() / update() / createProjection()',
      path: 'apps/server/src/infrastructure/sqlite/fhir-repository.ts',
      needle: 'export class FhirRepository',
      responsibility: '维护 fhir_resource 版本递增、fhir_history 不可变快照与 fhir_sp_string 索引同步，并通过 owner_kind 守卫只读投影。',
      docRef: 'docs/architecture/storage.md#FHIR Resource Store',
      docRoute: ARCH_DOC_ROUTES.storage,
    },
    {
      id: 'outbox-repo',
      layer: 'outbox',
      label: 'Outbox 租约认领与状态转移仓储',
      symbol: 'OutboxRepository.claimNext() / complete()',
      path: 'apps/server/src/infrastructure/sqlite/outbox-repository.ts',
      needle: 'claimNext(options: ClaimOptions)',
      responsibility: '以 lease_version 乐观锁认领到期或过期租约事件，完成前重验 active Epoch（过期转 abandoned），区分 completed / failed / ambiguous / model-blocked。',
      docRef: 'docs/architecture/storage.md#97-outbox',
      docRoute: ARCH_DOC_ROUTES.storage,
    },
    {
      id: 'outbox-dispatcher',
      layer: 'outbox',
      label: '事务外异步 Outbox 调度器',
      symbol: 'OutboxDispatcher.dispatchOnce()',
      path: 'apps/server/src/application/outbox-dispatcher.ts',
      needle: 'export class OutboxDispatcher',
      responsibility: '在同步 Command 事务提交后于事务外调用外部处理器，采用指数退避重试与过期租约回收，严禁把 ambiguous 盲目重发。',
      docRef: 'docs/architecture/storage.md#97-outbox',
      docRoute: ARCH_DOC_ROUTES.storage,
    },
    {
      id: 'test-command-executor',
      layer: 'tests',
      label: 'CommandExecutor 幂等、回滚、隔离与关闭 Epoch 单测',
      symbol: "describe('CommandExecutor')",
      path: 'apps/server/tests/command-executor.test.ts',
      needle: "describe('CommandExecutor'",
      responsibility: '验证同键重放、异载冲突、一次性凭据脱敏禁重放、异常全回滚但保留失败审计、跨 Workspace/Epoch 隔离以及迟到命令拦截。',
      docRef: 'docs/TESTING.md',
      docRoute: ARCH_DOC_ROUTES.testing,
    },
    {
      id: 'test-outbox-dispatcher',
      layer: 'tests',
      label: 'Outbox 崩溃租约回收与模型控制等待测试',
      symbol: "describe('persistent outbox dispatcher')",
      path: 'apps/server/tests/outbox-dispatcher.test.ts',
      needle: "describe('persistent outbox dispatcher'",
      responsibility: '验证进程重启后过期 lease 自动由新 worker 接管且不重复创建事件，以及 model-blocked 归还重试次数的状态转移。',
      docRef: 'docs/architecture/storage.md#97-outbox',
      docRoute: ARCH_DOC_ROUTES.storage,
    },
    {
      id: 'test-runtime-errors',
      layer: 'tests',
      label: 'HTTP 错误边界与 X-Correlation-Id 脱敏测试',
      symbol: 'runtime-error-http.test.ts',
      path: 'apps/server/tests/runtime-error-http.test.ts',
      needle: 'describe(',
      responsibility: '验证未知异常与业务错误统一携带 X-Correlation-Id 且不泄漏原始堆栈、内部 SQL 或请求正文。',
      docRef: 'docs/architecture/security-and-reliability.md#可观测性',
      docRoute: ARCH_DOC_ROUTES.securityAndReliability,
    },
  ]

  const fileCache = new Map<string, string>()
  const readCached = (relPath: string): string => {
    const existing = fileCache.get(relPath)
    if (existing !== undefined) return existing
    const content = readRepoUtf8(rootDir, relPath)
    fileCache.set(relPath, content)
    return content
  }

  return specs
    .map(spec => {
      const content = readCached(spec.path)
      const totalLines = content.split('\n').length
      const lineNumber = findLineNumber(content, spec.needle, spec.path)
      return {
        id: spec.id,
        layer: spec.layer,
        label: spec.label,
        symbol: spec.symbol,
        path: spec.path,
        lineNumber,
        totalLines,
        responsibility: spec.responsibility,
        docRef: spec.docRef,
        docRoute: spec.docRoute,
      }
    })
    .sort((a, b) => (
      SOURCE_LAYER_ORDER[a.layer] - SOURCE_LAYER_ORDER[b.layer]
      || compareAscii(a.path, b.path)
      || a.lineNumber - b.lineNumber
      || compareAscii(a.id, b.id)
    ))
}

function verifyFailureClassesInDoc(securityDocContent: string): void {
  for (const failureClass of FAILURE_CLASSES) {
    if (!securityDocContent.includes(`\`${failureClass}\``)) {
      throw new Error(
        `extract-mechanisms: failure class \`${failureClass}\` not found in docs/architecture/security-and-reliability.md`,
      )
    }
  }
}

function verifyAnchorReferences(anchors: readonly MechanismSourceAnchor[]): void {
  const anchorIds = new Set(anchors.map(anchor => anchor.id))
  for (const mod of CONCEPT_MODULES) {
    for (const id of mod.codeAnchorIds) {
      if (!anchorIds.has(id)) {
        throw new Error(`extract-mechanisms: concept module ${mod.id} references missing anchor ${id}`)
      }
    }
  }
  for (const seq of SEQUENCE_DIAGRAMS) {
    for (const id of seq.codeAnchorIds) {
      if (!anchorIds.has(id)) {
        throw new Error(`extract-mechanisms: sequence diagram ${seq.id} references missing anchor ${id}`)
      }
    }
  }
}

export function extractCommandMechanismProjection(rootDir: string): CommandMechanismProjection {
  const authoritativeDocs: MechanismAuthoritativeDoc[] = AUTHORITATIVE_DOC_SPECS.map(spec => {
    const content = readRepoUtf8(rootDir, spec.path)
    if (spec.path === 'docs/architecture/security-and-reliability.md') {
      verifyFailureClassesInDoc(content)
    }
    return {
      path: spec.path,
      route: spec.route,
      title: spec.title,
      summary: spec.summary,
      lineCount: content.split('\n').length,
    }
  })

  const tables = parseCoreSqlTables(rootDir)
  const sourceAnchors = extractSourceAnchors(rootDir)
  verifyAnchorReferences(sourceAnchors)

  const codeAnchorCount = sourceAnchors.filter(anchor => anchor.layer !== 'tests').length
  const testAnchorCount = sourceAnchors.filter(anchor => anchor.layer === 'tests').length

  return {
    authoritativeDocs,
    conceptModules: CONCEPT_MODULES,
    sequenceDiagrams: SEQUENCE_DIAGRAMS,
    tables,
    failureMatrix: FAILURE_DECISION_MATRIX,
    sourceAnchors,
    stats: {
      coreTableCount: tables.length,
      failureClassCount: FAILURE_CLASSES.length,
      failureRowCount: FAILURE_DECISION_MATRIX.length,
      sequenceDiagramCount: SEQUENCE_DIAGRAMS.length,
      codeAnchorCount,
      testAnchorCount,
    },
  }
}
