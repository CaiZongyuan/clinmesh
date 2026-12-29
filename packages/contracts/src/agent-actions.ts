import { z } from 'zod'
import { commandResponseSchema, roleCodeSchema, worldModeSchema } from './his.ts'
import {
  agentWriteApprovalModeSchema,
  operationOwnerModuleSchema,
} from './runtime-assembly.ts'

export const AGENT_ACTION_PROPOSAL_STATUSES = [
  'pending',
  'executed',
  'rejected',
  'failed',
  'expired',
] as const

export const agentActionProposalStatusSchema = z.enum(AGENT_ACTION_PROPOSAL_STATUSES)
export type AgentActionProposalStatus = z.infer<typeof agentActionProposalStatusSchema>

export const AGENT_ACTION_PROPOSAL_SUBJECT_KINDS = [
  'outpatient',
  'inpatient',
  'patient',
  'care-plan',
  'diagnostic-closure',
] as const

export const agentActionProposalSubjectKindSchema = z.enum(AGENT_ACTION_PROPOSAL_SUBJECT_KINDS)
export type AgentActionProposalSubjectKind = z.infer<typeof agentActionProposalSubjectKindSchema>

export const AGENT_ACTION_PROPOSAL_ERROR_CODES = {
  OPERATION_NOT_PROPOSABLE: 'OPERATION_NOT_PROPOSABLE',
  PROPOSAL_SELF_APPROVAL_FORBIDDEN: 'PROPOSAL_SELF_APPROVAL_FORBIDDEN',
  PROPOSAL_NOT_BATCH_APPROVABLE: 'PROPOSAL_NOT_BATCH_APPROVABLE',
  PROPOSAL_NOT_PENDING: 'PROPOSAL_NOT_PENDING',
  PROPOSAL_NOT_FOUND: 'PROPOSAL_NOT_FOUND',
  ASSEMBLY_VERSION_CONFLICT: 'ASSEMBLY_VERSION_CONFLICT',
} as const

export const agentActionExpectedVersionsSchema = z.record(
  z.string().min(1),
  z.string().min(1),
)

export const agentActionProposeInputSchema = z.object({
  operationId: z.string().trim().min(1).describe('第 ② 档目标 operationId（如 encounter.consultation.ask、laboratory-request.retry-generation、examination-request.retry、imaging-request.retry、pathology-request.retry、inpatient.investigation.retry、inbound.backfill.trigger）。'),
  input: z.unknown().describe('目标操作目录定义的输入对象。门诊问诊追问需 { encounterId, expectedConsultationVersion, message }；医技重试需 { requestId, taskId, taskVersion, expectedRequestVersion }（取自 doctor_case_get）。'),
  expectedVersions: agentActionExpectedVersionsSchema.default({}).describe('乐观锁版本映射，如 { "Encounter/<encounterId>": "<versionId>" } 或 { "Task/<taskId>": "<taskVersion>" }；无版本要求操作传 {}。'),
  rationale: z.string().trim().min(1).max(2_000).describe('向审批人或审计日志说明的临床／业务理由。'),
  patientId: z.string().trim().min(1).optional().describe('可选关联患者 ID（绑定会话内须与当前患者一致）。'),
  subjectKind: agentActionProposalSubjectKindSchema.optional().describe('可选主体类型（outpatient / inpatient / patient / care-plan / diagnostic-closure），须与 subjectId 成对提供。'),
  subjectId: z.string().trim().min(1).optional().describe('可选主体 ID（须与 subjectKind 成对提供）。'),
}).strict().superRefine((value, ctx) => {
  if ((value.subjectKind === undefined) !== (value.subjectId === undefined)) {
    ctx.addIssue({
      code: 'custom',
      message: 'subjectKind and subjectId must be provided together',
      path: ['subjectKind'],
    })
  }
})
export type AgentActionProposeInput = z.infer<typeof agentActionProposeInputSchema>

export const agentActionProposalSchema = z.object({
  proposalId: z.uuid(),
  operationId: z.string().min(1),
  commandOperation: z.string().min(1),
  operationSummary: z.string().min(1),
  ownerModule: operationOwnerModuleSchema,
  allowedRoles: z.array(roleCodeSchema),
  input: z.unknown(),
  expectedVersions: agentActionExpectedVersionsSchema,
  patientId: z.string().min(1).nullable(),
  subjectKind: agentActionProposalSubjectKindSchema.nullable(),
  subjectId: z.string().min(1).nullable(),
  proposedByActorId: z.string().min(1),
  delegatedPractitionerRoleId: z.string().min(1),
  agentGrantId: z.string().min(1).nullable(),
  delegatingActorId: z.string().min(1).nullable(),
  delegatedSessionId: z.string().min(1).nullable(),
  rationale: z.string().min(1),
  approvalMode: agentWriteApprovalModeSchema,
  status: agentActionProposalStatusSchema,
  decidedByActorId: z.string().min(1).nullable(),
  decidedByPractitionerRoleId: z.string().min(1).nullable(),
  decidedAt: z.iso.datetime({ offset: true }).nullable(),
  decisionNote: z.string().nullable(),
  executionActorId: z.string().min(1).nullable(),
  executionIdempotencyKey: z.string().min(1),
  receipt: z.unknown().nullable(),
  error: z.unknown().nullable(),
  createdAt: z.iso.datetime({ offset: true }),
  updatedAt: z.iso.datetime({ offset: true }),
}).strict()
export type AgentActionProposal = z.infer<typeof agentActionProposalSchema>

