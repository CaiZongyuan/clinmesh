import { z } from 'zod'
import {
  HUMAN_ONLY_NO_AGENT_GRANT_OPERATION_IDS,
  hisOperationCatalog,
  isHisOperationEnabled,
  isHumanOnlyNoAgentGrantOperation,
  type HisOperationDefinition,
} from './his-operations.ts'
import type { ContractModuleId, WorldMode } from './runtime-assembly.ts'

export const agentPermissionTierSchema = z.enum(['allow', 'confirm', 'deny'])
export type AgentPermissionTier = z.infer<typeof agentPermissionTierSchema>

export const agentActivityEventCategorySchema = z.enum([
  'perceive',
  'navigate',
  'draft',
  'compute',
  'verify',
  'approval',
  'revert',
])
export type AgentActivityEventCategory = z.infer<typeof agentActivityEventCategorySchema>

export const agentBlacklistRuleSchema = z.object({
  id: z.string().min(1),
  surface: z.enum(['backend', 'frontend', 'both']),
  pattern: z.string().min(1),
  titleZh: z.string().min(1),
  titleEn: z.string().min(1),
  reasonZh: z.string().min(1),
  reasonEn: z.string().min(1),
}).strict()
export type AgentBlacklistRule = z.infer<typeof agentBlacklistRuleSchema>

export const agentEventDefinitionSchema = z.object({
  id: z.string().min(1),
  category: agentActivityEventCategorySchema,
  surface: z.enum(['frontend', 'backend', 'both']),
  permission: agentPermissionTierSchema,
  titleZh: z.string().min(1),
  titleEn: z.string().min(1),
  descriptionZh: z.string().min(1),
  descriptionEn: z.string().min(1),
  visualMode: z.enum(['scan', 'cursor-click', 'cursor-fill', 'region-glow', 'approval-beacon', 'revert-flash']),
  tools: z.array(z.string().min(1)),
}).strict()
export type AgentEventDefinition = z.infer<typeof agentEventDefinitionSchema>

export const agentOperationPolicyItemSchema = z.object({
  operationId: z.string().min(1),
  toolName: z.string().min(1),
  mode: z.string().min(1),
  risk: z.enum(['read', 'write', 'high-risk-write']),
  permission: agentPermissionTierSchema,
  summary: z.string().min(1),
}).strict()
export type AgentOperationPolicyItem = z.infer<typeof agentOperationPolicyItemSchema>

export const agentCapabilitiesManifestSchema = z.object({
  policyMode: z.literal('blacklist-default-allow'),
  roleCode: z.string().min(1),
  codeExecutionEnabled: z.boolean(),
  summaryZh: z.string().min(1),
  summaryEn: z.string().min(1),
  blacklist: z.array(agentBlacklistRuleSchema),
  events: z.array(agentEventDefinitionSchema),
  counts: z.object({
    totalRoleOperations: z.number().int().nonnegative(),
    defaultAllowedOperations: z.number().int().nonnegative(),
    confirmationGatedOperations: z.number().int().nonnegative(),
    blacklistedOperations: z.number().int().nonnegative(),
  }).strict(),
  confirmationOperations: z.array(agentOperationPolicyItemSchema),
  sampleDefaultAllowedOperations: z.array(agentOperationPolicyItemSchema),
}).strict()
export type AgentCapabilitiesManifest = z.infer<typeof agentCapabilitiesManifestSchema>

const HUMAN_ONLY_GOVERNANCE_PATTERN = [...HUMAN_ONLY_NO_AGENT_GRANT_OPERATION_IDS]
  .toSorted()
  .join(' | ')

