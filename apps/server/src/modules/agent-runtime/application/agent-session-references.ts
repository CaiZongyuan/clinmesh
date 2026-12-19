import { z } from 'zod'
import { defineDoc } from '@earendil-works/pi-durable'
import { commandReceiptLookupSchema, getHisOperation } from '@clinmesh/contracts/his-operations'
import type { AgentSessionRecoveryReader } from '../ports.ts'
import { agentSessionRecoverySchema } from '@clinmesh/contracts/agent-sessions'
import { genUiModeSchema } from '@clinmesh/contracts/openui'
import { clinicalChangesetSubjectKindSchema, clinicalChangesetViewSchema, readClinicalChangesetResponseSchema, type ClinicalChangesetSubjectKind } from '@clinmesh/contracts/clinical-proposal'
import { agentActionListResponseSchema, agentActionProposeResponseSchema, type AgentActionProposal } from '@clinmesh/contracts/agent-actions'

const scope = { workspaceId: z.string().min(1), epoch: z.string().min(1) }
const subject = { patientId: z.string().min(1), subjectKind: clinicalChangesetSubjectKindSchema, subjectId: z.string().min(1) }
export const clinicalSessionReferenceSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('changeset'), ...scope, ...subject, changesetId: z.string().min(1) }).strict(),
  z.object({ kind: z.literal('changeset-group'), ...scope, ...subject, changesetId: z.string().min(1), groupId: z.string().min(1) }).strict(),
  z.object({ kind: z.literal('proposal'), ...scope, proposalId: z.string().min(1), patientId: z.string().min(1).nullable(),
    subjectKind: z.enum(['outpatient', 'inpatient', 'patient', 'care-plan', 'diagnostic-closure']).nullable(), subjectId: z.string().min(1).nullable() }).strict(),
])
export type ClinicalSessionReference = z.infer<typeof clinicalSessionReferenceSchema>

const receiptIdentitySchema = z.object({ ...scope, actorId: z.string().min(1), practitionerRoleId: z.string().min(1).nullable(),
  delegatingActorId: z.string().min(1).nullable(), delegatedSessionId: z.string().min(1).nullable(),
  operation: z.string().min(1), idempotencyKey: z.string().min(1) }).strict()
export type ReferenceReceiptIdentity = z.infer<typeof receiptIdentitySchema>

export const referenceEvidenceSchema = z.object({
  version: z.literal(1),
  references: z.array(clinicalSessionReferenceSchema),
  intents: z.array(z.object({
    id: z.string().min(1), operationId: z.string().min(1),
    receipt: receiptIdentitySchema.nullable(),
  }).strict()),
  receipts: z.array(z.object({ operationId: z.string().min(1), receipt: receiptIdentitySchema }).strict()),
}).strict()
export type ReferenceEvidence = z.infer<typeof referenceEvidenceSchema>
export const initialReferenceEvidence = (): ReferenceEvidence => ({ version: 1, references: [], intents: [], receipts: [] })

export function readOriginalReferenceResponse(operationId: string, identity: ReferenceReceiptIdentity, reader: AgentSessionRecoveryReader | undefined): unknown {
  const op = getHisOperation(operationId)
  if (identity.operation !== (op.commandOperation ?? op.id)) throw new Error('Reference receipt operation mismatch')
  const receipt = reader?.lookupReceipt(identity)
  if (receipt === undefined || receipt.workspaceId !== identity.workspaceId || receipt.epoch !== identity.epoch
    || receipt.actorId !== identity.actorId || receipt.operation !== identity.operation || receipt.idempotencyKey !== identity.idempotencyKey
    || (receipt.practitionerRoleId ?? null) !== identity.practitionerRoleId
    || (receipt.delegatingActorId ?? null) !== identity.delegatingActorId || (receipt.delegatedSessionId ?? null) !== identity.delegatedSessionId) {
    throw new Error('Original reference receipt unavailable')
  }
  return op.output.parse(receipt.response)
}

