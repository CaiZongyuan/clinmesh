import {
  coronaryActiveRunSchema,
  type CoronaryActiveRun,
  type CoronaryPendingItem,
  type CoronarySelection,
} from '@clinmesh/contracts/inpatient-pci-data'
import type { SyntheticCaseInstance } from '@clinmesh/contracts/scenario'
import type { ActorContext, ClinMeshDatabase } from '../../../kernel/index.ts'
import type { BillingPort } from '../../billing/ports.ts'
import type { ClinicalProposalPort } from '../../clinical-proposal/ports.ts'
import type { DiagnosticsPort } from '../../diagnostics/ports.ts'
import type { IdentityPort, PatientChannelPort } from '../../identity/ports.ts'
import type { OutpatientPort } from '../../outpatient/ports.ts'
import { buildAuthoredCaseProfile } from '../domain/authored-case-pack-compiler.ts'
import { coronaryGoldenCases } from '../domain/coronary-golden-cases.ts'
import { AuthoredCasePackError } from '../domain/errors.ts'
import { HandoffRepository, type ActorHandoffRunRow, type Handoff } from '../infra/handoff-repository.ts'
import { coronaryPack, coronaryScope } from './coronary-journey.ts'
import type { SyntheticCaseVisitService } from './synthetic-case-visit-service.ts'

const investigationDraftLabelByKind = {
  laboratory: '检验申请',
  examination: '功能检查申请',
  imaging: '放射检查申请',
  pathology: '病理申请',
} as const

export class CoronaryHandoff {
  readonly repository: HandoffRepository
  constructor(
    db: ClinMeshDatabase,
    readonly identity: IdentityPort,
    readonly visits: SyntheticCaseVisitService,
    readonly outpatient: OutpatientPort,
    readonly billing: BillingPort | undefined,
    readonly diagnostics: DiagnosticsPort | undefined,
    readonly active: (scope: Handoff) => boolean,
    readonly patientChannel?: PatientChannelPort | undefined,
    readonly clinicalProposal?: ClinicalProposalPort | undefined,
  ) { this.repository = new HandoffRepository(db) }

  matchesActorRoleScope(actor: ActorContext, row: Pick<ActorHandoffRunRow, 'profileId' | 'selection' | 'selectionHash' | 'visitDate'>): boolean {
    const scope = coronaryScope(actor, row.selection)
    if (row.selectionHash !== null) return row.selectionHash === scope
    const pack = coronaryPack(scope, row.visitDate ?? '2026-08-24', row.selection)
    const compiledCase = pack.cases[0]
    if (!compiledCase) return false
    const fixedProfile = buildAuthoredCaseProfile({
      compiledCase,
      createdAt: '1970-01-01T00:00:00Z',
      pack,
      workspaceId: actor.workspaceId,
    })
    return fixedProfile.profileId === row.profileId
  }