export const AGENT_HARD_BLACKLIST_RULES: readonly AgentBlacklistRule[] = [
  {
    id: 'deny.auth-session',
    surface: 'backend',
    pattern: 'auth.*',
    titleZh: '身份认证与角色切换接口',
    titleEn: 'Authentication & role-switching operations',
    reasonZh: '助手必须严格继承当前登录医生身份，禁止自行登录、登出或切换工作角色。',
    reasonEn: 'Assistant strictly inherits the signed-in clinician session and cannot sign in, sign out, or switch roles.',
  },
  {
    id: 'deny.agent-self-admin',
    surface: 'backend',
    pattern: 'agent.*',
    titleZh: '助手自身会话与密钥管理',
    titleEn: 'Assistant session & provider key admin',
    reasonZh: '禁止助手自我修改模型配置、API Key 或跨会话读取其他接诊记录。',
    reasonEn: 'Prevents the assistant from altering provider keys, model config, or accessing other sessions.',
  },
  {
    id: 'deny.human-only-governance',
    surface: 'backend',
    pattern: HUMAN_ONLY_GOVERNANCE_PATTERN,
    titleZh: '禁止智能体代理的人类/系统专属治理与接诊入口操作',
    titleEn: 'Operations excluded from all agent grants and built-in assistant tools',
    reasonZh: '创建职工账号（含一次性明文激活码）、院内术语映射审核、入站死信丢弃、院内接入评估正式确认与门诊直入接诊仅限授权人类（或受控系统主体）直接执行，禁止暴露给内置助手或任何外部 Agent Grant（含 sandbox evaluation）。',
    reasonEn: 'Staff provisioning, hospital concept mapping review, inbound dead-letter discard, integration assessment confirmation, and outpatient direct intake are restricted to authorized humans (or allowlisted system principals) and excluded from both built-in assistant tools and external Agent Grants.',
  },
  {
    id: 'deny.hidden-truth',
    surface: 'frontend',
    pattern: '[data-agent-hidden]',
    titleZh: '隐藏病例真值与助手自身侧栏控件',
    titleEn: 'Hidden case truth & sidebar self-controls',
    reasonZh: '严格遵守临床 Reveal Policy，隔离未公开病例真值并防止助手误操作自身聊天框。',
    reasonEn: 'Enforces clinical Reveal Policy and prevents the assistant from clicking its own sidebar.',
  },
  {
    id: 'deny.secret-readout',
    surface: 'frontend',
    pattern: '[data-agent-secret]',
    titleZh: '敏感密钥/口令明文回显',
    titleEn: 'Secret field plaintext readout',
    reasonZh: '密码、API Key 与敏感口令字段禁止明文读取或输出至模型上下文。',
    reasonEn: 'Passwords, API keys, and credentials are always redacted from agent snapshots.',
  },
]

