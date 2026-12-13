import { z } from 'zod'
import { carePlanSchema, type CarePlan } from '@clinmesh/contracts/care-plan'
import {
  careWorkItemSchema,
  followupCardSchema,
  workItemContactRecordSchema,
  workItemReplyPayloadSchema,
  workItemTriageResultSchema,
  type CareWorkItem,
  type CareWorkItemKind,
  type CareWorkItemStatus,
  type CareWorkItemTier,
  type WorkItemListInput,
} from '@clinmesh/contracts/care-work-item'
import type { ActorContext, ClinMeshDatabase, DueWorkPriority, FhirRepository } from '../../../kernel/index.ts'
import type { AccessJudgmentPort, PatientChannelPort } from '../../identity/ports.ts'
import { deriveWorkItemKindForTimepoint } from '../domain/work-item-rules.ts'

export interface DueFollowupCandidatePayload {
  readonly planId: string
  readonly planVersion: number
  readonly patientId: string
  readonly organizationId: string
  readonly timepointId: string
  readonly dueAt: string
  readonly stableKey: string
  readonly kind: CareWorkItemKind
}

const rawWorkItemRowSchema = z.object({
  work_item_id: z.string(),
  patient_id: z.string(),
  organization_id: z.string(),
  care_plan_id: z.string().nullable(),
  care_plan_version: z.number().int().nullable(),
  merged_plan_ids_json: z.string(),
  closure_id: z.string().nullable(),
  timepoint_id: z.string().nullable(),
  target_decision_key: z.string().nullable(),
  stable_key: z.string(),
  kind: z.string(),
  tier: z.string(),
  status: z.string(),
  qa_audit_status: z.string().nullable(),
  assigned_role_id: z.string().nullable(),
  claimed_by_role_id: z.string().nullable(),
  claimed_at: z.string().nullable(),
  due_at: z.string(),
  delivered_at: z.string().nullable(),
  delivery_channel: z.string().nullable(),
  delivery_basis: z.string().nullable(),
  delivery_recorded_by_role_id: z.string().nullable(),
  reply_deadline_at: z.string().nullable(),
  replied_at: z.string().nullable(),
  escalation_deadline_at: z.string().nullable(),
  escalated_at: z.string().nullable(),
  escalated_to_role_id: z.string().nullable(),
  escalation_reason: z.string().nullable(),
  followup_card_json: z.string(),
  contact_records_json: z.string(),
  reply_payload_json: z.string().nullable(),
  triage_result_json: z.string().nullable(),
  resolution_kind: z.string().nullable(),
  resolution_note: z.string().nullable(),
  resolved_by_role_id: z.string().nullable(),
  resolved_at: z.string().nullable(),
  revision: z.number().int(),
  created_at: z.string(),
  updated_at: z.string(),
})

function extractPatientDisplayName(patient: Record<string, unknown> | undefined): string | undefined {
  if (!patient || !Array.isArray(patient.name)) return undefined
  for (const entry of patient.name) {
    if (typeof entry !== 'object' || entry === null) continue
    const record = entry as Record<string, unknown>
    if (typeof record.text === 'string' && record.text.trim().length > 0) {
      return record.text.trim()
    }
    const family = typeof record.family === 'string' ? record.family.trim() : ''
    const given = Array.isArray(record.given)
      ? record.given.filter((item): item is string => typeof item === 'string').map(item => item.trim()).filter(Boolean).join('')
      : ''
    const combined = `${family}${given}`.trim()
    if (combined.length > 0) return combined
  }
  return undefined
}

