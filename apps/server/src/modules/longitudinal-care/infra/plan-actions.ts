import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { carePlanSchema, type PlanDraft, type PlanSource } from '@clinmesh/contracts/care-plan'
import { resolveActorKind, type ActorContext, type CommandEffect, type ModuleRegistrationContext } from '../../../kernel/index.ts'
import { DISEASE_PACK_DECLARATION_READ_PORT, OUTPATIENT_SUBJECT_RESOLVER_PORT, SUBJECT_PACK_TRANSACTION_PORT } from '../../clinical-evidence/ports.ts'
import { HOSPITAL_CATALOG_PORT } from '../../hospital-catalog/ports.ts'
import { HOSPITAL_CATALOG_REPOSITORY_PORT } from '../../hospital-catalog/index.ts'
import { ACCESS_JUDGMENT_PORT, CARE_TEAM_SERVICE_PORT, IdentityError, PATIENT_CHANNEL_PORT } from '../../identity/ports.ts'
import { WorkItemError } from '../domain/work-item-rules.ts'
import type { PlanActions } from '../ports.ts'

class PlanConflict extends Error {
  readonly status = 409
  readonly code = 'WORKFLOW_CONFLICT'
}

type Protocol = PlanDraft['actions'][number]['protocol']

function conditionReference(condition: Protocol['exitConditions'][number]['condition'], protocol: Protocol) {
  if (condition?.kind !== 'fact') return condition
  const { minValue, maxValue, minCount: _minCount, ...reference } = condition
  if (minValue !== undefined && maxValue !== undefined && minValue > maxValue) throw new PlanConflict('条件阈值范围不正确')
  const item = protocol.candidateTimepoints.flatMap(point => point.collectionItems)
    .find(item => item.conceptCode === condition.itemCodes?.[0] && item.unit === condition.unit)
  if (item && (item.kind === 'measurement' || minValue === undefined && maxValue === undefined)
    && isDeepStrictEqual(reference, { kind: 'fact', presence: 'present', requireEligible: true,
      itemCodes: [item.conceptCode], ...(item.unit && { unit: item.unit }) })) return undefined
  return reference
}

function declarationReferences(protocol: Protocol) {
  return {
    stages: protocol.applicableStageIds,
    derived: protocol.derivedInputs,
    timepoints: protocol.candidateTimepoints.map(({ id, collectionItems }) => ({ id,
      items: collectionItems.map(({ id, conceptCode, unit, kind }) => ({ id, conceptCode, unit, kind })) })),
    education: protocol.educationNodes.map(({ id, topicCode, timepointIds }) => ({ id, topicCode, timepointIds })),
    rules: protocol.abnormalityRules.map(({ id, conceptCode, inputSource, unit }) => ({ id, conceptCode, inputSource, unit })),
    escalation: protocol.escalationThresholds.map(({ id, targetAction }) => ({ id, targetAction })),
    exit: protocol.exitConditions.map(({ id, kind, condition }) => ({ id, kind, condition: conditionReference(condition, protocol) })),
    referrals: protocol.referralConditions.map(({ id, condition, targetDepartmentCode, targetSpecialty, urgency }) =>
      ({ id, condition: conditionReference(condition, protocol), targetDepartmentCode, targetSpecialty, urgency })),
  }
}