export const AGENT_ACTIVITY_EVENT_CATALOG: readonly AgentEventDefinition[] = [
  {
    id: 'event.perceive',
    category: 'perceive',
    surface: 'both',
    permission: 'allow',
    titleZh: '感知页面与读取临床数据',
    titleEn: 'Perceive workspace & read clinical data',
    descriptionZh: '扫描当前工作区控件、未保存手改内容、病例摘要、检验影像报告、生命体征与指南评分。',
    descriptionEn: 'Inspect active workspace controls, unsaved clinician edits, case details, lab/imaging reports, vitals, and guidelines.',
    visualMode: 'scan',
    tools: ['ui_read_workspace', 'macro_clinical_briefing', 'doctor_case_get', 'read_visible_case_summary', 'read_lab_results', 'read_imaging_reports', 'read_medication_orders', 'read_vital_trends'],
  },
  {
    id: 'event.navigate',
    category: 'navigate',
    surface: 'frontend',
    permission: 'allow',
    titleZh: '切换工作区栏位与界面导航',
    titleEn: 'Navigate workspace tabs & UI panels',
    descriptionZh: '在问诊对话、病历记录、诊断、检验检查、处方、住院各分区页签与面板之间自由切换、展开与筛选。',
    descriptionEn: 'Switch between consultation, medical record, diagnosis, lab/imaging, prescription, and inpatient tabs or expand panels.',
    visualMode: 'cursor-click',
    tools: ['ui_navigate_workspace', 'ui_act_workspace'],
  },
  {
    id: 'event.draft',
    category: 'draft',
    surface: 'both',
    permission: 'allow',
    titleZh: '自动起草病历、医嘱草稿与预填表单',
    titleEn: 'Draft clinical notes, orders & stage forms',
    descriptionZh: '自动撰写结构化病历草稿、诊断草稿、处方草稿、检查检验申请草稿并实时预填页面未保存字段（自动避开医生手改字段）。',
    descriptionEn: 'Draft structured clinical documents, diagnoses, prescriptions, and lab/imaging requests, and stage unsaved UI fields while protecting human edits.',
    visualMode: 'cursor-fill',
    tools: ['ui_stage_form_draft', 'macro_consultation_ask', 'encounter_clinical_document_draft_set', 'encounter_diagnosis_draft_set', 'encounter_prescription_draft_set', 'encounter_laboratory_request_draft_set'],
  },
  {
    id: 'event.compute',
    category: 'compute',
    surface: 'backend',
    permission: 'allow',
    titleZh: '按需工具发现与临床流程指引',
    titleEn: 'On-demand tool discovery & clinical playbooks',
    descriptionZh: '按需检索全量角色授权 HIS 操作、查阅临床 Playbook、执行门诊写前预检与目录检索。',
    descriptionEn: 'Discover deferred role-authorized HIS operations, consult clinical playbooks, and run preflight or catalog lookups.',
    visualMode: 'region-glow',
    tools: ['tool_search', 'read_clinical_playbook', 'list_agent_capabilities', 'macro_outpatient_write_preflight', 'macro_search_clinical_catalog'],
  },
  {
    id: 'event.verify',
    category: 'verify',
    surface: 'backend',
    permission: 'allow',
    titleZh: '预签核验与完诊质控安全审计',
    titleEn: 'Sign preview & completion safety audit',
    descriptionZh: '自动执行病历签署预检、完诊阻断项检查、临床质控评分与风险评估，确保所有前置条件就绪。',
    descriptionEn: 'Run clinical document sign previews, completion readiness checks, clinical quality audits, and risk scoring.',
    visualMode: 'region-glow',
    tools: ['macro_safety_completion_audit', 'encounter_clinical_document_sign_preview', 'encounter_completion_preview', 'encounter_clinical_quality_read'],
  },
  {
    id: 'event.approval',
    category: 'approval',
    surface: 'both',
    permission: 'confirm',
    titleZh: '高危正式临床/财务提交（需医生一键确认）',
    titleEn: 'Formal clinical/financial commits (1-click approval)',
    descriptionZh: '病历正式电子签名、诊断确诊、处方签发、完诊、住院医嘱开立/停嘱、出院办理及收退款等不可逆提交均自动挂起并弹出确认卡片。',
    descriptionEn: 'Irreversible commits (signing records, confirming diagnoses, issuing prescriptions/orders, completing visits, billing/refunds) park for 1-click clinician approval.',
    visualMode: 'approval-beacon',
    tools: ['batch_confirm_clinical_orders', 'encounter_clinical_document_sign', 'encounter_diagnosis_confirm', 'encounter_prescription_issue', 'encounter_complete'],
  },
  {
    id: 'event.revert',
    category: 'revert',
    surface: 'frontend',
    permission: 'allow',
    titleZh: '独立撤销助手界面填写',
    titleEn: 'Revert assistant UI form edits',
    descriptionZh: '一键撤销临床助手对当前表单所做的全部修改，完整保留医生自己的手工编辑内容。',
    descriptionEn: 'Revert only assistant-applied form changes while preserving every manual clinician edit.',
    visualMode: 'revert-flash',
    tools: ['ui_undo_agent_edits'],
  },
]

export function isHardBlacklistedHisOperation(op: Pick<HisOperationDefinition, 'id'>): boolean {
  return op.id.startsWith('auth.')
    || op.id.startsWith('agent.')
    || isHumanOnlyNoAgentGrantOperation(op.id)
    || (
      op.id.startsWith('clinical-changeset.')
      && op.id !== 'clinical-changeset.read'
      && op.id !== 'clinical-changeset.propose'
    )
}

