import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import {
  careWorkItemSchema,
  workItemClaimBodySchema,
  workItemEscalateBodySchema,
  workItemListInput,
  workItemListOutput,
  workItemMutationDataSchema,
  workItemOutreachListOutput,
  workItemPatientReplyInputSchema,
  workItemReadOutput,
  workItemRecordContactBodySchema,
  workItemResolveBodySchema,
  workItemTriageResultSchema,
  type CareWorkItem,
  type CareWorkItemStatus,
  type CareWorkItemTier,
  type WorkItemListInput,
  type WorkItemPatientReplyInput,
  type WorkItemReplyItem,
  type WorkItemTriageResult,
} from '@clinmesh/contracts/care-work-item'
import type { ClinicalFactCategory } from '@clinmesh/contracts/clinical-fact-ledger'
import type { DiseasePackFollowUpProtocol, FollowUpCollectionItem } from '@clinmesh/contracts/disease-pack-declarations'
import type { ScorableFact } from '@clinmesh/contracts/disease-pack-operators'
import { getPlatformOperator } from '@clinmesh/core/platform-operators'
import {
  PATIENT_CHANNEL_PORT as OUTBOUND_NOTIFICATION_PORT,
  ageAt,
  resolveActorKind,
  type ActorContext,
  type ModuleRegistrationContext,
} from '../../../kernel/index.ts'
import { CLINICAL_REPORTED_FACTS_PORT } from '../../clinical-evidence/ports.ts'
import {
  ACCESS_JUDGMENT_PORT,
  CARE_TEAM_SERVICE_PORT,
  IDENTITY_PORT,
  IdentityError,
  PATIENT_CHANNEL_PORT,
} from '../../identity/ports.ts'
import {
  WorkItemError,
  buildDeterministicFollowupCard,
  computeReplyDeadlineIso,
  endOfHospitalDayIso,
  evaluateFollowUpAbnormalityRules,
  evaluateFollowUpReplyCompleteness,
  isTerminalWorkItemStatus,
  isWithinQuietHoursAllowedWindow,
  maxWorkItemTier,
  mergeMonotonicTriageResult,
  normalizeFollowUpReplyItemUnit,
} from '../domain/work-item-rules.ts'
import { outreachStore } from './outreach-store.ts'
import { workItemStore, type DueFollowupCandidatePayload } from './work-item-store.ts'

const VITAL_CONCEPT_CODES = new Set(['8480-6', '8462-4', '8867-4', '29463-7', '8310-5', '9279-1', '2708-6'])

function mapCollectionItemToFactCategory(item: FollowUpCollectionItem): ClinicalFactCategory {
  if (item.kind === 'symptom-question') return 'bedside-questionnaire'
  if (item.kind === 'medication-adherence') return 'medication'
  if (item.unit === 'mmHg' || VITAL_CONCEPT_CODES.has(item.conceptCode)) return 'vital-sign'
  return 'laboratory'
}