export function planActions(context: ModuleRegistrationContext): PlanActions {
  const { ports } = context
  const { database, businessClock, workspaces } = context.unitOfWork!
  const fhir = context.unitOfWork!.fhir.forModule('longitudinal-care')
  const team = ports.resolve(CARE_TEAM_SERVICE_PORT)
  const access = ports.resolve(ACCESS_JUDGMENT_PORT)

  function authorize(actor: ActorContext, source: PlanSource, patientId: string) {
    workspaces.assertCurrent(actor, actor.scenarioRunId)
    if (!actor.practitionerRoleId || actor.roleCode !== 'outpatient-doctor' || !actor.organizationId || !fhir.exists(actor, 'Patient', patientId)) {
      throw new IdentityError('ROLE_NOT_ALLOWED', '计划需要有效责任医生')
    }
    team.assertPlanRole(actor, actor.practitionerRoleId, 'outpatient-doctor', actor.organizationId)
    access.assertSubjectWrite(actor, { ...source, patientId })
    if (source.subjectKind === 'patient') {
      const assignments = team.listAssignments(actor, { ...source, status: 'active' }).assignments
      if (source.subjectId !== patientId || !assignments.some(row => row.patientId === patientId && row.practitionerRoleId === actor.practitionerRoleId
        && row.organizationId === actor.organizationId && row.teamRole !== 'followup-nurse' && row.teamRole !== 'unit-pool')) {
        throw new IdentityError('ROLE_NOT_ALLOWED', '需要患者长期责任')
      }
      return null
    }
    const visit = ports.tryResolve(OUTPATIENT_SUBJECT_RESOLVER_PORT)?.resolveOutpatientSubject(actor, source.subjectId)
    if (!visit?.writable || visit.patientId !== patientId) throw new IdentityError('ROLE_NOT_ALLOWED', '需有效门诊责任')
    return visit.encounterId
  }

  function resolve(actor: ActorContext, source: PlanSource, patientId: string) {
    const originEncounterId = authorize(actor, source, patientId)
    const organizationId = actor.organizationId!
    const authorRoleId = actor.practitionerRoleId!
    const departmentCode = ports.tryResolve(HOSPITAL_CATALOG_REPOSITORY_PORT)?.findOutpatientDepartmentCode(actor.workspaceId, actor.epoch, organizationId)
      ?? ports.resolve(HOSPITAL_CATALOG_PORT).getEpochBoundPack(actor.workspaceId, actor.epoch)?.organization.departments
        .find(department => department.id === organizationId)?.code
    const organization = fhir.tryRead(actor, 'Organization', organizationId)
    const scope = departmentCode ? { kind: 'department' as const, departmentCode }
      : organization && organization.active !== false && !organization.partOf ? { kind: 'hospital' as const } : undefined
    const declarations = ports.tryResolve(DISEASE_PACK_DECLARATION_READ_PORT)
    const transaction = ports.tryResolve(SUBJECT_PACK_TRANSACTION_PORT)
    const bindings = declarations?.readSubjectBindings?.(actor, { ...source, patientId })
    if (!scope || !bindings || !declarations || !transaction) throw new PlanConflict('无法核验计划主体与专病范围')
    const enabled = declarations.listEnabledDeclarations(actor, scope)
    function decisionFor(packId: string, packVersion: string, protocol: { id: string; version: string }) {
      const matches = bindings?.followUpDecisions?.filter(entry => entry.packId === packId && entry.packVersion === packVersion
        && entry.protocolId === protocol.id && entry.protocolVersion === protocol.version) ?? []
      if (matches.length > 1) throw new PlanConflict('方案关联的决定不明确')
      return matches[0]?.decisionId
    }
    return { scope, transaction, bindings, enabled, organizationId, authorRoleId, originEncounterId, decisionFor }
  }

  function prepare(actor: ActorContext, source: PlanSource, draft: PlanDraft) {
    const { patientId } = draft
    const patientResource = fhir.tryRead(actor, 'Patient', patientId)
    const channelStatus = ports.tryResolve(PATIENT_CHANNEL_PORT)?.consentState({
      workspaceId: actor.workspaceId, epoch: actor.epoch, patientId,
    }).status
    if (patientResource?.deceasedBoolean === true || Boolean(patientResource?.deceasedDateTime) || channelStatus === 'death-closed') {
      throw new WorkItemError('CARE_PLAN_PATIENT_DECEASED', 409, '患者已死亡，禁止创建或生效照护计划')
    }
    const { scope, transaction, bindings, enabled, organizationId, authorRoleId, originEncounterId, decisionFor } = resolve(actor, source, patientId)
    const versions: Record<string, string> = {}
    const entries = draft.actions.map(action => {
      const { packId, packVersion, protocol, bindingRevision, nurseRoleId } = action
      const decision = decisionFor(packId, packVersion, protocol)
      if (database.driver.prepare(`SELECT 1 FROM care_plan_revision WHERE workspace_id=? AND epoch=? AND version=1
        AND json_extract(snapshot_json,'$.subjectKind')=? AND json_extract(snapshot_json,'$.subjectId')=?
        AND json_extract(snapshot_json,'$.decisionId')=?`).get(actor.workspaceId, actor.epoch, source.subjectKind, source.subjectId, action.decisionId)) {
        throw new PlanConflict('该主体已签批此随访决定')
      }
      if (decision !== action.decisionId && (decision || bindings.followUpDecisions?.some(entry => entry.decisionId === action.decisionId))) {
        throw new PlanConflict('方案与声明的决定不匹配')
      }
      const item = bindings.items.find(entry => entry.binding.packId === packId && entry.binding.status === 'adopted'
        && entry.binding.packVersion === packVersion && entry.binding.revision === bindingRevision)
      const original = item?.declaration.followUpProtocols.find(entry => entry.id === protocol.id && entry.version === protocol.version)
      if (!original || !item || !enabled.some(candidate => candidate.manifest.id === packId && candidate.contentHash === item.declaration.contentHash)
        || !isDeepStrictEqual(declarationReferences(protocol), declarationReferences(original))) {
        throw new PlanConflict('来源采用或方案版本已变化')
      }
      const attendingRoleId = action.attendingRoleId ?? authorRoleId
      versions[`PatientPackBinding/${item.binding.bindingId}`] = String(bindingRevision)
      versions[`DiseasePack/${packId}`] = item.declaration.contentHash
      team.assertPlanRole(actor, attendingRoleId, 'outpatient-doctor', organizationId)
      if (nurseRoleId) team.assertPlanRole(actor, nurseRoleId, 'followup-nurse', organizationId)
      return { ...source, ...action, patientId, organizationId, authorRoleId, attendingRoleId, originEncounterId, contentHash: item.declaration.contentHash }
    })
    return { scope, transaction, entries, versions }
  }

  return {
    authorize,
    candidates(actor, source, patientId) {
      const { bindings, enabled, decisionFor } = resolve(actor, source, patientId)
      return enabled.flatMap(declaration => {
        const { id: packId, version: packVersion } = declaration.manifest
        const item = bindings.items.find(entry => entry.binding.packId === packId)
        if (item && item.declaration.contentHash !== declaration.contentHash) return []
        return declaration.followUpProtocols.map(protocol => ({ packId, packVersion, protocol, decisionId: decisionFor(packId, packVersion, protocol),
          bindingRevision: item?.binding.revision ?? 0, adopted: item?.binding.status === 'adopted' }))
      })
    },
    validate(actor, source, draft) {
      return prepare(actor, source, draft).versions
    },
    apply(actor, source, draft) {
      if (!database.driver.inTransaction || resolveActorKind(actor) !== 'human') throw new IdentityError('ROLE_NOT_ALLOWED', '须医生本人签批')
      const { scope, transaction, entries } = prepare(actor, source, draft)
      const effects: CommandEffect[] = []
      const effectiveAt = businessClock.now(actor)
      const planIds = entries.map(entry => {
        const planId = randomUUID()
        const plan = carePlanSchema.parse({ ...entry, planId, effectiveAt, status: 'active', version: 1 })
        const { packId, packVersion, protocol, patientId, organizationId, authorRoleId, originEncounterId, reason } = plan
        const binding = transaction.adoptInTransaction(actor, { patientId, subjectKind: 'care-plan', subjectId: planId,
          packId, packVersion, expectedRevision: 0, reason }, {
          resolveForSignature: (caller, id) => caller === actor && id === planId ? { patientId, scope } : undefined,
        }, { [plan.decisionId]: { packId, packVersion, section: 'followUpProtocols', declarationId: protocol.id } })
        const key = [actor.workspaceId, actor.epoch, planId]
        database.driver.prepare(`INSERT INTO care_plan(workspace_id,epoch,plan_id,fhir_id,patient_id,origin_encounter_id,author_role_id,
          organization_id,status,current_version,effective_at,pack_id,pack_version,protocol_id,protocol_version,goals_json)
          VALUES(?,?,?,?,?,?,?,?,'active',1,?,?,?,?,?,?)`).run(...key, planId, patientId, originEncounterId, authorRoleId,
          organizationId, effectiveAt, packId, packVersion, protocol.id, protocol.version, JSON.stringify(plan.goals))
        database.driver.prepare(`INSERT INTO care_plan_revision(workspace_id,epoch,plan_id,version,snapshot_json,author_role_id,revision_reason,created_at)
          VALUES(?,?,?,1,?,?,?,?)`).run(...key, JSON.stringify(plan), authorRoleId, reason, effectiveAt)
        const responsibility = { patientId, organizationId, subjectId: planId, subjectKind: 'care-plan' as const,
          sourceKind: 'care-plan-activation' as const, sourceReference: `CarePlan/${planId}` }
        team.recordLongitudinalAttending(actor, { ...responsibility, practitionerRoleId: plan.attendingRoleId })
        if (plan.nurseRoleId) team.recordFollowupNurse(actor, { ...responsibility, practitionerRoleId: plan.nurseRoleId })
        if (plan.unitPool) team.recordLongitudinalUnitPool(actor, responsibility)
        fhir.createProjection(actor, { resourceType: 'CarePlan', id: planId, status: 'active', intent: 'plan', title: protocol.titleZh,
          subject: { reference: `Patient/${patientId}` }, custodian: { reference: `PractitionerRole/${plan.attendingRoleId}` },
          ...(originEncounterId && { encounter: { reference: `Encounter/${originEncounterId}` } }),
          created: effectiveAt, period: { start: effectiveAt }, description: plan.goals.join('；') })
        effects.push({ kind: 'created', reference: `PatientPackBinding/${binding.bindingId}`, versionId: '1' },
          { kind: 'created', reference: `CarePlan/${planId}`, versionId: '1' })
        return planId
      })
      return { planIds, effects }
    },
  }
}