/**
 * 内置临床助手网关第 2 步固定规则：
 * 仅放行只读查询（`mode: 'query', risk: 'read'`）、只读预检（`mode: 'preview', risk: 'read'`）与
 * 提议操作（`mode: 'propose'`）；会写入预览记录的预检操作（`mode: 'preview', risk: 'write'`）
 * 与直接写命令／草稿操作均不在此固定规则放行范围内。
 */
export function isBuiltinAssistantFixedRuleOperation(
  op: Pick<HisOperationDefinition, 'mode' | 'risk'>,
): boolean {
  return (op.mode === 'query' && op.risk === 'read')
    || (op.mode === 'preview' && op.risk === 'read')
    || op.mode === 'propose'
}

/**
 * 判断目录操作是否属于内置助手委托会话的新工具投影：
 * 满足非硬黑名单、允许 `agent` 身份且命中第 2 步固定规则。
 * 不改变操作目录本身对外部智能体或人类的 `identities` 口径。
 */
export function isBuiltinAssistantAllowedOperation(
  op: Pick<HisOperationDefinition, 'id' | 'identities' | 'mode' | 'risk'>,
): boolean {
  return !isHardBlacklistedHisOperation(op)
    && op.identities.includes('agent')
    && isBuiltinAssistantFixedRuleOperation(op)
}

export interface ListBuiltinAssistantDelegatedOperationsOptions {
  readonly roleCode?: string | undefined
  readonly enabledModules?: readonly ContractModuleId[] | ReadonlySet<ContractModuleId> | undefined
  readonly worldMode?: WorldMode | undefined
}

/**
 * 列出内置临床助手委托会话可投影的目录操作清单（排除会写入预览记录的预检操作与直接写操作）。
 */
export function listBuiltinAssistantDelegatedOperations(
  options: ListBuiltinAssistantDelegatedOperationsOptions = {},
): readonly HisOperationDefinition[] {
  const activeCatalog = options.enabledModules !== undefined
    ? hisOperationCatalog.filter(op => isHisOperationEnabled(op, {
        enabledModules: options.enabledModules!,
        ...(options.worldMode === undefined ? {} : { worldMode: options.worldMode }),
      }))
    : options.worldMode !== undefined
      ? hisOperationCatalog.filter(op => (op.worlds as readonly string[]).includes(options.worldMode!))
      : hisOperationCatalog
  return activeCatalog.filter(op => (
    isBuiltinAssistantAllowedOperation(op)
    && (
      options.roleCode === undefined
      || op.roles.length === 0
      || (op.roles as readonly string[]).includes(options.roleCode)
    )
  ))
}

/**
 * Optional code execution is strictly limited to non-blacklisted read-only catalog queries (`mode: 'query'`).
 * Drafts, previews, proposals (`mode: 'propose'`), commands, and non-catalog write tools remain model-direct only.
 */
export function isHisOperationCallableFromCodeExecution(
  op: Pick<HisOperationDefinition, 'id' | 'mode' | 'risk'>,
): boolean {
  return !isHardBlacklistedHisOperation(op) && op.mode === 'query' && op.risk === 'read'
}

/**
 * `hisOperationCatalog` (`risk: 'high-risk-write'`) is the sole source of truth for
 * Clinical Risk Tier confirmation gating across CLI (`--yes`), MCP annotations, and
 * Clinician Assistant Park+Signal approval cards.
 */
export function requiresClinicianConfirmation(op: Pick<HisOperationDefinition, 'risk'>): boolean {
  return op.risk === 'high-risk-write'
}

export function classifyHisOperationPermission(op: Pick<HisOperationDefinition, 'id' | 'risk'>): AgentPermissionTier {
  if (isHardBlacklistedHisOperation(op)) return 'deny'
  if (requiresClinicianConfirmation(op)) return 'confirm'
  return 'allow'
}

export function toAgentHisToolName(opId: string): string {
  return opId.replaceAll(/[^A-Za-z0-9_]/g, '_')
}

export interface BuildRoleAgentCapabilitiesOptions {
  readonly codeExecutionEnabled?: boolean
  readonly enabledModules?: readonly ContractModuleId[] | ReadonlySet<ContractModuleId> | undefined
  readonly worldMode?: WorldMode | undefined
}