export function collectsClinicalReferences(operationId: string): boolean {
  return operationId.startsWith('clinical-changeset.') || operationId.startsWith('agent-action.') || operationId === 'command.receipt.get'
}

export function proposalReference(scope: { workspaceId: string; epoch: string }, proposal: Pick<AgentActionProposal, 'proposalId' | 'patientId' | 'subjectKind' | 'subjectId'>): ClinicalSessionReference {
  return { kind: 'proposal', workspaceId: scope.workspaceId, epoch: scope.epoch, proposalId: proposal.proposalId, patientId: proposal.patientId,
    subjectKind: proposal.subjectKind, subjectId: proposal.subjectId }
}

export function changesetReferences(scope: { workspaceId: string; epoch: string }, changeset: {
  changesetId: string; patientId: string; subjectKind: ClinicalChangesetSubjectKind; subjectId: string; groupIds: readonly string[]
}): ClinicalSessionReference[] {
  const parent = { workspaceId: scope.workspaceId, epoch: scope.epoch, changesetId: changeset.changesetId,
    patientId: changeset.patientId, subjectKind: changeset.subjectKind, subjectId: changeset.subjectId }
  return [{ kind: 'changeset', ...parent }, ...changeset.groupIds.map(groupId => ({ kind: 'changeset-group' as const, ...parent, groupId }))]
}

export function collectBoundContextReferences(reader: AgentSessionRecoveryReader | undefined, scope: {
  workspaceId: string; epoch: string; patientId: string | null; caseId: string | null
}): ClinicalSessionReference[] {
  if (reader === undefined || scope.patientId === null) return []
  const queries: Array<{ subjectKind: ClinicalChangesetSubjectKind; subjectId: string }> = scope.caseId === null
    ? [{ subjectKind: 'patient', subjectId: scope.patientId }]
    : [{ subjectKind: 'outpatient', subjectId: scope.caseId }, { subjectKind: 'inpatient', subjectId: scope.caseId }]
  return queries.flatMap(query => {
    const changeset = reader.readChangeset(scope, query)
    return changeset === undefined ? [] : changesetReferences(scope, changeset)
  })
}

export function collectRequestReferences(operationId: string, input: unknown, scope: { workspaceId: string; epoch: string }, reader: AgentSessionRecoveryReader | undefined): ClinicalSessionReference[] {
  if (reader === undefined) return []
  if (operationId.startsWith('clinical-changeset.')) {
    const query = z.object({ subjectKind: clinicalChangesetSubjectKindSchema, subjectId: z.string().min(1) }).parse(input)
    const changeset = reader.readChangeset(scope, query)
    return changeset === undefined ? [] : changesetReferences(scope, changeset)
  }
  if (operationId === 'agent-action.reject' || operationId === 'agent-action.approve') {
    const query = z.object({ proposalId: z.string().optional(), proposalIds: z.array(z.string()).optional() }).parse(input)
    return (query.proposalIds ?? (query.proposalId === undefined ? [] : [query.proposalId])).flatMap(proposalId => {
      const proposal = reader.readProposal(scope, proposalId)
      return proposal === undefined ? [] : [clinicalSessionReferenceSchema.parse({ kind: 'proposal', workspaceId: scope.workspaceId, epoch: scope.epoch, proposalId, ...proposal })]
    })
  }
  return []
}