export function createWorkItemService(context: ModuleRegistrationContext) {
  const { database, workspaces, commands, businessClock } = context.unitOfWork!
  const fhir = context.unitOfWork!.fhir.forModule('longitudinal-care')
  const identity = context.ports.resolve(IDENTITY_PORT)
  const access = context.ports.resolve(ACCESS_JUDGMENT_PORT)
  const team = context.ports.resolve(CARE_TEAM_SERVICE_PORT)
  const getChannel = () => context.ports.tryResolve(PATIENT_CHANNEL_PORT)
  const store = workItemStore(database, fhir, access, getChannel)
  const outreach = outreachStore(database)

  function assertReadRole(actor: ActorContext) {
    if (!['outpatient-doctor', 'followup-nurse'].includes(actor.roleCode)) {
      throw new IdentityError('ROLE_NOT_ALLOWED', '仅随访护士与门诊医生可读取随访工作项')
    }
  }

  function assertHumanDispositionActor(actor: ActorContext): { practitionerRoleId: string; organizationId: string } {
    if (resolveActorKind(actor) !== 'human') {
      throw new IdentityError('OPERATION_IDENTITY_NOT_ALLOWED', '随访处置仅限有权人类本人执行')
    }
    if (!['followup-nurse', 'outpatient-doctor'].includes(actor.roleCode) || !actor.practitionerRoleId || !actor.organizationId) {
      throw new IdentityError('ROLE_NOT_ALLOWED', '当前岗位无权处置随访工作项')
    }
    return { practitionerRoleId: actor.practitionerRoleId, organizationId: actor.organizationId }
  }

  function requireAccessibleItem(actor: ActorContext, workItemId: string, mode: 'read' | 'claim' | 'write'): CareWorkItem {
    workspaces.assertCurrent(actor, actor.scenarioRunId)
    const item = store.get(actor, workItemId)
    if (!item) throw new IdentityError('ROLE_NOT_ALLOWED', '无权访问该随访工作项')
    const subject = store.subjectFor(item)
    if (mode === 'read') {
      access.assertSubjectRead(actor, subject)
    } else if (mode === 'claim') {
      access.assertSubjectClaimOrWrite(actor, subject)
    } else {
      access.assertSubjectWrite(actor, subject)
    }
    return item
  }

  function assertReplayAccessible(
    actor: ActorContext,
    workItemId: string,
    operation: 'claim' | 'record-contact' | 'escalate' | 'resolve',
  ): void {
    workspaces.assertCurrent(actor, actor.scenarioRunId)
    const { practitionerRoleId } = assertHumanDispositionActor(actor)
    const existing = store.get(actor, workItemId)
    // 参照 longitudinal-care/module.ts 对终态原处置人的豁免：结案后若照护团队关闭，原处置人仍可凭原幂等键恢复终态回执。
    if (
      operation === 'resolve'
      && existing
      && isTerminalWorkItemStatus(existing.status)
      && existing.resolvedByRoleId === practitionerRoleId
    ) {
      return
    }
    requireAccessibleItem(actor, workItemId, 'read')
  }

  function computeDerivedInputValues(
    actor: ActorContext,
    patientId: string,
    workItemId: string,
    protocol: DiseasePackFollowUpProtocol,
    cardItemById: ReadonlyMap<string, FollowUpCollectionItem>,
    replyItems: ReadonlyArray<{
      readonly collectionItemId: string
      readonly conceptCode: string
      readonly presence: 'present' | 'absent' | 'unknown' | 'not-asked'
      readonly numericValue?: number | undefined
      readonly rawAnswerText: string
      readonly reportedFactId?: string | undefined
    }>,
    nowIso: string,
  ): ReadonlyMap<string, number> {
    const derivedValues = new Map<string, number>()
    if (protocol.derivedInputs.length === 0) return derivedValues
    const patient = fhir.tryRead(actor, 'Patient', patientId)
    const birthDate = typeof patient?.birthDate === 'string' ? patient.birthDate : undefined
    const computedAge = birthDate ? ageAt(birthDate, nowIso) : undefined
    const ageYears = computedAge && computedAge.ageYears >= 0 ? computedAge.ageYears : null
    const sex: 'male' | 'female' | 'unknown' = patient?.gender === 'male' || patient?.gender === 'female'
      ? patient.gender
      : 'unknown'

    for (const derived of protocol.derivedInputs) {
      const operator = getPlatformOperator(derived.operatorId, derived.operatorVersion)
      if (!operator) continue
      const sourceCodes = new Set(derived.sourceCollectionConceptCodes)
      const presentFactsByCode = new Map<string, ScorableFact[]>()
      for (const replyItem of replyItems) {
        if (!sourceCodes.has(replyItem.conceptCode)) continue
        if (replyItem.presence !== 'present') continue
        if (typeof replyItem.numericValue !== 'number' || !Number.isFinite(replyItem.numericValue)) continue
        const cardItem = cardItemById.get(replyItem.collectionItemId)
        if (!cardItem) continue
        const fact: ScorableFact = {
          factId: replyItem.reportedFactId ?? `${workItemId}:${replyItem.collectionItemId}`,
          category: mapCollectionItemToFactCategory(cardItem),
          itemCode: {
            code: cardItem.conceptCode,
            system: 'urn:clinmesh:followup-concept',
            display: cardItem.labelZh,
          },
          presence: 'present',
          value: {
            rawText: replyItem.rawAnswerText,
            normalizedValue: cardItem.unit
              ? { value: replyItem.numericValue, unit: cardItem.unit }
              : replyItem.numericValue,
          },
          effectiveAt: nowIso,
          ingestedAt: nowIso,
          reportedAt: nowIso,
          institutionScope: 'local',
          recordStatus: 'final',
          eligibleForScoringAndRedLine: true,
          specimenOrSite: null,
        }
        const bucket = presentFactsByCode.get(replyItem.conceptCode) ?? []
        bucket.push(fact)
        presentFactsByCode.set(replyItem.conceptCode, bucket)
      }
      if (!derived.sourceCollectionConceptCodes.every(code => (presentFactsByCode.get(code)?.length ?? 0) > 0)) {
        continue
      }
      const facts = [...presentFactsByCode.values()].flat()
      const evaluated = operator.evaluate({
        asOf: nowIso,
        facts,
        params: {},
        subject: { ageYears, sex },
      })
      if (evaluated.kind === 'score' && typeof evaluated.value === 'number' && Number.isFinite(evaluated.value)) {
        derivedValues.set(derived.id, evaluated.value)
      }
    }
    return derivedValues
  }

  function evaluateReplyCompleteness(
    actor: ActorContext,
    item: CareWorkItem,
  ): {
    readonly complete: boolean
    readonly pendingCollectionItemIds: readonly string[]
  } {
    if (item.replyPayload === null) {
      const requiredIds = item.followupCard.collectionItems
        .filter(cardItem => cardItem.required)
        .map(cardItem => cardItem.id)
      return {
        complete: requiredIds.length === 0,
        pendingCollectionItemIds: requiredIds,
      }
    }
    const plan = item.carePlanId !== null && item.carePlanVersion !== null
      ? store.readPlanRevisionSnapshot(actor, item.carePlanId, item.carePlanVersion)
      : undefined
    if (!plan) {
      return { complete: true, pendingCollectionItemIds: [] }
    }
    const now = new Date(Date.parse(businessClock.now(actor))).toISOString()
    const cardItemById = new Map(item.followupCard.collectionItems.map(cardItem => [cardItem.id, cardItem]))
    const derivedValues = computeDerivedInputValues(
      actor,
      item.patientId,
      item.workItemId,
      plan.protocol,
      cardItemById,
      item.replyPayload.items.map(entry => ({
        ...entry,
        conceptCode: entry.conceptCode ?? cardItemById.get(entry.collectionItemId)?.conceptCode ?? '',
      })),
      now,
    )
    const completeness = evaluateFollowUpReplyCompleteness(
      item.followupCard,
      plan.protocol,
      item.replyPayload.items,
      derivedValues,
    )
    const pendingSet = new Set(completeness.missingItemIds)
    if (completeness.missingDerivedInputIds.length > 0) {
      const missingDerivedSet = new Set(completeness.missingDerivedInputIds)
      const missingSourceCodes = new Set(
        plan.protocol.derivedInputs
          .filter(derived => missingDerivedSet.has(derived.id))
          .flatMap(derived => derived.sourceCollectionConceptCodes),
      )
      for (const cardItem of item.followupCard.collectionItems) {
        if (cardItem.required && missingSourceCodes.has(cardItem.conceptCode)) {
          pendingSet.add(cardItem.id)
        }
      }
    }
    return {
      complete: completeness.complete,
      pendingCollectionItemIds: item.followupCard.collectionItems
        .filter(cardItem => pendingSet.has(cardItem.id))
        .map(cardItem => cardItem.id),
    }
  }

  function list(actor: ActorContext, rawInput: WorkItemListInput) {
    const input = workItemListInput.parse(rawInput)
    try {
      workspaces.assertCurrent(actor, actor.scenarioRunId)
      assertReadRole(actor)
      const workItems = store.listForActor(actor, input)
      const output = workItemListOutput.parse({ workItems })
      commands.auditRead(actor, 'longitudinal.work-item.list', input, 'success')
      return output
    } catch (error) {
      commands.auditRead(actor, 'longitudinal.work-item.list', input, 'failed')
      throw error
    }
  }

  function read(actor: ActorContext, workItemId: string) {
    const input = { workItemId }
    try {
      assertReadRole(actor)
      const workItem = requireAccessibleItem(actor, workItemId, 'read')
      const output = workItemReadOutput.parse({ workItem })
      commands.auditRead(actor, 'longitudinal.work-item.read', input, 'success')
      return output
    } catch (error) {
      commands.auditRead(actor, 'longitudinal.work-item.read', input, 'failed')
      throw error
    }
  }

  function listOutreachAttempts(actor: ActorContext, workItemId: string) {
    const input = { workItemId }
    try {
      assertReadRole(actor)
      requireAccessibleItem(actor, workItemId, 'read')
      const attempts = outreach.listByWorkItem(actor, workItemId)
      const output = workItemOutreachListOutput.parse({ workItemId, attempts })
      commands.auditRead(actor, 'longitudinal.work-item.outreach.list', input, 'success')
      return output
    } catch (error) {
      commands.auditRead(actor, 'longitudinal.work-item.outreach.list', input, 'failed')
      throw error
    }
  }

  function generateDueWorkItem(
    scope: { workspaceId: string; epoch: string; scenarioRunId?: string },
    payload: DueFollowupCandidatePayload,
    businessTimeIso: string,
  ): CareWorkItem | undefined {
    if (!workspaces.isEpochActive(scope.workspaceId, scope.epoch)) return undefined
    const scenarioRunId = scope.scenarioRunId ?? workspaces.getCurrentScenarioRunId(scope.workspaceId, scope.epoch)
    if (!scenarioRunId) return undefined
    const systemActor = identity.resolveSystemActor({
      workspaceId: scope.workspaceId,
      epoch: scope.epoch,
      scenarioRunId,
      actorId: 'system:followup',
      operation: 'longitudinal.work-item.generate',
      resource: 'care-work-item',
    })
    const receipt = commands.execute({
      context: systemActor,
      contextRequirement: 'current',
      operation: 'longitudinal.work-item.generate',
      input: payload,
      expectedVersions: {},
      idempotencyKey: payload.stableKey,
      dataSchema: z.strictObject({ workItem: careWorkItemSchema.nullable() }),
    }, () => {
      if (!workspaces.isEpochActive(scope.workspaceId, scope.epoch)) {
        return { data: { workItem: null }, effects: [] }
      }
      const existing = store.findByStableKey(scope, payload.stableKey)
      if (existing) {
        return { data: { workItem: existing }, effects: [] }
      }
      const plan = store.readActivePlanSnapshot(scope, payload.planId, payload.planVersion)
      if (!plan) {
        return { data: { workItem: null }, effects: [] }
      }
      if (store.isPatientDeceasedOrClosed(scope, plan.patientId)) {
        return { data: { workItem: null }, effects: [] }
      }
      const timepoint = plan.protocol.candidateTimepoints.find(tp => tp.id === payload.timepointId)
      if (!timepoint) {
        return { data: { workItem: null }, effects: [] }
      }
      const card = buildDeterministicFollowupCard(plan, timepoint)
      const now = new Date(Date.parse(businessClock.now(systemActor))).toISOString()
      const dueMs = Date.parse(plan.effectiveAt) + timepoint.offsetDays * 86_400_000
      if (dueMs > Date.parse(businessTimeIso)) {
        return { data: { workItem: null }, effects: [] }
      }
      const workItemId = randomUUID()
      const created = store.insert(scope, {
        workItemId,
        patientId: plan.patientId,
        organizationId: plan.organizationId,
        carePlanId: plan.planId,
        carePlanVersion: plan.version,
        timepointId: timepoint.id,
        stableKey: payload.stableKey,
        kind: payload.kind,
        tier: 'routine',
        status: 'pending-contact',
        assignedRoleId: plan.nurseRoleId ?? plan.attendingRoleId,
        dueAt: new Date(dueMs).toISOString(),
        followupCardJson: JSON.stringify(card),
        now,
      })
      return {
        data: { workItem: created },
        effects: [{ kind: 'created' as const, reference: `CareWorkItem/${workItemId}`, versionId: '1' }],
      }
    })
    return receipt.data.workItem ?? undefined
  }

  function assertAutomaticOutreachEligible(
    scope: { workspaceId: string; epoch: string; scenarioRunId?: string },
    workItemId: string,
  ): { readonly mode: 'manual-pending-contact' | 'external-port'; readonly canAutoDispatch: boolean; readonly workItem: CareWorkItem } {
    const check = () => {
      if (!workspaces.isEpochActive(scope.workspaceId, scope.epoch)) {
        throw new WorkItemError('WORKFLOW_CONFLICT', 409, '当前 Epoch 已失效')
      }
      const workItem = store.get(scope, workItemId)
      if (!workItem) throw new WorkItemError('WORK_ITEM_NOT_FOUND', 404, '未找到随访工作项')
      if (isTerminalWorkItemStatus(workItem.status)) {
        throw new WorkItemError('WORKFLOW_CONFLICT', 409, '随访工作项已终结，无法自动触达')
      }
      if (workItem.carePlanId !== null && workItem.carePlanVersion !== null) {
        const plan = store.readActivePlanSnapshot(scope, workItem.carePlanId, workItem.carePlanVersion)
        if (!plan) {
          throw new WorkItemError('WORKFLOW_CONFLICT', 409, '所属照护计划未生效或版本已变更')
        }
      }
      if (store.isPatientDeceasedOrClosed(scope, workItem.patientId)) {
        throw new WorkItemError('CARE_PLAN_PATIENT_DECEASED', 409, '患者已死亡或通道已关闭，禁止自动外发')
      }
      const channel = getChannel()
      if (channel) {
        try {
          channel.assertAutomaticOutbound({ workspaceId: scope.workspaceId, epoch: scope.epoch, patientId: workItem.patientId })
        } catch (error) {
          if (error instanceof IdentityError) {
            if (error.code === 'PATIENT_CHANNEL_OPTED_OUT') {
              throw new WorkItemError('PATIENT_CHANNEL_OPTED_OUT', 409, '患者已全渠道退订，禁止自动外发')
            }
            if (error.code === 'PATIENT_CHANNEL_DEATH_CLOSED') {
              throw new WorkItemError('CARE_PLAN_PATIENT_DECEASED', 409, '患者已死亡或通道已关闭，禁止自动外发')
            }
            if (error.code === 'PATIENT_CHANNEL_CONSENT_REQUIRED') {
              throw new WorkItemError('CARE_PLAN_CONSENT_REQUIRED', 409, '患者尚未同意自动随访，禁止自动外发')
            }
          }
          throw error
        }
      }
      const now = businessClock.now(scope)
      if (workItem.tier !== 'urgent-red-flag' && !isWithinQuietHoursAllowedWindow(now)) {
        throw new WorkItemError('WORK_ITEM_QUIET_HOURS', 409, '当前处于安静时段（仅允许 08:00–20:30 Asia/Shanghai 自动触达）')
      }
      const outbound = context.ports.tryResolve(OUTBOUND_NOTIFICATION_PORT)
      if (!outbound || outbound.provider === 'unconnected') {
        return { mode: 'manual-pending-contact' as const, canAutoDispatch: false, workItem }
      }
      return { mode: 'external-port' as const, canAutoDispatch: true, workItem }
    }
    return database.driver.inTransaction ? check() : commands.runInTransaction(check)
  }

  function claim(
    actor: ActorContext,
    workItemId: string,
    rawBody: z.infer<typeof workItemClaimBodySchema>,
    idempotencyKey: string,
  ) {
    const body = workItemClaimBodySchema.parse(rawBody)
    const input = { workItemId, ...body }
    const claimAccessMode = actor.roleCode === 'followup-nurse' ? 'claim' : 'write'
    const authorize = () => {
      assertHumanDispositionActor(actor)
      requireAccessibleItem(actor, workItemId, claimAccessMode)
    }
    return commands.execute({
      context: actor,
      contextRequirement: 'current',
      operation: 'longitudinal.work-item.claim',
      input,
      expectedVersions: {},
      idempotencyKey,
      dataSchema: workItemMutationDataSchema,
      authorize,
      beforeReplay: () => assertReplayAccessible(actor, workItemId, 'claim'),
    }, () => {
      const { practitionerRoleId } = assertHumanDispositionActor(actor)
      const current = requireAccessibleItem(actor, workItemId, claimAccessMode)
      if (current.revision !== body.expectedRevision) {
        throw new WorkItemError('WORKFLOW_CONFLICT', 409, '工作项版本已变化，请刷新后重试')
      }
      if (isTerminalWorkItemStatus(current.status)) {
        throw new WorkItemError('WORKFLOW_CONFLICT', 409, '终态工作项不可认领')
      }
      const isEscalationTargetTakeover = current.status === 'pending-escalation'
        && current.escalatedToRoleId === practitionerRoleId
      if (
        current.claimedByRoleId !== null
        && current.claimedByRoleId !== practitionerRoleId
        && !isEscalationTargetTakeover
      ) {
        throw new WorkItemError('WORKFLOW_CONFLICT', 409, '该工作项已由其他人员认领')
      }
      const subject = store.subjectFor(current)
      if (actor.roleCode === 'followup-nurse') {
        team.recordFollowupNurse(actor, {
          ...subject,
          organizationId: current.organizationId,
          practitionerRoleId,
          sourceKind: 'followup-claim',
          sourceReference: `CareWorkItem/${workItemId}`,
        })
      }
      const nextStatus: CareWorkItemStatus = current.status === 'pending-escalation' ? 'in-progress' : current.status
      const now = new Date(Date.parse(businessClock.now(actor))).toISOString()
      const updated = store.updateClaim(actor, {
        workItemId,
        expectedRevision: body.expectedRevision,
        claimedByRoleId: practitionerRoleId,
        status: nextStatus,
        now,
      })
      if (!updated) throw new WorkItemError('WORKFLOW_CONFLICT', 409, '工作项版本冲突')
      if (current.status === 'pending-escalation') {
        commands.recordAuditEventInCurrentTransaction(actor, 'longitudinal.work-item.escalation-claimed', {
          workItemId,
          fromStatus: current.status,
          toStatus: nextStatus,
          previousClaimedByRoleId: current.claimedByRoleId,
          claimedByRoleId: practitionerRoleId,
          escalatedToRoleId: current.escalatedToRoleId,
        }, 'success', {
          entityReference: `CareWorkItem/${workItemId}`,
          entityRole: 'work-item',
          details: [
            { type: 'fromStatus', value: current.status },
            { type: 'toStatus', value: nextStatus },
            ...(current.claimedByRoleId ? [{ type: 'previousClaimedByRoleId', value: current.claimedByRoleId }] : []),
            { type: 'claimedByRoleId', value: practitionerRoleId },
            ...(current.escalatedToRoleId ? [{ type: 'escalatedToRoleId', value: current.escalatedToRoleId }] : []),
          ],
        })
      }
      return {
        data: { workItem: updated },
        effects: [{ kind: 'updated' as const, reference: `CareWorkItem/${workItemId}`, versionId: String(updated.revision) }],
      }
    })
  }

  function recordContact(
    actor: ActorContext,
    workItemId: string,
    rawBody: z.infer<typeof workItemRecordContactBodySchema>,
    idempotencyKey: string,
  ) {
    const body = workItemRecordContactBodySchema.parse(rawBody)
    const input = { workItemId, ...body }
    const authorize = () => {
      assertHumanDispositionActor(actor)
      requireAccessibleItem(actor, workItemId, 'write')
    }
    return commands.execute({
      context: actor,
      contextRequirement: 'current',
      operation: 'longitudinal.work-item.record-contact',
      input,
      expectedVersions: {},
      idempotencyKey,
      dataSchema: workItemMutationDataSchema,
      authorize,
      beforeReplay: () => assertReplayAccessible(actor, workItemId, 'record-contact'),
    }, () => {
      const { practitionerRoleId } = assertHumanDispositionActor(actor)
      const current = requireAccessibleItem(actor, workItemId, 'write')
      if (current.revision !== body.expectedRevision) {
        throw new WorkItemError('WORKFLOW_CONFLICT', 409, '工作项版本已变化，请刷新后重试')
      }
      if (isTerminalWorkItemStatus(current.status)) {
        throw new WorkItemError('WORKFLOW_CONFLICT', 409, '终态工作项不可继续登记联系')
      }
      if (store.isPatientDeceasedOrClosed(actor, current.patientId)) {
        throw new WorkItemError('CARE_PLAN_PATIENT_DECEASED', 409, '患者已死亡或通道已关闭，禁止继续外发交付')
      }
      const activeSessionId = getChannel()?.activeEntrySessionId({
        workspaceId: actor.workspaceId,
        epoch: actor.epoch,
        patientId: current.patientId,
        scopeKind: 'followup',
        scopeId: workItemId,
      })
      if (body.entryDelivered && getChannel() && !activeSessionId) {
        throw new WorkItemError('WORKFLOW_CONFLICT', 409, '尚未签发有效随访入口或入口已过期/锁定，请先签发或换领随访入口后再登记交付')
      }
      const now = new Date(Date.parse(businessClock.now(actor))).toISOString()
      const contactRecord = {
        contactId: randomUUID(),
        recordedAt: now,
        recordedByRoleId: practitionerRoleId,
        recordedByActorId: actor.actorId,
        connected: body.connected,
        notified: body.notified,
        entryDelivered: body.entryDelivered,
        ...(body.deliveryChannel ? { deliveryChannel: body.deliveryChannel } : {}),
        ...(body.deliveryBasis ? { deliveryBasis: body.deliveryBasis } : {}),
        ...(body.phoneVerificationSummary ? { phoneVerificationSummary: body.phoneVerificationSummary } : {}),
        outcome: body.outcome,
      }
      const nextRecords = [...current.contactRecords, contactRecord]
      // 仅首次实际交付登记写入交付时间与回复截止，后续联系/重放绝不续期或覆盖。
      let deliveredAt = current.deliveredAt
      let deliveryChannel = current.deliveryChannel
      let deliveryBasis = current.deliveryBasis
      let deliveryRecordedByRoleId = current.deliveryRecordedByRoleId
      let replyDeadlineAt = current.replyDeadlineAt
      let nextStatus = current.status

      if (body.entryDelivered && current.deliveredAt === null) {
        deliveredAt = now
        deliveryChannel = body.deliveryChannel!
        deliveryBasis = body.deliveryBasis!
        deliveryRecordedByRoleId = practitionerRoleId
        replyDeadlineAt = computeReplyDeadlineIso(now, current.followupCard.windowAfterDays)
        if (current.status === 'pending-contact' || current.status === 'scheduled') {
          nextStatus = 'awaiting-patient'
        }
      }

      const updated = store.updateContact(actor, {
        workItemId,
        expectedRevision: body.expectedRevision,
        status: nextStatus,
        contactRecordsJson: JSON.stringify(nextRecords),
        deliveredAt,
        deliveryChannel,
        deliveryBasis,
        deliveryRecordedByRoleId,
        replyDeadlineAt,
        now,
      })
      if (!updated) throw new WorkItemError('WORKFLOW_CONFLICT', 409, '工作项版本冲突')

      const attemptChannel = body.deliveryChannel ?? 'manual-phone'
      const outreachKind = attemptChannel === 'manual-phone' ? 'phone-call' : 'message'
      const attemptStatus = !body.connected
        ? 'unreachable'
        : body.entryDelivered
          ? 'delivered'
          : body.outcome === 'phone-verified'
            ? 'replied'
            : 'sent'
      outreach.insert(actor, {
        attemptId: contactRecord.contactId,
        patientId: current.patientId,
        workItemId,
        closureId: null,
        outreachKind,
        channel: attemptChannel,
        triggerSource: 'manual-contact',
        status: attemptStatus,
        generatedAt: now,
        sentAt: body.notified || body.entryDelivered ? now : null,
        deliveredAt: body.entryDelivered ? now : null,
        readAt: null,
        repliedAt: !body.entryDelivered && body.outcome === 'phone-verified' ? now : null,
        cancelledAt: null,
        deliveryBasis: body.deliveryBasis ?? null,
        deliveryReceiptRef: body.entryDelivered ? `ContactRecord/${contactRecord.contactId}` : null,
        deliveredByRoleId: body.entryDelivered ? practitionerRoleId : null,
        recordedByRoleId: practitionerRoleId,
        recordedByActorId: actor.actorId,
        patientChannelSessionId: body.entryDelivered ? (activeSessionId ?? null) : null,
        callConnected: body.connected,
        callSummary: body.phoneVerificationSummary ?? null,
        qaPayloadJson: null,
        cancellationReason: null,
        now,
      })

      return {
        data: { workItem: updated },
        effects: [
          { kind: 'updated' as const, reference: `CareWorkItem/${workItemId}`, versionId: String(updated.revision) },
          { kind: 'created' as const, reference: `CareOutreachAttempt/${contactRecord.contactId}`, versionId: '1' },
        ],
      }
    })
  }

  function escalate(
    actor: ActorContext,
    workItemId: string,
    rawBody: z.infer<typeof workItemEscalateBodySchema>,
    idempotencyKey: string,
  ) {
    const body = workItemEscalateBodySchema.parse(rawBody)
    const input = { workItemId, ...body }
    const authorize = () => {
      assertHumanDispositionActor(actor)
      requireAccessibleItem(actor, workItemId, 'write')
    }
    return commands.execute({
      context: actor,
      contextRequirement: 'current',
      operation: 'longitudinal.work-item.escalate',
      input,
      expectedVersions: {},
      idempotencyKey,
      dataSchema: workItemMutationDataSchema,
      authorize,
      beforeReplay: () => assertReplayAccessible(actor, workItemId, 'escalate'),
    }, () => {
      assertHumanDispositionActor(actor)
      const current = requireAccessibleItem(actor, workItemId, 'write')
      if (current.revision !== body.expectedRevision) {
        throw new WorkItemError('WORKFLOW_CONFLICT', 409, '工作项版本已变化，请刷新后重试')
      }
      if (isTerminalWorkItemStatus(current.status)) {
        throw new WorkItemError('WORKFLOW_CONFLICT', 409, '终态工作项不可升级')
      }
      const plan = current.carePlanId !== null && current.carePlanVersion !== null
        ? store.readPlanRevisionSnapshot(actor, current.carePlanId, current.carePlanVersion)
        : undefined
      const targetRoleId = body.targetRoleId ?? plan?.attendingRoleId
      if (!targetRoleId) {
        throw new WorkItemError('WORKFLOW_CONFLICT', 409, '无法确定升级目标责任医生岗位')
      }
      team.assertPlanRole(actor, targetRoleId, 'outpatient-doctor', current.organizationId)
      const targetSubjectDecision = access.evaluateSubjectAccess({
        workspaceId: actor.workspaceId,
        epoch: actor.epoch,
        scenarioRunId: actor.scenarioRunId,
        actorId: `escalation-target:${targetRoleId}`,
        actorKind: 'human',
        roleCode: 'outpatient-doctor',
        practitionerRoleId: targetRoleId,
        organizationId: current.organizationId,
      }, store.subjectFor(current))
      if (!targetSubjectDecision.canWrite) {
        throw new WorkItemError(
          'WORK_ITEM_ESCALATION_TARGET_UNAUTHORIZED',
          403,
          '升级目标医生不具备该随访主体的写权限，禁止静默扩大照护团队范围',
        )
      }
      const now = new Date(Date.parse(businessClock.now(actor))).toISOString()
      const nextTier: CareWorkItemTier = current.tier === 'routine' || current.tier === 'scheduled'
        ? 'same-day-manual'
        : current.tier
      const deadline = current.escalationDeadlineAt
        ?? (nextTier === 'urgent-red-flag'
          ? new Date(Date.parse(now) + 2 * 3600_000).toISOString()
          : endOfHospitalDayIso(now))
      const keepClaim = current.claimedByRoleId === targetRoleId
      const nextClaimedByRoleId = keepClaim ? current.claimedByRoleId : null
      const nextClaimedAt = keepClaim ? current.claimedAt : null
      const updated = store.updateEscalate(actor, {
        workItemId,
        expectedRevision: body.expectedRevision,
        tier: nextTier,
        status: 'pending-escalation',
        assignedRoleId: targetRoleId,
        claimedByRoleId: nextClaimedByRoleId,
        claimedAt: nextClaimedAt,
        escalatedToRoleId: targetRoleId,
        escalationReason: body.reason,
        escalationDeadlineAt: deadline,
        now,
      })
      if (!updated) throw new WorkItemError('WORKFLOW_CONFLICT', 409, '工作项版本冲突')
      commands.recordAuditEventInCurrentTransaction(actor, 'longitudinal.work-item.claim-handoff', {
        workItemId,
        trigger: 'manual-escalate',
        fromStatus: current.status,
        toStatus: 'pending-escalation',
        previousClaimedByRoleId: current.claimedByRoleId,
        nextClaimedByRoleId,
        previousAssignedRoleId: current.assignedRoleId,
        nextAssignedRoleId: targetRoleId,
        escalatedToRoleId: targetRoleId,
        reason: body.reason,
      }, 'success', {
        entityReference: `CareWorkItem/${workItemId}`,
        entityRole: 'work-item',
        details: [
          { type: 'trigger', value: 'manual-escalate' },
          { type: 'fromStatus', value: current.status },
          { type: 'toStatus', value: 'pending-escalation' },
          ...(current.claimedByRoleId ? [{ type: 'previousClaimedByRoleId', value: current.claimedByRoleId }] : []),
          { type: 'escalatedToRoleId', value: targetRoleId },
        ],
      })
      return {
        data: { workItem: updated },
        effects: [{ kind: 'updated' as const, reference: `CareWorkItem/${workItemId}`, versionId: String(updated.revision) }],
      }
    })
  }

  function resolve(
    actor: ActorContext,
    workItemId: string,
    rawBody: z.infer<typeof workItemResolveBodySchema>,
    idempotencyKey: string,
  ) {
    const body = workItemResolveBodySchema.parse(rawBody)
    const input = { workItemId, ...body }
    const authorize = () => {
      assertHumanDispositionActor(actor)
      requireAccessibleItem(actor, workItemId, 'write')
    }
    return commands.execute({
      context: actor,
      contextRequirement: 'current',
      operation: 'longitudinal.work-item.resolve',
      input,
      expectedVersions: {},
      idempotencyKey,
      dataSchema: workItemMutationDataSchema,
      authorize,
      beforeReplay: () => assertReplayAccessible(actor, workItemId, 'resolve'),
    }, () => {
      const { practitionerRoleId } = assertHumanDispositionActor(actor)
      const current = requireAccessibleItem(actor, workItemId, 'write')
      if (current.revision !== body.expectedRevision) {
        throw new WorkItemError('WORKFLOW_CONFLICT', 409, '工作项版本已变化，请刷新后重试')
      }
      if (isTerminalWorkItemStatus(current.status)) {
        throw new WorkItemError('WORKFLOW_CONFLICT', 409, '该工作项已处于终态')
      }
      const now = new Date(Date.parse(businessClock.now(actor))).toISOString()
      if (body.mode === 'auto-complete') {
        if (current.kind === 'in-person-followup') {
          throw new WorkItemError('WORK_ITEM_IN_PERSON_REQUIRED', 422, '面对面随访工作项禁止自动完成，须真实复诊核销或人工处置')
        }
        if (current.tier !== 'routine' || current.repliedAt === null || current.replyPayload === null) {
          throw new WorkItemError('WORKFLOW_CONFLICT', 409, '仅已回复的常规随访工作项允许自动完成')
        }
        const plan = current.carePlanId !== null && current.carePlanVersion !== null
          ? store.readPlanRevisionSnapshot(actor, current.carePlanId, current.carePlanVersion)
          : undefined
        if (!plan) {
          throw new WorkItemError('WORKFLOW_CONFLICT', 409, '无法核验随访工作项对应的照护计划方案')
        }
        const cardItemById = new Map(current.followupCard.collectionItems.map(item => [item.id, item]))
        const derivedValues = computeDerivedInputValues(
          actor,
          current.patientId,
          current.workItemId,
          plan.protocol,
          cardItemById,
          current.replyPayload.items.map(item => ({
            ...item,
            conceptCode: item.conceptCode ?? cardItemById.get(item.collectionItemId)?.conceptCode ?? '',
          })),
          now,
        )
        const completeness = evaluateFollowUpReplyCompleteness(
          current.followupCard,
          plan.protocol,
          current.replyPayload.items,
          derivedValues,
        )
        if (!completeness.complete) {
          const missingTokens = [...completeness.missingItemIds, ...completeness.missingDerivedInputIds]
          throw new WorkItemError(
            'WORK_ITEM_INCOMPLETE_REPLY',
            409,
            `随访卡必答条目尚未补齐或存在不可用答案（${missingTokens.join('、')}），暂不可自动完成`,
          )
        }
        const updated = store.updateResolve(actor, {
          workItemId,
          expectedRevision: body.expectedRevision,
          status: 'auto-completed',
          resolutionKind: null,
          resolutionNote: null,
          resolvedByRoleId: null,
          resolvedAt: null,
          now,
        })
        if (!updated) throw new WorkItemError('WORKFLOW_CONFLICT', 409, '工作项版本冲突')
        return {
          data: { workItem: updated },
          effects: [{ kind: 'updated' as const, reference: `CareWorkItem/${workItemId}`, versionId: String(updated.revision) }],
        }
      }
      const updated = store.updateResolve(actor, {
        workItemId,
        expectedRevision: body.expectedRevision,
        status: 'resolved',
        resolutionKind: body.resolutionKind!,
        resolutionNote: body.resolutionNote!,
        resolvedByRoleId: practitionerRoleId,
        resolvedAt: now,
        now,
      })
      if (!updated) throw new WorkItemError('WORKFLOW_CONFLICT', 409, '工作项版本冲突')
      return {
        data: { workItem: updated },
        effects: [{ kind: 'updated' as const, reference: `CareWorkItem/${workItemId}`, versionId: String(updated.revision) }],
      }
    })
  }

  function recordPatientReplyInTransaction(
    actor: ActorContext,
    rawInput: WorkItemPatientReplyInput,
  ): {
    readonly workItem: CareWorkItem
    readonly reportedFactIds: readonly string[]
    readonly triageResult: WorkItemTriageResult
  } {
    if (!database.driver.inTransaction) {
      throw new WorkItemError('WORKFLOW_CONFLICT', 409, '患者回复记录必须在命令事务内执行')
    }
    const input = workItemPatientReplyInputSchema.parse(rawInput)
    workspaces.assertCurrent(actor, actor.scenarioRunId)
    const current = store.get(actor, input.workItemId)
    if (!current) throw new WorkItemError('WORK_ITEM_NOT_FOUND', 404, '未找到随访工作项')
    if (isTerminalWorkItemStatus(current.status)) {
      throw new WorkItemError('WORKFLOW_CONFLICT', 409, '终态工作项不可记录患者回复')
    }
    if (store.isPatientDeceasedOrClosed(actor, current.patientId)) {
      throw new WorkItemError('CARE_PLAN_PATIENT_DECEASED', 409, '患者已死亡或通道已关闭，拒绝写入随访回复')
    }
    const plan = current.carePlanId !== null && current.carePlanVersion !== null
      ? store.readPlanRevisionSnapshot(actor, current.carePlanId, current.carePlanVersion)
      : undefined
    if (!plan) {
      throw new WorkItemError('WORKFLOW_CONFLICT', 409, '无法核验随访工作项对应的照护计划方案')
    }
    const now = new Date(Date.parse(businessClock.now(actor))).toISOString()
    const cardItemById = new Map(current.followupCard.collectionItems.map(item => [item.id, item]))
    const reportedFactsPort = context.ports.tryResolve(CLINICAL_REPORTED_FACTS_PORT)
    const subject = store.subjectFor(current)

    // 在任何持久化与分档之前统一校验条目归属、概念编码与单位兼容性，并换算为随访卡声明单位。
    const validatedItems = input.items.map((replyItem) => {
      const cardItem = cardItemById.get(replyItem.collectionItemId)
      if (!cardItem) {
        throw new WorkItemError('WORKFLOW_CONFLICT', 409, `回复条目 ${replyItem.collectionItemId} 不属于本期随访卡`)
      }
      if (replyItem.conceptCode !== undefined && replyItem.conceptCode !== cardItem.conceptCode) {
        throw new WorkItemError('WORKFLOW_CONFLICT', 409, `回复条目 ${replyItem.collectionItemId} 概念编码不匹配`)
      }
      const unitCheck = normalizeFollowUpReplyItemUnit(cardItem, replyItem)
      return { replyItem, cardItem, unitCheck }
    })

    const enrichedItems = validatedItems.map(({ replyItem, cardItem, unitCheck }) => {
      let reportedFactId: string | undefined
      if (reportedFactsPort) {
        const normalizedValue = replyItem.presence === 'unknown' || replyItem.presence === 'not-asked'
          ? null
          : typeof replyItem.numericValue === 'number'
            ? (unitCheck.reportedUnit ? { value: replyItem.numericValue, unit: unitCheck.reportedUnit } : replyItem.numericValue)
            : replyItem.adherenceStatus !== undefined
              ? replyItem.adherenceStatus
              : replyItem.booleanValue !== undefined
                ? replyItem.booleanValue
                : replyItem.textValue !== undefined
                  ? replyItem.textValue
                  : replyItem.presence === 'present'
        const registered = reportedFactsPort.registerInCurrentTransaction(actor, {
          patientId: current.patientId,
          subjectKind: subject.subjectKind,
          subjectId: subject.subjectId,
          sourceSystemId: 'clinmesh-followup-reply',
          category: mapCollectionItemToFactCategory(cardItem),
          itemCode: {
            code: cardItem.conceptCode,
            system: 'urn:clinmesh:followup-concept',
            display: cardItem.labelZh,
          },
          presence: replyItem.presence,
          value: {
            rawText: replyItem.rawAnswerText,
            normalizedValue,
          },
          institutionScope: 'local',
          sourceReference: input.sourceReference,
          sourceVersion: input.sourceVersion,
          sourceItemKey: cardItem.id,
          supersedesReportedFactId: null,
          effectiveAt: now,
        })
        reportedFactId = registered.reportedFactId
      }
      const { originalNumericValue: _ignoredOriginalValue, originalUnit: _ignoredOriginalUnit, reportedFactId: _ignoredFactId, ...baseReplyItem } = replyItem
      return {
        ...baseReplyItem,
        conceptCode: cardItem.conceptCode,
        ...(unitCheck.normalizedNumericValue !== undefined ? { numericValue: unitCheck.normalizedNumericValue } : {}),
        ...(unitCheck.cardUnit ? { unit: unitCheck.cardUnit } : {}),
        ...(unitCheck.convertedOrAliased && typeof replyItem.numericValue === 'number'
          ? { originalNumericValue: replyItem.numericValue }
          : {}),
        ...(unitCheck.convertedOrAliased && replyItem.unit !== undefined
          ? { originalUnit: replyItem.unit }
          : {}),
        ...(reportedFactId ? { reportedFactId } : {}),
      }
    })

    // 按 collectionItemId 累积多轮部分回复，后者覆盖同条目旧答案，避免补答冲掉先前已答条目。
    const mergedItemsMap = new Map<string, WorkItemReplyItem>()
    for (const previousItem of current.replyPayload?.items ?? []) {
      const cardItem = cardItemById.get(previousItem.collectionItemId)
      mergedItemsMap.set(previousItem.collectionItemId, {
        ...previousItem,
        ...(cardItem ? { conceptCode: previousItem.conceptCode ?? cardItem.conceptCode } : {}),
      })
    }
    for (const item of enrichedItems) {
      mergedItemsMap.set(item.collectionItemId, item)
    }
    const mergedItems = [...mergedItemsMap.values()]

    const allDerivedValues = computeDerivedInputValues(
      actor,
      current.patientId,
      current.workItemId,
      plan.protocol,
      cardItemById,
      mergedItems.map(item => ({
        ...item,
        conceptCode: item.conceptCode ?? cardItemById.get(item.collectionItemId)?.conceptCode ?? '',
      })),
      now,
    )
    const currentReplyConceptCodes = new Set(enrichedItems.map(item => item.conceptCode))
    const triggeredDerivedValues = new Map<string, number>()
    for (const derived of plan.protocol.derivedInputs) {
      if (!derived.sourceCollectionConceptCodes.some(code => currentReplyConceptCodes.has(code))) continue
      const score = allDerivedValues.get(derived.id)
      if (score !== undefined) triggeredDerivedValues.set(derived.id, score)
    }
    const rawTriageResult = evaluateFollowUpAbnormalityRules(plan.protocol, enrichedItems, now, triggeredDerivedValues)
    const triageResult = mergeMonotonicTriageResult(current.triageResult, rawTriageResult)
    const completeness = evaluateFollowUpReplyCompleteness(
      current.followupCard,
      plan.protocol,
      mergedItems,
      allDerivedValues,
    )
    const nextTier = maxWorkItemTier(current.tier, triageResult.severity)
    let nextStatus: CareWorkItemStatus = current.status
    let assignedRoleId = current.assignedRoleId
    let claimedByRoleId = current.claimedByRoleId
    let claimedAt = current.claimedAt
    let escalatedAt = current.escalatedAt
    let escalatedToRoleId = current.escalatedToRoleId
    let escalationReason = current.escalationReason
    let escalationDeadlineAt = current.escalationDeadlineAt
    let escalatedByReply = false

    if (rawTriageResult.severity === 'urgent-red-flag') {
      nextStatus = 'pending-escalation'
      escalatedByReply = true
      escalatedAt = current.tier === 'urgent-red-flag' && current.escalatedAt ? current.escalatedAt : now
      escalatedToRoleId = current.escalatedToRoleId ?? plan.attendingRoleId
      escalationReason = triageResult.rationalesZh.join('；') || current.escalationReason || '命中方案紧急红旗规则'
      const urgentDeadline = new Date(Date.parse(now) + 2 * 3600_000).toISOString()
      escalationDeadlineAt = current.escalationDeadlineAt && Date.parse(current.escalationDeadlineAt) < Date.parse(urgentDeadline)
        ? current.escalationDeadlineAt
        : urgentDeadline
    } else if (rawTriageResult.severity === 'same-day-manual') {
      nextStatus = 'pending-escalation'
      escalatedByReply = true
      escalatedAt = escalatedAt ?? now
      escalatedToRoleId = escalatedToRoleId ?? plan.attendingRoleId
      escalationReason = triageResult.rationalesZh.join('；') || current.escalationReason || '命中当日人工复核规则'
      escalationDeadlineAt = escalationDeadlineAt ?? endOfHospitalDayIso(now)
    } else if (
      current.status !== 'pending-escalation'
      && nextTier !== 'urgent-red-flag'
      && nextTier !== 'conflict-and-recall'
      && nextTier !== 'same-day-manual'
    ) {
      nextStatus = completeness.complete ? 'in-progress' : 'awaiting-patient'
    }

    if (escalatedByReply && escalatedToRoleId) {
      assignedRoleId = escalatedToRoleId
      if (claimedByRoleId !== escalatedToRoleId) {
        claimedByRoleId = null
        claimedAt = null
      }
    }

    const replyPayload = {
      replyId: input.replyId,
      repliedAt: now,
      sourceReference: input.sourceReference,
      sourceVersion: input.sourceVersion,
      items: mergedItems,
    }
    const updated = store.updateReplyAndTriage(actor, {
      workItemId: current.workItemId,
      expectedRevision: current.revision,
      tier: nextTier,
      status: nextStatus,
      assignedRoleId,
      claimedByRoleId,
      claimedAt,
      repliedAt: now,
      replyPayloadJson: JSON.stringify(replyPayload),
      triageResultJson: JSON.stringify(triageResult),
      escalatedAt,
      escalatedToRoleId,
      escalationReason,
      escalationDeadlineAt,
      now,
    })
    if (!updated) throw new WorkItemError('WORKFLOW_CONFLICT', 409, '工作项版本冲突')
    if (escalatedByReply && escalatedToRoleId) {
      commands.recordAuditEventInCurrentTransaction(actor, 'longitudinal.work-item.claim-handoff', {
        workItemId: current.workItemId,
        trigger: 'patient-reply-escalation',
        severity: rawTriageResult.severity,
        fromStatus: current.status,
        toStatus: nextStatus,
        previousClaimedByRoleId: current.claimedByRoleId,
        nextClaimedByRoleId: claimedByRoleId,
        previousAssignedRoleId: current.assignedRoleId,
        nextAssignedRoleId: assignedRoleId,
        escalatedToRoleId,
        escalationReason,
      }, 'success', {
        entityReference: `CareWorkItem/${current.workItemId}`,
        entityRole: 'work-item',
        details: [
          { type: 'trigger', value: 'patient-reply-escalation' },
          { type: 'severity', value: rawTriageResult.severity },
          { type: 'fromStatus', value: current.status },
          { type: 'toStatus', value: nextStatus },
          ...(current.claimedByRoleId ? [{ type: 'previousClaimedByRoleId', value: current.claimedByRoleId }] : []),
          { type: 'escalatedToRoleId', value: escalatedToRoleId },
        ],
      })
    }
    return {
      workItem: updated,
      reportedFactIds: enrichedItems.flatMap(item => item.reportedFactId ? [item.reportedFactId] : []),
      triageResult,
    }
  }

  function recordPatientReply(
    scope: { workspaceId: string; epoch: string; scenarioRunId?: string },
    input: WorkItemPatientReplyInput,
    idempotencyKey: string,
  ) {
    const scenarioRunId = scope.scenarioRunId ?? workspaces.getCurrentScenarioRunId(scope.workspaceId, scope.epoch)
    if (!scenarioRunId) throw new WorkItemError('WORKFLOW_CONFLICT', 409, '当前 Epoch 缺少有效运行上下文')
    const systemActor = identity.resolveSystemActor({
      workspaceId: scope.workspaceId,
      epoch: scope.epoch,
      scenarioRunId,
      actorId: 'system:followup',
      operation: 'longitudinal.work-item.record-reply',
      resource: 'care-work-item',
    })
    return commands.execute({
      context: systemActor,
      contextRequirement: 'current',
      operation: 'longitudinal.work-item.record-reply',
      input,
      expectedVersions: {},
      idempotencyKey,
      dataSchema: z.strictObject({
        workItem: careWorkItemSchema,
        reportedFactIds: z.array(z.string()),
        triageResult: workItemTriageResultSchema,
      }),
    }, () => {
      const result = recordPatientReplyInTransaction(systemActor, input)
      return {
        data: result,
        effects: [{ kind: 'updated' as const, reference: `CareWorkItem/${result.workItem.workItemId}`, versionId: String(result.workItem.revision) }],
      }
    }).data
  }

  return {
    store,
    outreach,
    list,
    read,
    listOutreachAttempts,
    claim,
    recordContact,
    escalate,
    resolve,
    generateDueWorkItem,
    assertAutomaticOutreachEligible,
    recordPatientReplyInTransaction,
    recordPatientReply,
    evaluateReplyCompleteness,
  }
}

export type WorkItemService = ReturnType<typeof createWorkItemService>