  inspectCaseRunState(actor: ActorContext, outpatientCaseId: string | null): {
    readonly reportedCount: number
    readonly pendingItems: CoronaryPendingItem[]
  } {
    if (!outpatientCaseId) return { reportedCount: 0, pendingItems: [] }
    const pendingItems: CoronaryPendingItem[] = []
    const seen = new Set<string>()
    const addPending = (item: CoronaryPendingItem) => {
      const key = `${item.kind}:${item.title}`
      if (seen.has(key)) return
      seen.add(key)
      pendingItems.push(item)
    }

    const outpatientSummary = this.outpatient.readCasePendingSummary?.(actor, outpatientCaseId)
    const signedDocCount = outpatientSummary?.signedDocumentCount ?? 0
    const nextDocVersion = signedDocCount + 1
    if (outpatientSummary?.hasPendingDocumentDraft) {
      addPending({
        kind: 'clinical-document',
        title: `门诊病历第 ${nextDocVersion} 版`,
        statusLabel: '未签署',
      })
    }
    if (outpatientSummary?.hasPendingDiagnosisDraft) {
      addPending({
        kind: 'diagnosis',
        title: '门诊诊断',
        statusLabel: '未签署',
      })
    }
    if (outpatientSummary?.hasPendingMedicationDraft) {
      addPending({
        kind: 'prescription',
        title: '门诊处方',
        statusLabel: '未签发',
      })
    }

    const openChangesets = this.clinicalProposal?.listOpenDraftGroups?.(
      { workspaceId: actor.workspaceId, epoch: actor.epoch },
      'outpatient',
      outpatientCaseId,
    ) ?? []
    for (const group of openChangesets) {
      if (group.groupKind === 'clinical-note') {
        addPending({
          kind: 'clinical-document',
          title: `门诊病历第 ${nextDocVersion} 版`,
          statusLabel: '未签署',
        })
      } else if (group.groupKind === 'diagnosis-set') {
        addPending({
          kind: 'diagnosis',
          title: '门诊诊断',
          statusLabel: '未签署',
        })
      } else if (group.groupKind === 'prescription-sheet' || group.groupKind === 'medication-conclusion') {
        addPending({
          kind: 'prescription',
          title: '门诊处方',
          statusLabel: '未签发',
        })
      } else if (group.groupKind === 'investigation-batch') {
        const label = group.investigationKind
          ? investigationDraftLabelByKind[group.investigationKind]
          : '检查申请'
        addPending({
          kind: 'investigation-draft',
          title: label,
          statusLabel: '未签发',
        })
      }
    }

    const pendingDraftTarget = this.diagnostics?.pendingInvestigationDraftTarget?.(actor, outpatientCaseId)
    if (pendingDraftTarget) {
      addPending({
        kind: 'investigation-draft',
        title: investigationDraftLabelByKind[pendingDraftTarget],
        statusLabel: '未签发',
      })
    }

    const billingCharges = this.billing
      ? this.billing.billingCase({
          context: this.#cashier(actor, outpatientCaseId),
          caseId: outpatientCaseId,
          page: 1,
          pageSize: 100,
        }).charges
      : []
    const chargeByRequestId = new Map(
      billingCharges
        .filter(charge => typeof charge.requestId === 'string' && charge.requestId.length > 0)
        .map(charge => [charge.requestId!, charge]),
    )

    const requests = this.diagnostics?.listCaseRequestSummaries?.(actor, outpatientCaseId) ?? []
    let reportedCount = 0
    const listedRequestIds = new Set<string>()
    for (const request of requests) {
      if (request.status === 'reported' || request.status === 'acknowledged') {
        reportedCount += 1
        continue
      }
      if (request.status === 'cancelled') continue
      listedRequestIds.add(request.requestId)
      let statusLabel: string
      if (request.status === 'generation-failed') {
        statusLabel = '报告生成失败'
      } else if (request.status === 'accepted' || request.status === 'in-progress') {
        statusLabel = request.kind === 'laboratory' ? '检验中' : '检查中'
      } else {
        const charge = chargeByRequestId.get(request.requestId)
        statusLabel = charge && ['billable', 'pending', 'processing', 'ambiguous'].includes(charge.status)
          ? '待缴费'
          : '已开单'
      }
      addPending({
        kind: 'investigation',
        title: request.title,
        statusLabel,
      })
    }

    for (const charge of billingCharges) {
      if (!['ambiguous', 'pending', 'processing'].includes(charge.status)) continue
      if (charge.requestId && listedRequestIds.has(charge.requestId)) continue
      addPending({
        kind: 'payment',
        title: charge.descriptionZh || '门诊收费项目',
        statusLabel: charge.status === 'ambiguous' ? '支付待核对' : '支付处理中',
      })
    }

    if (outpatientSummary?.hasPendingPrevisitRisk ?? this.outpatient.hasPendingPrevisitRisk?.(actor, outpatientCaseId)) {
      addPending({
        kind: 'previsit-risk',
        title: '诊前风险提示',
        statusLabel: '待处理',
      })
    }

    return { reportedCount, pendingItems }
  }