export function collectResponseReferences(operationId: string, output: unknown, scope: { workspaceId: string; epoch: string }, reader?: AgentSessionRecoveryReader): ClinicalSessionReference[] {
  if (operationId.startsWith('clinical-changeset.')) {
    if (operationId === 'clinical-changeset.sign.preview') {
      const value = z.object({ changesetId: z.string().min(1) }).parse(output)
      const changeset = reader?.readChangeset(scope, value)
      if (changeset === undefined) throw new Error('Referenced changeset missing')
      return changesetReferences(scope, changeset)
    }
    const changeset = operationId === 'clinical-changeset.read'
      ? readClinicalChangesetResponseSchema.parse(output).changeset
      : z.object({ data: z.object({ changeset: clinicalChangesetViewSchema }) }).parse(output).data.changeset
    return changeset === null ? [] : changesetReferences(scope, { ...changeset, groupIds: changeset.groups.map(group => group.groupId) })
  }
  if (operationId === 'command.receipt.get') {
    const original = commandReceiptLookupSchema.parse(output)
    if (original.response === undefined || original.operationId === operationId || !collectsClinicalReferences(original.operationId)) return []
    const response = getHisOperation(original.operationId).output.parse(original.response)
    return collectResponseReferences(original.operationId, response, scope, reader)
  }
  if (operationId === 'agent-action.propose') return [proposalReference(scope, agentActionProposeResponseSchema.parse(output).data.proposal)]
  if (operationId === 'agent-action.list') return agentActionListResponseSchema.parse(output).items.map(item => proposalReference(scope, item))
  return []
}

export function mergeReferences(evidence: ReferenceEvidence, references: readonly ClinicalSessionReference[]): void {
  const seen = new Set(evidence.references.map(ref => JSON.stringify(ref)))
  for (const ref of references) {
    const parsed = clinicalSessionReferenceSchema.parse(ref)
    const key = JSON.stringify(parsed)
    if (!seen.has(key)) { evidence.references.push(parsed); seen.add(key) }
  }
}

export const sessionMetaRecoverySchema = z.object({
  sessionId: z.string().min(1), kind: z.enum(['clinician-assistant', 'patient-agent']), ...scope,
  title: z.string().min(1).max(160), roleCode: z.string().min(1),
  actorId: z.string().min(1).nullable().optional(), delegatedSessionId: z.string().min(1).nullable().optional(),
  practitionerId: z.string().min(1).nullable().optional(), practitionerRoleId: z.string().min(1).nullable().optional(),
  organizationId: z.string().min(1).nullable().optional(), locationId: z.string().min(1).nullable().optional(),
  scenarioRunId: z.string().min(1).nullable().optional(), patientId: z.string().min(1).nullable(),
  encounterId: z.string().min(1).nullable(), caseId: z.string().min(1).nullable(),
  patientName: z.string().min(1).max(120).nullable().optional(),
  forkedFromSessionId: z.string().min(1).nullable(), forkedFromEntryId: z.number().int().positive().nullable().optional(),
  customInstructions: z.string().max(4_000).nullable().optional(), autoCompact: z.boolean().optional(), presentationEnabled: z.boolean().optional(), genUiMode: genUiModeSchema.optional(),
  deleted: z.boolean(), createdAt: z.string().datetime(), updatedAt: z.string().datetime(), referenceEvidence: referenceEvidenceSchema.optional(),
}).strict()
type ParsedSessionMeta = z.infer<typeof sessionMetaRecoverySchema>
export type StoredSessionMeta = { [Key in keyof ParsedSessionMeta]: Exclude<ParsedSessionMeta[Key], undefined> }
export const sessionIndexEntryRecoverySchema = z.object({
  sessionId: z.string().min(1), conversationId: z.number().int().positive(), ...scope,
  kind: z.enum(['clinician-assistant', 'patient-agent']), roleCode: z.string().min(1),
  encounterId: z.string().min(1).nullable(), caseId: z.string().min(1).nullable(), patientId: z.string().min(1).nullable(), deleted: z.boolean(),
}).strict()

export const recoveryChecksSchema = z.object({ byConversationId: z.record(z.string().regex(/^\d+$/), agentSessionRecoverySchema) }).strict()
export const SessionRecoveryChecksDoc = defineDoc<z.infer<typeof recoveryChecksSchema>>({
  kind: 'clinmesh.session_recovery_checks', version: 1, scope: 'session',
  initial: () => ({ byConversationId: {} }), checkpointWhen: () => true,
})
