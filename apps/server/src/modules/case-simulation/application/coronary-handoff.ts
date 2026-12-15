import { HandoffRepository, type Handoff } from '../infra/handoff-repository.ts'
import type { BillingPort } from '../../billing/ports.ts'
import type { DiagnosticsPort } from '../../diagnostics/ports.ts'
import type { CoronarySelection } from '@clinmesh/contracts/inpatient-pci-data'
import type { SyntheticCaseInstance } from '@clinmesh/contracts/scenario'
import type { ActorContext, ClinMeshDatabase } from '../../../kernel/index.ts'
import type { IdentityPort, PatientChannelPort } from '../../identity/ports.ts'
import type { OutpatientPort } from '../../outpatient/ports.ts'
import type { SyntheticCaseVisitService } from './synthetic-case-visit-service.ts'

export class CoronaryHandoff {
  readonly repository: HandoffRepository
  constructor(
    db: ClinMeshDatabase,
    readonly identity: IdentityPort,
    readonly visits: SyntheticCaseVisitService,
    readonly outpatient: OutpatientPort,
    readonly billing: BillingPort | undefined, readonly diagnostics: DiagnosticsPort | undefined,
    readonly active: (scope: Handoff) => boolean,
    readonly patientChannel?: PatientChannelPort | undefined,
  ) { this.repository = new HandoffRepository(db) }

  select(actor: ActorContext, current: SyntheticCaseInstance, selection: CoronarySelection): { previsitEntryPath?: string } | undefined {
    const { workspaceId, epoch, scenarioRunId } = actor
    const { caseId, activeBriefRevision } = current
    if (!this.repository.insert(actor, caseId, selection)) return undefined
    // Archive superseded materialized same-Epoch runs started by the same actor so restarting never stacks duplicate patients in active queues.
    for (const previous of this.repository.listSupersededCandidateCases(actor, caseId)) {
      if (previous.outpatientCaseId && this.canEnd(actor, previous.outpatientCaseId)) {
        this.repository.setStage(actor, previous.caseId, 'ended')
      }
    }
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