const CODE_EXECUTION_ENABLED_COMPUTE_EVENT: AgentEventDefinition = {
  id: 'event.compute',
  category: 'compute',
  surface: 'backend',
  permission: 'allow',
  titleZh: '按需工具发现与只读代码执行',
  titleEn: 'Tool discovery & optional read-only code execution',
  descriptionZh: '按需检索全量角色授权 HIS 操作、查阅临床 Playbook；已开启工作区可选只读代码执行，仅允许并行编排只读查询（mode: query），草稿、预检、提议（mode: propose）与高危写入均仅由模型直接调用。',
  descriptionEn: 'Discover deferred role-authorized HIS operations and consult clinical playbooks; optional read-only code execution is enabled for parallel query (mode: query) orchestration only, while drafts, previews, proposals (mode: propose), and writes remain model-direct.',
  visualMode: 'region-glow',
  tools: ['codemode', 'tool_search', 'read_clinical_playbook', 'list_agent_capabilities', 'macro_outpatient_write_preflight', 'macro_search_clinical_catalog'],
}

export function buildRoleAgentCapabilitiesManifest(
  roleCode: string,
  options: BuildRoleAgentCapabilitiesOptions = {},
): AgentCapabilitiesManifest {
  const codeExecutionEnabled = options.codeExecutionEnabled === true
  const activeCatalog = options.enabledModules !== undefined
    ? hisOperationCatalog.filter(op => isHisOperationEnabled(op, {
        enabledModules: options.enabledModules!,
        ...(options.worldMode === undefined ? {} : { worldMode: options.worldMode }),
      }))
    : options.worldMode !== undefined
      ? hisOperationCatalog.filter(op => (op.worlds as readonly string[]).includes(options.worldMode!))
      : hisOperationCatalog
  const blacklistedOps = activeCatalog.filter(op => isHardBlacklistedHisOperation(op))
  const roleOps = activeCatalog.filter(
    op => !isHardBlacklistedHisOperation(op) && (op.roles.length === 0 || (op.roles as readonly string[]).includes(roleCode)),
  )
  const confirmationOps: AgentOperationPolicyItem[] = []
  const defaultAllowedOps: AgentOperationPolicyItem[] = []

  for (const op of roleOps) {
    const permission = classifyHisOperationPermission(op)
    const item: AgentOperationPolicyItem = {
      operationId: op.id,
      toolName: toAgentHisToolName(op.id),
      mode: op.mode,
      risk: op.risk,
      permission,
      summary: op.summary,
    }
    if (permission === 'confirm') {
      confirmationOps.push(item)
    } else if (permission === 'allow') {
      defaultAllowedOps.push(item)
    }
  }

  const events = AGENT_ACTIVITY_EVENT_CATALOG.map(event => (
    codeExecutionEnabled && event.id === 'event.compute'
      ? CODE_EXECUTION_ENABLED_COMPUTE_EVENT
      : event
  ))

  return {
    policyMode: 'blacklist-default-allow',
    roleCode,
    codeExecutionEnabled,
    summaryZh: '采用「黑名单 + 高危确认红线，其余默认放行」策略：助手可自由切换工作区栏位、读取病例与页面未保存内容、起草病历/诊断/处方/检查草稿及预签核验；仅黑名单操作禁止调用，正式签署/确诊/开方/完诊/出院/收退款需医生一键确认。',
    summaryEn: 'Blacklist-first default-allow policy: the assistant can freely switch workspace tabs, read clinical & unsaved form state, draft records/orders, and run safety previews. Only blacklisted boundaries are denied, and formal clinical/financial commits park for 1-click clinician approval.',
    blacklist: [...AGENT_HARD_BLACKLIST_RULES],
    events,
    counts: {
      totalRoleOperations: roleOps.length,
      defaultAllowedOperations: defaultAllowedOps.length,
      confirmationGatedOperations: confirmationOps.length,
      blacklistedOperations: blacklistedOps.length,
    },
    confirmationOperations: confirmationOps,
    sampleDefaultAllowedOperations: defaultAllowedOps.slice(0, 32),
  }
}