function parseWorkItemRow(raw: unknown, patientName?: string): CareWorkItem {
  const row = rawWorkItemRowSchema.parse(raw)
  return careWorkItemSchema.parse({
    workItemId: row.work_item_id,
    patientId: row.patient_id,
    ...(patientName ? { patientName } : {}),
    organizationId: row.organization_id,
    carePlanId: row.care_plan_id,
    carePlanVersion: row.care_plan_version,
    mergedPlanIds: z.array(z.string()).parse(JSON.parse(row.merged_plan_ids_json)),
    closureId: row.closure_id,
    timepointId: row.timepoint_id,
    targetDecisionKey: row.target_decision_key,
    stableKey: row.stable_key,
    kind: row.kind,
    tier: row.tier,
    status: row.status,
    qaAuditStatus: row.qa_audit_status,
    assignedRoleId: row.assigned_role_id,
    claimedByRoleId: row.claimed_by_role_id,
    claimedAt: row.claimed_at,
    dueAt: row.due_at,
    deliveredAt: row.delivered_at,
    deliveryChannel: row.delivery_channel,
    deliveryBasis: row.delivery_basis,
    deliveryRecordedByRoleId: row.delivery_recorded_by_role_id,
    replyDeadlineAt: row.reply_deadline_at,
    repliedAt: row.replied_at,
    escalationDeadlineAt: row.escalation_deadline_at,
    escalatedAt: row.escalated_at,
    escalatedToRoleId: row.escalated_to_role_id,
    escalationReason: row.escalation_reason,
    followupCard: followupCardSchema.parse(JSON.parse(row.followup_card_json)),
    contactRecords: z.array(workItemContactRecordSchema).parse(JSON.parse(row.contact_records_json)),
    replyPayload: row.reply_payload_json ? workItemReplyPayloadSchema.parse(JSON.parse(row.reply_payload_json)) : null,
    triageResult: row.triage_result_json ? workItemTriageResultSchema.parse(JSON.parse(row.triage_result_json)) : null,
    resolutionKind: row.resolution_kind,
    resolutionNote: row.resolution_note,
    resolvedByRoleId: row.resolved_by_role_id,
    resolvedAt: row.resolved_at,
    revision: row.revision,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  })
}

export function isPatientDeceasedResource(patient: Record<string, unknown> | undefined): boolean {
  if (!patient) return false
  return patient.deceasedBoolean === true || Boolean(patient.deceasedDateTime)
}

const WORK_ITEM_COLUMNS = `
  work_item_id, patient_id, organization_id, care_plan_id, care_plan_version,
  merged_plan_ids_json, closure_id, timepoint_id, target_decision_key, stable_key,
  kind, tier, status, qa_audit_status, assigned_role_id, claimed_by_role_id, claimed_at,
  due_at, delivered_at, delivery_channel, delivery_basis, delivery_recorded_by_role_id,
  reply_deadline_at, replied_at, escalation_deadline_at, escalated_at, escalated_to_role_id,
  escalation_reason, followup_card_json, contact_records_json, reply_payload_json,
  triage_result_json, resolution_kind, resolution_note, resolved_by_role_id, resolved_at,
  revision, created_at, updated_at
`

const PRIORITY_ORDER: Readonly<Record<DueWorkPriority, string>> = {
  urgent: '0',
  high: '1',
  routine: '2',
}