  #buildRunSummary(actor: ActorContext, row: ActorHandoffRunRow, includePending: boolean): CoronaryActiveRun {
    const golden = coronaryGoldenCases(row.visitDate ?? '2026-08-24')[row.selection.draftId].authoredCase
    const patientName = golden.patient.name
    const caseTitle = golden.title.replace(/伴外院资料$/, '')
    const visit = row.outpatientCaseId
      ? this.outpatient.resolveOutpatientSubjectSummary?.(actor, row.outpatientCaseId)
      : undefined
    let encounterStatus: CoronaryActiveRun['encounterStatus']
    if (!row.outpatientCaseId || !visit) {
      encounterStatus = 'not-registered'
    } else if (visit.status === 'completed' || visit.encounterStatus === 'completed') {
      encounterStatus = 'completed'
    } else if (visit.status === 'awaiting-triage') {
      encounterStatus = 'awaiting-triage'
    } else if (visit.status === 'awaiting-doctor') {
      encounterStatus = 'awaiting-doctor'
    } else {
      encounterStatus = 'in-progress'
    }
    const { reportedCount, pendingItems } = includePending && encounterStatus !== 'completed'
      ? this.inspectCaseRunState(actor, row.outpatientCaseId)
      : {
          reportedCount: row.outpatientCaseId
            ? (this.diagnostics?.listCaseRequestSummaries?.(actor, row.outpatientCaseId) ?? [])
                .filter(item => item.status === 'reported' || item.status === 'acknowledged').length
            : 0,
          pendingItems: [],
        }
    return coronaryActiveRunSchema.parse({
      draftId: row.selection.draftId,
      caseId: row.caseId,
      patientName,
      caseTitle,
      selection: row.selection,
      stage: row.stage,
      startedAt: row.startedAt,
      encounterStatus,
      reportedCount,
      outpatientCaseId: row.outpatientCaseId,
      registrationId: row.registrationId,
      encounterId: row.encounterId,
      pendingItems,
    })
  }

  listActiveRuns(actor: ActorContext): CoronaryActiveRun[] {
    const seenDrafts = new Set<CoronarySelection['draftId']>()
    const runs: CoronaryActiveRun[] = []
    for (const row of this.repository.listByActor(actor, 'active')) {
      if (!this.matchesActorRoleScope(actor, row)) continue
      if (seenDrafts.has(row.selection.draftId)) continue
      const summary = this.#buildRunSummary(actor, row, true)
      if (summary.encounterStatus === 'completed') continue
      seenDrafts.add(row.selection.draftId)
      runs.push(summary)
    }
    return runs
  }

  listArchivedRuns(actor: ActorContext): CoronaryActiveRun[] {
    return this.repository.listByActor(actor, 'archived')
      .filter(row => this.matchesActorRoleScope(actor, row))
      .map(row => this.#buildRunSummary(actor, row, false))
  }

  select(
    actor: ActorContext,
    current: SyntheticCaseInstance,
    selection: CoronarySelection,
    options?: { readonly restart?: boolean | undefined; readonly confirmPending?: boolean | undefined },
  ): { previsitEntryPath?: string } | undefined {
    const { workspaceId, epoch, scenarioRunId } = actor
    const { caseId, activeBriefRevision } = current
    const existingRows = this.repository.listByActor(actor, 'active', selection.draftId)
      .filter(row => row.caseId !== caseId && this.matchesActorRoleScope(actor, row))

    const activeExisting: Array<{ row: ActorHandoffRunRow; summary: CoronaryActiveRun }> = []
    for (const row of existingRows) {
      const summary = this.#buildRunSummary(actor, row, true)
      if (summary.encounterStatus === 'completed') {
        this.repository.setStage(actor, row.caseId, 'finished')
        continue
      }
      activeExisting.push({ row, summary })
    }

    if (activeExisting.length > 0) {
      const primary = activeExisting[0]!
      if (options?.restart !== true) {
        throw new AuthoredCasePackError(
          'GOLDEN_CASE_ALREADY_ACTIVE',
          '该病例已有进行中的体验，请选择继续上次或重新开始',
          409,
          { activeRun: primary.summary },
        )
      }
      const pendingItems = activeExisting.flatMap(entry => entry.summary.pendingItems)
      if (pendingItems.length > 0 && options?.confirmPending !== true) {
        throw new AuthoredCasePackError(
          'GOLDEN_CASE_RESTART_CONFIRMATION_REQUIRED',
          '这次体验还有未完成事项，请确认后再重新开始',
          409,
          { activeRun: primary.summary, pendingItems },
        )
      }
      // Archive only this actor's existing active run(s) for the same draftId; never touch other cases or other actors.
      for (const entry of activeExisting) {
        this.repository.setStage(actor, entry.row.caseId, 'ended')
      }
    }

    if (!this.repository.insert(actor, caseId, selection)) return undefined
    if (selection.handoff !== 'automatic' || !activeBriefRevision) return undefined
    const previsitMode = selection.previsitMode ?? selection.participation
    const scope = { workspaceId, epoch, scenarioRunId }
    const context = this.identity.resolveSystemActor({
      ...scope, actorId: 'system:simulation-registrar', operation: 'synthetic-case.start-outpatient-visit',
      resource: 'synthetic-case', systemScope: { requestId: caseId },
    })
    const choices = this.outpatient.registrationCatalog(context)
    const departmentId = choices.departments.find(item => item.id === 'department-cardiology' || item.nameZh === '心血管内科')?.id
      ?? choices.departments[0]!.id
    const locationId = choices.locations.find(item => item.id === 'location-outpatient-cardiology-302')?.id
      ?? choices.locations[0]!.id
    const visit = this.visits.start({
      context, caseId, idempotencyKey: 'register-' + caseId, previsitMode,
      request: {
        activeBriefRevision, expectedCaseRevision: current.revision,
        departmentId, locationId,
        visitDate: choices.virtualDate, visitTypeId: 'visit-specialist-cad',
      },
    }).data
    const triageChiefComplaint = selection.draftId === 'chest-b'
      ? '间断活动后胸闷两周（仿真分诊，体征为合成测量值）'
      : '快走或上坡时胸闷三周（仿真分诊，体征为合成测量值）'
    this.outpatient.recordTriage({
      context: this.identity.resolveSystemActor({
        ...scope, actorId: 'system:simulation-triage', operation: 'encounter.record-triage',
        resource: 'encounter', systemScope: { requestId: visit.encounterId },
      }),
      encounterId: visit.encounterId, idempotencyKey: 'triage-' + caseId,
      expectedVersions: { [`Encounter/${visit.encounterId}`]: '1', [`Task/${visit.queueTaskId}`]: '1' },
      triage: {
        acuityCode: 'level-3', bloodPressure: { diastolicMmHg: 80, systolicMmHg: 122 },
        chiefComplaint: triageChiefComplaint,
        oxygenSaturationPct: 98, pulseBpm: 76, respirationBpm: 18, temperatureC: 36.7,
      },
    })
    this.repository.setStage(actor, caseId, 'doctor')
    if (previsitMode === 'human' && this.patientChannel && (actor.actorKind ?? 'human') === 'human') {
      try {
        const issued = this.patientChannel.issue(
          actor,
          { scopeKind: 'previsit', scopeId: visit.registrationId },
          'coronary-previsit-entry-' + caseId,
        )
        if (issued.entryPath) {
          return { previsitEntryPath: issued.entryPath }
        }
      } catch {
        // Actors without direct patient-channel issuance rights (e.g. administrator) omit previsitEntryPath.
      }
    }
    return undefined
  }

  canEnd(actor: ActorContext, caseId: string) {
    const visit = this.outpatient.resolveOutpatientSubjectSummary?.(actor, caseId)
    return !!visit && visit.status !== 'completed' && visit.encounterStatus !== 'completed' && !this.#pending(actor, caseId)
  }

  hasPendingTasks(actor: ActorContext) {
    return this.repository.terminalVisits(actor).some(caseId => this.#pending(actor, caseId))
  }

  #pending(actor: ActorContext, caseId: string) {
    if (!this.diagnostics || !this.billing || this.outpatient.hasPendingPrevisitRisk?.(actor, caseId)) return true
    if (this.diagnostics.queueRequests(actor, [caseId])
      .some(r => !['reported', 'acknowledged', 'cancelled'].includes(r.status))) return true
    const context = this.#cashier(actor, caseId)
    const bill = this.billing.billingCase({ context, caseId, page: 1, pageSize: 1 })
    return bill.charges.some(charge => ['ambiguous', 'pending', 'processing'].includes(charge.status))
  }

  #cashier({ workspaceId, epoch, scenarioRunId }: Pick<Handoff, 'workspaceId' | 'epoch' | 'scenarioRunId'>, caseId: string) {
    return this.identity.resolveSystemActor({
      workspaceId, epoch, scenarioRunId, actorId: 'system:simulation-cashier', operation: 'simulation.investigation-payment.preview',
      resource: 'charge', systemScope: { subjectKind: 'outpatient', subjectId: caseId },
    })
  }

  advance() {
    for (const run of this.repository.pending()) {
      if (!this.active(run)) continue
      let stage: Handoff['stage']
      try {
        stage = this.#next(run)
      } catch {
        stage = 'blocked'
      }
      if (run.stage !== stage) this.repository.update(run, stage)
    }
  }

  #next(run: Handoff): Handoff['stage'] {
    const { caseId, encounterId, patientId } = run
    const visit = this.outpatient.resolveOutpatientSubjectSummary?.(run, caseId)
    if (!visit || visit.encounterId !== encounterId || visit.patientId !== patientId) return 'blocked'
    if (visit.status === 'completed' || visit.encounterStatus === 'completed') return 'finished'
    if (this.outpatient.hasPendingPrevisitRisk?.(run, caseId)) return 'blocked'
    if (visit.status === 'awaiting-triage') return 'triage'
    if (visit.status === 'awaiting-doctor') return 'doctor'
    if (!this.billing || !this.diagnostics) return 'blocked'
    const context = this.#cashier(run, caseId)
    const requests = this.diagnostics.queueRequests(context, [caseId])
    if (requests.some(r => r.status === 'generation-failed')) return 'blocked'
    if (!requests.some(r => r.status === 'issued')) {
      return requests.some(r => r.status === 'accepted' || r.status === 'in-progress') ? 'diagnostics' : 'doctor'
    }
    const bill = this.billing.billingCase({ context, caseId, page: 1, pageSize: 100 })
    if (bill.encounterId !== encounterId || bill.patient.id !== patientId) return 'blocked'
    const charges = bill.charges.filter(c => c.requestId && requests.some(r => r.requestId === c.requestId && r.status === 'issued'))
    if (charges.some(c => c.status === 'ambiguous')) return 'unknown'
    if (charges.some(c => c.status === 'declined')) return 'declined'
    const charge = charges.find(c => c.status === 'billable')
    if (!charge) return 'diagnostics'
    if (run.mode === 'manual') return 'payment'
    if (run.stage === 'blocked' || run.stage === 'declined' || run.stage === 'unknown') return run.stage
    if (run.stage !== 'payment') return 'payment'
    const { chargeItemId, category } = charge
    if (category === 'registration' || category === 'medication') return 'blocked'
    const expectedVersions = { [`ChargeItem/${chargeItemId}`]: String(charge.chargeVersion) }
    const preview = this.billing.previewPayment({
      context, caseId, category, chargeItemId, expectedVersions,
      simulatorRule: 'success', idempotencyKey: 'simulation-preview-' + chargeItemId,
    }).data
    const result = this.billing.confirmPayment({
      context, expectedVersions, previewId: preview.previewId, commitToken: preview.commitToken,
      idempotencyKey: 'simulation-confirm-' + chargeItemId,
    }).data
    return result.outcome === 'ambiguous' ? 'unknown' : result.outcome === 'declined' ? 'declined' : 'diagnostics'
  }
}
