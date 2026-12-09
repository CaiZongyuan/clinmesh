import { z } from 'zod'
import { hisOperationIdSchema } from './his-operations-runtime.ts'
import { roleCodeSchema, worldModeSchema } from './his.ts'

export * from './doctor-history.ts'

export const doctorCaseSectionSchema = z.enum(['consultation', 'record', 'diagnosis', 'laboratory', 'prescription'])
export type DoctorCaseSection = z.infer<typeof doctorCaseSectionSchema>

export const inpatientStageSchema = z.enum(['admission', 'orders', 'investigations', 'surgery', 'transfer', 'fees', 'discharge', 'record', 'drg'])
export type InpatientStage = z.infer<typeof inpatientStageSchema>

export const agentClientSchema = z.object({
  actorId: z.string().min(1),
  agentClientId: z.uuid(),
  createdAt: z.iso.datetime({ offset: true }),
  name: z.string().min(1).max(100),
  status: z.enum(['active', 'disabled']),
}).strict()

export const agentClientListSchema = z.object({
  items: z.array(agentClientSchema),
}).strict()

export const createAgentClientInputSchema = z.object({
  name: z.string().trim().min(2).max(100),
}).strict()

export const agentCapabilityGrantPurposeSchema = z.enum(['assist', 'evaluation'])
export type AgentCapabilityGrantPurpose = z.infer<typeof agentCapabilityGrantPurposeSchema>

export const agentGrantOperationAccessKindSchema = z.enum(['invoke', 'propose'])
export type AgentGrantOperationAccessKind = z.infer<typeof agentGrantOperationAccessKindSchema>

export const agentCapabilityGrantSchema = z.object({
  agentClientId: z.uuid(),
  expiresAt: z.iso.datetime({ offset: true }),
  grantId: z.uuid(),
  operationIds: z.array(hisOperationIdSchema).min(1),
  practitionerRoleId: z.string().min(1),
  proposeOperationIds: z.array(hisOperationIdSchema).optional(),
  purpose: agentCapabilityGrantPurposeSchema,
  token: z.string().regex(/^cma_[a-f0-9]{40}$/),
}).strict()

export const agentCapabilityGrantViewSchema = z.object({
  agentClientId: z.uuid(),
  createdAt: z.iso.datetime({ offset: true }),
  expiresAt: z.iso.datetime({ offset: true }),
  grantId: z.uuid(),
  operationIds: z.array(hisOperationIdSchema).min(1),
  practitionerRoleId: z.string().min(1),
  proposeOperationIds: z.array(hisOperationIdSchema).optional(),
  purpose: agentCapabilityGrantPurposeSchema,
  revokedAt: z.iso.datetime({ offset: true }).nullable(),
  status: z.enum(['active', 'expired', 'invalidated', 'revoked']),
}).strict()

export const agentCapabilityGrantListSchema = z.object({
  items: z.array(agentCapabilityGrantViewSchema),
}).strict()

export const createAgentCapabilityGrantInputSchema = z.object({
  agentClientId: z.uuid(),
  operationIds: z.array(hisOperationIdSchema).min(1),
  practitionerRoleId: z.string().min(1),
  proposeOperationIds: z.array(hisOperationIdSchema).optional(),
  purpose: agentCapabilityGrantPurposeSchema.default('assist'),
  ttlSeconds: z.number().int().min(60).max(86_400),
}).strict().superRefine((value, ctx) => {
  if (value.proposeOperationIds === undefined) return
  const invokeSet = new Set(value.operationIds)
  for (const opId of value.proposeOperationIds) {
    if (invokeSet.has(opId)) {
      ctx.addIssue({
        code: 'custom',
        message: `Operation ${opId} cannot appear in both operationIds and proposeOperationIds`,
        path: ['proposeOperationIds'],
      })
    }
  }
})

export const revokedAgentCapabilityGrantSchema = z.object({
  grantId: z.uuid(),
  revokedAt: z.iso.datetime({ offset: true }),
  status: z.literal('revoked'),
}).strict()

export const agentCapabilityContextSchema = z.object({
  actor: z.object({
    actorId: z.string().min(1),
    epoch: z.string().min(1),
    locationId: z.string().min(1),
    organizationId: z.string().min(1),
    practitionerId: z.string().min(1),
    practitionerRoleId: z.string().min(1),
    roleCode: roleCodeSchema,
    scenarioRunId: z.string().min(1),
    workspaceId: z.string().min(1),
  }).strict(),
  agent: z.object({
    agentClientId: z.uuid(),
    name: z.string().min(1),
  }).strict(),
  grant: z.object({
    expiresAt: z.iso.datetime({ offset: true }),
    grantId: z.uuid(),
    operationIds: z.array(hisOperationIdSchema).min(1),
    policyVersion: z.number().int().positive(),
    proposeOperationIds: z.array(hisOperationIdSchema).optional(),
    purpose: agentCapabilityGrantPurposeSchema,
  }).strict(),
  purpose: agentCapabilityGrantPurposeSchema,
  worldMode: worldModeSchema,
}).strict().superRefine((value, ctx) => {
  if (value.purpose !== value.grant.purpose) {
    ctx.addIssue({
      code: 'custom',
      message: 'Agent capability context purpose must match grant.purpose',
      path: ['purpose'],
    })
  }
})