export function workItemStore(
  database: ClinMeshDatabase,
  fhir: FhirRepository,
  access: AccessJudgmentPort,
  getChannel: () => PatientChannelPort | undefined,
) {
  const db = database.driver

  function subjectFor(item: Pick<CareWorkItem, 'carePlanId' | 'closureId' | 'patientId'>) {
    if (item.carePlanId) return { subjectKind: 'care-plan' as const, subjectId: item.carePlanId, patientId: item.patientId }
    if (item.closureId) return { subjectKind: 'diagnostic-closure' as const, subjectId: item.closureId, patientId: item.patientId }
    return { subjectKind: 'patient' as const, subjectId: item.patientId, patientId: item.patientId }
  }

  function isPatientDeceasedOrClosed(scope: { workspaceId: string; epoch: string }, patientId: string): boolean {
    const patient = fhir.tryRead(scope, 'Patient', patientId)
    if (!patient || patient.active === false || isPatientDeceasedResource(patient)) return true
    const channel = getChannel()
    if (channel) {
      try {
        if (channel.consentState({ workspaceId: scope.workspaceId, epoch: scope.epoch, patientId }).status === 'death-closed') {
          return true
        }
      } catch {
        return true
      }
    }
    return false
  }

  function readActivePlanSnapshot(
    scope: { workspaceId: string; epoch: string },
    planId: string,
    expectedVersion?: number,
  ): CarePlan | undefined {
    const row = db.prepare(`
      SELECT p.status, p.current_version, r.snapshot_json
      FROM care_plan p
      JOIN care_plan_revision r
        ON p.workspace_id = r.workspace_id AND p.epoch = r.epoch AND p.plan_id = r.plan_id AND p.current_version = r.version
      WHERE p.workspace_id = ? AND p.epoch = ? AND p.plan_id = ?
    `).get(scope.workspaceId, scope.epoch, planId) as { status: string; current_version: number; snapshot_json: string } | undefined
    if (!row || row.status !== 'active') return undefined
    if (expectedVersion !== undefined && row.current_version !== expectedVersion) return undefined
    return carePlanSchema.parse(JSON.parse(row.snapshot_json))
  }

  function readPlanRevisionSnapshot(
    scope: { workspaceId: string; epoch: string },
    planId: string,
    version: number,
  ): CarePlan | undefined {
    const row = db.prepare(`
      SELECT snapshot_json FROM care_plan_revision
      WHERE workspace_id = ? AND epoch = ? AND plan_id = ? AND version = ?
    `).get(scope.workspaceId, scope.epoch, planId, version) as { snapshot_json: string } | undefined
    if (!row) return undefined
    return carePlanSchema.parse(JSON.parse(row.snapshot_json))
  }

  function resolvePatientName(scope: { workspaceId: string; epoch: string }, patientId: string): string | undefined {
    return extractPatientDisplayName(fhir.tryRead(scope, 'Patient', patientId))
  }

  return {
    subjectFor,
    isPatientDeceasedOrClosed,
    readActivePlanSnapshot,
    readPlanRevisionSnapshot(
      scope: { workspaceId: string; epoch: string },
      planId: string,
      version: number,
    ): CarePlan | undefined {
      return readPlanRevisionSnapshot(scope, planId, version)
    },

    readPlanState(
      scope: { workspaceId: string; epoch: string },
      planId: string,
    ): {
      readonly planId: string
      readonly patientId: string
      readonly status: 'draft' | 'active' | 'on-hold' | 'completed' | 'revoked'
      readonly currentVersion: number
      readonly goals: readonly string[]
      readonly snapshot: CarePlan
    } | undefined {
      const row = db.prepare(`
        SELECT p.plan_id, p.patient_id, p.status, p.current_version, p.goals_json, r.snapshot_json
        FROM care_plan p
        JOIN care_plan_revision r
          ON p.workspace_id = r.workspace_id AND p.epoch = r.epoch AND p.plan_id = r.plan_id AND p.current_version = r.version
        WHERE p.workspace_id = ? AND p.epoch = ? AND p.plan_id = ?
      `).get(scope.workspaceId, scope.epoch, planId) as {
        plan_id: string
        patient_id: string
        status: 'draft' | 'active' | 'on-hold' | 'completed' | 'revoked'
        current_version: number
        goals_json: string
        snapshot_json: string
      } | undefined
      if (!row) return undefined
      return {
        planId: row.plan_id,
        patientId: row.patient_id,
        status: row.status,
        currentVersion: row.current_version,
        goals: z.array(z.string()).parse(JSON.parse(row.goals_json)),
        snapshot: carePlanSchema.parse({ ...JSON.parse(row.snapshot_json), status: row.status }),
      }
    },

    revokePlan(
      scope: { workspaceId: string; epoch: string },
      planId: string,
      terminationReason: string,
    ): boolean {
      return db.prepare(`
        UPDATE care_plan
        SET status = 'revoked', termination_reason = ?
        WHERE workspace_id = ? AND epoch = ? AND plan_id = ? AND status = 'active'
      `).run(terminationReason, scope.workspaceId, scope.epoch, planId).changes === 1
    },

    cancelOpenWorkItemsForPlan(
      scope: { workspaceId: string; epoch: string },
      planId: string,
      now: string,
    ): Array<{ workItemId: string; revision: number }> {
      const openRows = db.prepare(`
        SELECT work_item_id, revision FROM care_work_item
        WHERE workspace_id = ? AND epoch = ? AND care_plan_id = ?
          AND status NOT IN ('auto-completed', 'resolved', 'cancelled-opt-out', 'superseded-by-revision', 'cancelled')
        ORDER BY due_at ASC, work_item_id ASC
      `).all(scope.workspaceId, scope.epoch, planId) as Array<{ work_item_id: string; revision: number }>
      if (openRows.length === 0) return []
      db.prepare(`
        UPDATE care_work_item
        SET status = 'cancelled-opt-out', revision = revision + 1, updated_at = ?
        WHERE workspace_id = ? AND epoch = ? AND care_plan_id = ?
          AND status NOT IN ('auto-completed', 'resolved', 'cancelled-opt-out', 'superseded-by-revision', 'cancelled')
      `).run(now, scope.workspaceId, scope.epoch, planId)
      return openRows.map(row => ({ workItemId: row.work_item_id, revision: row.revision + 1 }))
    },

    listWorkItemIdsForPlan(
      scope: { workspaceId: string; epoch: string },
      planId: string,
    ): string[] {
      const rows = db.prepare(
        'SELECT work_item_id FROM care_work_item WHERE workspace_id = ? AND epoch = ? AND care_plan_id = ? ORDER BY work_item_id ASC',
      ).all(scope.workspaceId, scope.epoch, planId) as Array<{ work_item_id: string }>
      return rows.map(row => row.work_item_id)
    },

    findPatientId(scope: { workspaceId: string; epoch: string }, workItemId: string): string | undefined {
      const row = db.prepare(
        'SELECT patient_id AS patientId FROM care_work_item WHERE workspace_id = ? AND epoch = ? AND work_item_id = ?',
      ).get(scope.workspaceId, scope.epoch, workItemId) as { patientId: string } | undefined
      return row?.patientId
    },

    findWorkItemSubject(scope: { workspaceId: string; epoch: string }, workItemId: string) {
      const row = db.prepare(
        'SELECT patient_id, care_plan_id, closure_id FROM care_work_item WHERE workspace_id = ? AND epoch = ? AND work_item_id = ?',
      ).get(scope.workspaceId, scope.epoch, workItemId) as { patient_id: string; care_plan_id: string | null; closure_id: string | null } | undefined
      if (!row) return undefined
      return subjectFor({ patientId: row.patient_id, carePlanId: row.care_plan_id, closureId: row.closure_id })
    },

    get(scope: { workspaceId: string; epoch: string }, workItemId: string): CareWorkItem | undefined {
      const row = db.prepare(
        `SELECT ${WORK_ITEM_COLUMNS} FROM care_work_item WHERE workspace_id = ? AND epoch = ? AND work_item_id = ?`,
      ).get(scope.workspaceId, scope.epoch, workItemId) as { patient_id: string } | undefined
      return row ? parseWorkItemRow(row, resolvePatientName(scope, row.patient_id)) : undefined
    },

    findByStableKey(scope: { workspaceId: string; epoch: string }, stableKey: string): CareWorkItem | undefined {
      const row = db.prepare(
        `SELECT ${WORK_ITEM_COLUMNS} FROM care_work_item WHERE workspace_id = ? AND epoch = ? AND stable_key = ?`,
      ).get(scope.workspaceId, scope.epoch, stableKey) as { patient_id: string } | undefined
      return row ? parseWorkItemRow(row, resolvePatientName(scope, row.patient_id)) : undefined
    },

    listForActor(actor: ActorContext, filter: WorkItemListInput): CareWorkItem[] {
      const clauses = ['workspace_id = ?', 'epoch = ?']
      const params: unknown[] = [actor.workspaceId, actor.epoch]
      if (filter.patientId) { clauses.push('patient_id = ?'); params.push(filter.patientId) }
      if (filter.carePlanId) { clauses.push('care_plan_id = ?'); params.push(filter.carePlanId) }
      if (filter.status) { clauses.push('status = ?'); params.push(filter.status) }
      if (filter.tier) { clauses.push('tier = ?'); params.push(filter.tier) }
      const rows = db.prepare(
        `SELECT ${WORK_ITEM_COLUMNS} FROM care_work_item WHERE ${clauses.join(' AND ')} ORDER BY due_at ASC, work_item_id ASC`,
      ).all(...params) as Array<{ patient_id: string; care_plan_id: string | null; closure_id: string | null }>
      const accessibleRows = rows.filter(row => access.evaluateSubjectAccess(actor, subjectFor({
        patientId: row.patient_id,
        carePlanId: row.care_plan_id,
        closureId: row.closure_id,
      })).canRead)
      if (accessibleRows.length === 0) return []
      const patientsById = fhir.readBatch(
        actor,
        'Patient',
        accessibleRows.map(row => row.patient_id),
      )
      return accessibleRows.map(row => parseWorkItemRow(
        row,
        extractPatientDisplayName(patientsById.get(row.patient_id)),
      ))
    },

    listDueCandidates(
      scope: { workspaceId: string; epoch: string },
      businessTimeIso: string,
      afterCursor: string | undefined,
      limit: number,
    ): {
      readonly items: ReadonlyArray<{ key: string; priority: DueWorkPriority; payload: DueFollowupCandidatePayload }>
      readonly nextCursor?: string
    } {
      const nowMs = Date.parse(businessTimeIso)
      if (!Number.isFinite(nowMs)) return { items: [] }

      const existingKeys = new Set(
        (db.prepare(
          'SELECT stable_key FROM care_work_item WHERE workspace_id = ? AND epoch = ?',
        ).all(scope.workspaceId, scope.epoch) as Array<{ stable_key: string }>).map(row => row.stable_key),
      )

      const activePlans = db.prepare(`
        SELECT p.plan_id, p.current_version, r.snapshot_json
        FROM care_plan p
        JOIN care_plan_revision r
          ON p.workspace_id = r.workspace_id AND p.epoch = r.epoch AND p.plan_id = r.plan_id AND p.current_version = r.version
        WHERE p.workspace_id = ? AND p.epoch = ? AND p.status = 'active'
        ORDER BY p.plan_id ASC
      `).all(scope.workspaceId, scope.epoch) as Array<{ plan_id: string; current_version: number; snapshot_json: string }>

      const deceasedCache = new Map<string, boolean>()
      const candidates: Array<{ cursor: string; key: string; priority: DueWorkPriority; payload: DueFollowupCandidatePayload }> = []

      for (const row of activePlans) {
        const plan = carePlanSchema.parse(JSON.parse(row.snapshot_json))
        const effectiveMs = Date.parse(plan.effectiveAt)
        if (!Number.isFinite(effectiveMs)) continue
        let blocked = deceasedCache.get(plan.patientId)
        if (blocked === undefined) {
          blocked = isPatientDeceasedOrClosed(scope, plan.patientId)
          deceasedCache.set(plan.patientId, blocked)
        }
        if (blocked) continue

        for (const timepoint of plan.protocol.candidateTimepoints) {
          const dueMs = effectiveMs + timepoint.offsetDays * 86_400_000
          if (dueMs > nowMs) continue
          const stableKey = `plan:${plan.planId}:v${row.current_version}:tp:${timepoint.id}`
          if (existingKeys.has(stableKey)) continue
          const dueAt = new Date(dueMs).toISOString()
          const kind = deriveWorkItemKindForTimepoint(plan.protocol, timepoint)
          const priority: DueWorkPriority = kind === 'in-person-followup' ? 'high' : 'routine'
          const cursor = `${PRIORITY_ORDER[priority]}|${dueAt}|${stableKey}`
          if (afterCursor !== undefined && cursor <= afterCursor) continue
          candidates.push({
            cursor,
            key: stableKey,
            priority,
            payload: {
              planId: plan.planId,
              planVersion: row.current_version,
              patientId: plan.patientId,
              organizationId: plan.organizationId,
              timepointId: timepoint.id,
              dueAt,
              stableKey,
              kind,
            },
          })
        }
      }

      candidates.sort((left, right) => (left.cursor < right.cursor ? -1 : left.cursor > right.cursor ? 1 : 0))
      const page = candidates.slice(0, limit)
      const nextCursor = candidates.length > limit ? page.at(-1)?.cursor : undefined
      return {
        items: page.map(({ key, priority, payload }) => ({ key, priority, payload })),
        ...(nextCursor !== undefined ? { nextCursor } : {}),
      }
    },

    insert(scope: { workspaceId: string; epoch: string }, input: {
      workItemId: string
      patientId: string
      organizationId: string
      carePlanId: string
      carePlanVersion: number
      timepointId: string
      stableKey: string
      kind: CareWorkItemKind
      tier: CareWorkItemTier
      status: CareWorkItemStatus
      assignedRoleId: string | null
      dueAt: string
      followupCardJson: string
      now: string
    }): CareWorkItem {
      db.prepare(`
        INSERT INTO care_work_item (
          workspace_id, epoch, work_item_id, patient_id, organization_id,
          care_plan_id, care_plan_version, timepoint_id, stable_key,
          kind, tier, status, assigned_role_id, due_at, followup_card_json,
          revision, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)
      `).run(
        scope.workspaceId,
        scope.epoch,
        input.workItemId,
        input.patientId,
        input.organizationId,
        input.carePlanId,
        input.carePlanVersion,
        input.timepointId,
        input.stableKey,
        input.kind,
        input.tier,
        input.status,
        input.assignedRoleId,
        input.dueAt,
        input.followupCardJson,
        input.now,
        input.now,
      )
      return this.get(scope, input.workItemId)!
    },

    updateClaim(scope: { workspaceId: string; epoch: string }, input: {
      workItemId: string
      expectedRevision: number
      claimedByRoleId: string
      status: CareWorkItemStatus
      now: string
    }): CareWorkItem | undefined {
      const result = db.prepare(`
        UPDATE care_work_item
        SET claimed_by_role_id = ?, claimed_at = ?, assigned_role_id = ?, status = ?,
            revision = revision + 1, updated_at = ?
        WHERE workspace_id = ? AND epoch = ? AND work_item_id = ? AND revision = ?
      `).run(
        input.claimedByRoleId,
        input.now,
        input.claimedByRoleId,
        input.status,
        input.now,
        scope.workspaceId,
        scope.epoch,
        input.workItemId,
        input.expectedRevision,
      )
      if (result.changes !== 1) return undefined
      return this.get(scope, input.workItemId)
    },

    updateContact(scope: { workspaceId: string; epoch: string }, input: {
      workItemId: string
      expectedRevision: number
      status: CareWorkItemStatus
      contactRecordsJson: string
      deliveredAt: string | null
      deliveryChannel: string | null
      deliveryBasis: string | null
      deliveryRecordedByRoleId: string | null
      replyDeadlineAt: string | null
      now: string
    }): CareWorkItem | undefined {
      const result = db.prepare(`
        UPDATE care_work_item
        SET status = ?, contact_records_json = ?,
            delivered_at = ?, delivery_channel = ?, delivery_basis = ?,
            delivery_recorded_by_role_id = ?, reply_deadline_at = ?,
            revision = revision + 1, updated_at = ?
        WHERE workspace_id = ? AND epoch = ? AND work_item_id = ? AND revision = ?
      `).run(
        input.status,
        input.contactRecordsJson,
        input.deliveredAt,
        input.deliveryChannel,
        input.deliveryBasis,
        input.deliveryRecordedByRoleId,
        input.replyDeadlineAt,
        input.now,
        scope.workspaceId,
        scope.epoch,
        input.workItemId,
        input.expectedRevision,
      )
      if (result.changes !== 1) return undefined
      return this.get(scope, input.workItemId)
    },

    updateEscalate(scope: { workspaceId: string; epoch: string }, input: {
      workItemId: string
      expectedRevision: number
      tier: CareWorkItemTier
      status: CareWorkItemStatus
      assignedRoleId: string | null
      claimedByRoleId: string | null
      claimedAt: string | null
      escalatedToRoleId: string
      escalationReason: string
      escalationDeadlineAt: string | null
      now: string
    }): CareWorkItem | undefined {
      const result = db.prepare(`
        UPDATE care_work_item
        SET tier = ?, status = ?, assigned_role_id = ?, claimed_by_role_id = ?, claimed_at = ?,
            escalated_at = ?, escalated_to_role_id = ?,
            escalation_reason = ?, escalation_deadline_at = ?,
            revision = revision + 1, updated_at = ?
        WHERE workspace_id = ? AND epoch = ? AND work_item_id = ? AND revision = ?
      `).run(
        input.tier,
        input.status,
        input.assignedRoleId,
        input.claimedByRoleId,
        input.claimedAt,
        input.now,
        input.escalatedToRoleId,
        input.escalationReason,
        input.escalationDeadlineAt,
        input.now,
        scope.workspaceId,
        scope.epoch,
        input.workItemId,
        input.expectedRevision,
      )
      if (result.changes !== 1) return undefined
      return this.get(scope, input.workItemId)
    },

    updateResolve(scope: { workspaceId: string; epoch: string }, input: {
      workItemId: string
      expectedRevision: number
      status: 'resolved' | 'auto-completed'
      resolutionKind: string | null
      resolutionNote: string | null
      resolvedByRoleId: string | null
      resolvedAt: string | null
      now: string
    }): CareWorkItem | undefined {
      const result = db.prepare(`
        UPDATE care_work_item
        SET status = ?, resolution_kind = ?, resolution_note = ?,
            resolved_by_role_id = ?, resolved_at = ?,
            revision = revision + 1, updated_at = ?
        WHERE workspace_id = ? AND epoch = ? AND work_item_id = ? AND revision = ?
      `).run(
        input.status,
        input.resolutionKind,
        input.resolutionNote,
        input.resolvedByRoleId,
        input.resolvedAt,
        input.now,
        scope.workspaceId,
        scope.epoch,
        input.workItemId,
        input.expectedRevision,
      )
      if (result.changes !== 1) return undefined
      return this.get(scope, input.workItemId)
    },

    updateReplyAndTriage(scope: { workspaceId: string; epoch: string }, input: {
      workItemId: string
      expectedRevision: number
      tier: CareWorkItemTier
      status: CareWorkItemStatus
      assignedRoleId: string | null
      claimedByRoleId: string | null
      claimedAt: string | null
      repliedAt: string
      replyPayloadJson: string
      triageResultJson: string
      escalatedAt: string | null
      escalatedToRoleId: string | null
      escalationReason: string | null
      escalationDeadlineAt: string | null
      now: string
    }): CareWorkItem | undefined {
      const result = db.prepare(`
        UPDATE care_work_item
        SET tier = ?, status = ?, assigned_role_id = ?, claimed_by_role_id = ?, claimed_at = ?,
            replied_at = ?, reply_payload_json = ?, triage_result_json = ?,
            escalated_at = ?, escalated_to_role_id = ?, escalation_reason = ?, escalation_deadline_at = ?,
            revision = revision + 1, updated_at = ?
        WHERE workspace_id = ? AND epoch = ? AND work_item_id = ? AND revision = ?
      `).run(
        input.tier,
        input.status,
        input.assignedRoleId,
        input.claimedByRoleId,
        input.claimedAt,
        input.repliedAt,
        input.replyPayloadJson,
        input.triageResultJson,
        input.escalatedAt,
        input.escalatedToRoleId,
        input.escalationReason,
        input.escalationDeadlineAt,
        input.now,
        scope.workspaceId,
        scope.epoch,
        input.workItemId,
        input.expectedRevision,
      )
      if (result.changes !== 1) return undefined
      return this.get(scope, input.workItemId)
    },
  }
}