export const agentActionProposeResponseDataSchema = z.object({
  proposal: agentActionProposalSchema,
}).strict()
export type AgentActionProposeResponseData = z.infer<typeof agentActionProposeResponseDataSchema>
export const agentActionProposeResponseSchema = commandResponseSchema(agentActionProposeResponseDataSchema)
export type AgentActionProposeResponse = z.infer<typeof agentActionProposeResponseSchema>

const queryBooleanSchema = z.preprocess((value) => {
  if (typeof value === 'string') {
    const trimmed = value.trim().toLowerCase()
    if (trimmed === 'true' || trimmed === '1') return true
    if (trimmed === 'false' || trimmed === '0') return false
  }
  return value
}, z.boolean())

export const agentActionListQuerySchema = z.object({
  status: agentActionProposalStatusSchema.optional(),
  operationId: z.string().trim().min(1).optional(),
  subjectKind: agentActionProposalSubjectKindSchema.optional(),
  subjectId: z.string().trim().min(1).optional(),
  patientId: z.string().trim().min(1).optional(),
  approvalMode: agentWriteApprovalModeSchema.optional(),
  nonPatientOnly: queryBooleanSchema.optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
  offset: z.coerce.number().int().min(0).default(0),
}).strict()
export type AgentActionListQuery = z.infer<typeof agentActionListQuerySchema>

export const agentActionListResponseSchema = z.object({
  items: z.array(agentActionProposalSchema),
  total: z.number().int().nonnegative(),
  limit: z.number().int().positive(),
  offset: z.number().int().nonnegative(),
}).strict()
export type AgentActionListResponse = z.infer<typeof agentActionListResponseSchema>

export const agentActionApproveInputSchema = z.object({
  proposalIds: z.array(z.uuid()).min(1).max(50).refine(
    ids => new Set(ids).size === ids.length,
    { message: 'proposalIds must be unique' },
  ),
  decisionNote: z.string().trim().max(1_000).optional(),
}).strict()
export type AgentActionApproveInput = z.infer<typeof agentActionApproveInputSchema>

export const agentActionApproveItemErrorSchema = z.object({
  code: z.string().min(1),
  message: z.string().min(1),
  httpStatus: z.number().int().min(400).max(599),
  reason: z.string().optional(),
}).strict()
export type AgentActionApproveItemError = z.infer<typeof agentActionApproveItemErrorSchema>

export const agentActionApproveItemResultSchema = z.object({
  proposalId: z.uuid(),
  ok: z.boolean(),
  proposal: agentActionProposalSchema.nullable(),
  error: agentActionApproveItemErrorSchema.nullable(),
}).strict()
export type AgentActionApproveItemResult = z.infer<typeof agentActionApproveItemResultSchema>

export const agentActionApproveResponseDataSchema = z.object({
  results: z.array(agentActionApproveItemResultSchema),
}).strict()
export type AgentActionApproveResponseData = z.infer<typeof agentActionApproveResponseDataSchema>
export const agentActionApproveResponseSchema = commandResponseSchema(agentActionApproveResponseDataSchema)
export type AgentActionApproveResponse = z.infer<typeof agentActionApproveResponseSchema>

export const agentActionRejectInputSchema = z.object({
  proposalId: z.uuid(),
  decisionNote: z.string().trim().max(1_000).optional(),
}).strict()
export type AgentActionRejectInput = z.infer<typeof agentActionRejectInputSchema>

export const agentActionRejectResponseDataSchema = z.object({
  proposal: agentActionProposalSchema,
}).strict()
export type AgentActionRejectResponseData = z.infer<typeof agentActionRejectResponseDataSchema>
export const agentActionRejectResponseSchema = commandResponseSchema(agentActionRejectResponseDataSchema)
export type AgentActionRejectResponse = z.infer<typeof agentActionRejectResponseSchema>

export const agentWriteApprovalSettingItemSchema = z.object({
  operationId: z.string().min(1),
  summary: z.string().min(1),
  ownerModule: operationOwnerModuleSchema,
  roles: z.array(roleCodeSchema),
  worlds: z.array(worldModeSchema),
  mode: agentWriteApprovalModeSchema,
  isCustom: z.boolean(),
}).strict()
export type AgentWriteApprovalSettingItem = z.infer<typeof agentWriteApprovalSettingItemSchema>

export const agentWriteApprovalReadResponseSchema = z.object({
  assemblyVersion: z.iso.datetime({ offset: true }),
  operations: z.record(z.string().min(1), agentWriteApprovalModeSchema),
  items: z.array(agentWriteApprovalSettingItemSchema),
  updatedAt: z.iso.datetime({ offset: true }),
}).strict()
export type AgentWriteApprovalReadResponse = z.infer<typeof agentWriteApprovalReadResponseSchema>

export const agentWriteApprovalUpdateInputSchema = z.object({
  expectedAssemblyVersion: z.iso.datetime({ offset: true }),
  operations: z.record(z.string().min(1), agentWriteApprovalModeSchema),
}).strict()
export type AgentWriteApprovalUpdateInput = z.infer<typeof agentWriteApprovalUpdateInputSchema>

export const agentWriteApprovalUpdateResponseSchema = commandResponseSchema(agentWriteApprovalReadResponseSchema)
export type AgentWriteApprovalUpdateResponse = z.infer<typeof agentWriteApprovalUpdateResponseSchema>
