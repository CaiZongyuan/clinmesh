import { createHash } from 'node:crypto'
import { v7 as uuidv7 } from 'uuid'
import { z } from 'zod'
import { subjectPackBindingSchema, type SubjectPackBinding } from '@clinmesh/contracts/patient-pack-binding'
import type { ActorContext, WorkspaceRepository } from '../../../kernel/index.ts'
import type { DiseasePackDeclarationContext, PackRecallCue, PackVisit } from '../ports.ts'
import { DiseasePackRuntimeError } from '../domain/errors.ts'
import type { PackSelection } from './pack-selection.ts'

const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const patientReference = z.object({ subject: z.object({ reference: z.string().regex(/^Patient\/[^/]+$/) }) })
type Scope = DiseasePackDeclarationContext
const cueSchema = z.strictObject({
  kind: z.enum(['candidate-preload', 'launch-intent', 'phenotype']), sourceId: z.string().trim().min(1).max(128),
  version: z.string().regex(/^[1-9]\d{0,127}$/), conceptCodes: z.array(z.string().trim().min(1).max(128)).min(1).max(64),
})

export class PackReview {
  private readonly pending = new Map<string, () => void>()
  private closed = false
  private unsubscribe?: () => void

  constructor(readonly selection: PackSelection, readonly workspaces: WorkspaceRepository,
    readonly verificationPatient: (scope: Scope, id: string) => string | undefined,
    readonly actor: (scope: Scope, scenarioRunId: string) => ActorContext | undefined,
    readonly beforeCommit?: (taskKey: string) => Promise<void>) {}

  private visits(scope: Scope, patientId?: string) {
    const { outpatient, inpatient } = this.selection.bindings.options
    return [...(outpatient()?.listOpenVisits?.(scope, patientId) ?? []), ...(inpatient()?.listOpenVisits?.(scope, patientId) ?? [])]
  }

  start() {
    const { commands, fhir, repository } = this.selection.bindings.options
    this.unsubscribe = commands.subscribe((context, effects) => {
      const patients = new Set<string>()
      for (const effect of effects) {
        const [type, id] = effect.reference.split('/')
        if (!id || !type) continue
        if (type === 'ClinicalFactVerification' || type === 'PatientPackBinding') {
          const patientId = type === 'PatientPackBinding'
            ? repository.findEnrollmentPatient(context, id)
            : this.verificationPatient(context, id)
          if (patientId) patients.add(patientId)
          continue
        }
        if (type === 'BedsideQuestionnaire') {
          const [kind, subjectId] = id.split(':')
          if (!subjectId || (kind !== 'outpatient' && kind !== 'inpatient')) continue
          const { outpatient, inpatient } = this.selection.bindings.options
          const subject = kind === 'outpatient' ? outpatient()?.resolveOutpatientSubject(context, subjectId) : inpatient()?.resolveInpatientSubject(context, subjectId)
          if (subject) patients.add(subject.patientId)
          continue
        }
        if (!['Encounter', 'Condition', 'Procedure', 'Observation', 'DiagnosticReport', 'MedicationRequest', 'MedicationAdministration', 'ServiceRequest'].includes(type)) continue
        const resource = patientReference.safeParse(fhir.tryRead(context, type, id))
        if (resource.success) patients.add(resource.data.subject.reference.slice(8))
      }
      for (const patientId of patients) this.schedule(context, patientId)
    })
    for (const scope of this.workspaces.listActiveWorkspaceEpochs()) {
      for (const visit of this.visits(scope)) this.run(scope, visit)
    }
  }

  schedule(scope: Scope, patientId: string) {
    for (const visit of this.visits(scope, patientId)) {
      const key = hash([scope.workspaceId, scope.epoch, visit])
      if (this.pending.has(key)) continue
      this.pending.set(key, () => this.run(scope, visit))
      queueMicrotask(() => {
        const task = this.pending.get(key)
        this.pending.delete(key)
        task?.()
      })
    }
  }

  close() {
    this.closed = true
    this.unsubscribe?.()
    this.pending.clear()
  }

  private cues(scope: Scope, visit: PackVisit) {
    const key = `clinical-evidence.pack-cues.v1/${hash([scope.workspaceId, scope.epoch, visit.kind, visit.id, visit.patientId])}`
    const stored = this.workspaces.readRuntimeMetadata(key)
    return { key, inputs: stored ? z.array(cueSchema).parse(JSON.parse(stored) as unknown) : [] }
  }

  private snapshot(scope: Scope, visit: PackVisit) {
    const run = this.workspaces.getActiveScenarioRunId(scope.workspaceId, scope.epoch)
    if (!run || !this.visits(scope, visit.patientId).some(row => row.id === visit.id && row.kind === visit.kind)) return
    const context = this.actor(scope, run)
    // Keep durable inputs for the next fact change or startup scan in this workspace.
    if (!context) return
    const { bindings, packs } = this.selection
    const resolved = packs.selectionScope(context, visit)
    if (resolved.patientId !== visit.patientId) return
    const key = { subjectKind: visit.kind, subjectId: visit.id, patientId: visit.patientId }
    const rows = bindings.listLocked(context, key, visit.patientId)
    const enrollments = bindings.listEnrollments(context, visit.patientId)
    const now = new Date(bindings.options.now(context)).toISOString()
    const ledger = bindings.options.factLedger.buildInternalLedger(context, visit, { asOf: now })
    const enabled = packs.listEnabledEffectivePacks(context, resolved.scope)
    const versions = enabled.map(pack => [pack.pack.manifest.id, pack.pack.manifest.version, pack.contentHash, pack.hospitalOverlay,
      packs.resolvePackVocabularyForContext(context, pack)])
    const triage = 'triage' in resolved.resolved ? resolved.resolved.triage : undefined
    const cues = this.cues(scope, visit).inputs
    const fingerprint = hash([scope.workspaceId, scope.epoch, run, key, resolved.scope, triage, cues, ledger.facts, ledger.trace.mappingVersion, versions,
      enrollments.map(row => [row.bindingId, row.revision])])
    return { context, key, rows, enrollments, now, ledger, scope: resolved.scope, triage, fingerprint, enabled, cues }
  }

  suggest(context: ActorContext, visit: PackVisit, cue: PackRecallCue) {
    this.workspaces.assertActive(context, context.scenarioRunId)
    if (!this.visits(context, visit.patientId).some(item => item.kind === visit.kind && item.id === visit.id)) {
      throw new DiseasePackRuntimeError('PACK_BINDING_SUBJECT_MISMATCH', '线索与当前患者就诊不匹配', 422)
    }
    const input = cueSchema.parse(cue)
    const accepted = this.selection.bindings.options.repository.database.driver.transaction(() => {
      const { key, inputs } = this.cues(context, visit)
      const current = inputs.find(item => item.kind === input.kind && item.sourceId === input.sourceId)
      if (current && BigInt(current.version) >= BigInt(input.version)) return false
      this.workspaces.writeRuntimeMetadata(key, JSON.stringify([...inputs.filter(item => item !== current), input]))
      return true
    }).immediate()
    if (accepted) this.run(context, visit)
  }

  private run(scope: Scope, visit: PackVisit) {
    const snapshot = this.snapshot(scope, visit)
    if (!snapshot) return
    const { context, key, enrollments, now, ledger, triage, fingerprint } = snapshot
    const { bindings, packs } = this.selection
    const desired = new Map<string, SubjectPackBinding['evidence']>()
    for (const cue of [undefined, ...snapshot.cues]) {
      const candidates = bindings.options.declarations().findTriggerCandidates({ context, scope: snapshot.scope, ledger,
        ...(cue ? { conceptCodes: cue.conceptCodes } : triage ? { chiefComplaintText: triage.chiefComplaint } : {}) })
      for (const candidate of candidates) {
        if (enrollments.some(row => row.packId === candidate.packId && row.status === 'exited')) continue
        if (candidate.evaluation.status === 'inapplicable' && !snapshot.rows.some(row => row.packId === candidate.packId && row.sourceKind === 'trigger-suggestion')) continue
        if (cue && !candidate.basis.some(item => item.kind === 'concept-code' && cue.conceptCodes.includes(item.inputCode))) continue
        const basis = cue ? { sourceReference: `${cue.kind}/${cue.sourceId}`, sourceVersion: cue.version, reason: '受信候选线索，待医生确认' }
          : triage && candidate.basis.some(item => item.kind === 'chief-complaint')
          ? { sourceReference: `Triage/${triage.id}`, sourceVersion: String(triage.version), reason: '分诊主诉匹配，待医生确认' }
          : { sourceReference: `Ledger/${visit.id}`, sourceVersion: hash(candidate.basis), reason: '临床事实匹配，待医生确认' }
        desired.set(candidate.packId, [...(desired.get(candidate.packId) ?? []), { kind: 'trigger-suggestion', candidate, ...basis }])
      }
    }
    if (!desired.size && !snapshot.rows.length && !enrollments.length) return
    const repository = bindings.options.repository
    const commit = repository.database.driver.transaction(() => {
      const latest = this.snapshot(scope, visit)
      if (latest?.fingerprint !== fingerprint) return
      const { rows } = latest
      for (const enrollment of enrollments) {
        if (enrollment.status !== 'active' || desired.has(enrollment.packId)) continue
        const effective = latest.enabled.find(item => item.pack.manifest.id === enrollment.packId)
        const departments = effective?.pack.manifest.applicability?.departmentCodes
        if (!effective || (departments?.length && !departments.includes(latest.scope.departmentCode))) continue
        const { packId, bindingId: enrollmentId } = enrollment
        const packVersion = effective.pack.manifest.version
        desired.set(packId, [{ kind: 'trigger-suggestion', sourceReference: `PatientPackBinding/${enrollmentId}`, sourceVersion: String(enrollment.revision),
          reason: '已有长期入组，待本次确认', candidate: { enrollmentId, patientId: visit.patientId, packId, version: packVersion, contentHash: effective.contentHash } }])
      }
      for (const row of rows) {
        if (row.sourceKind === 'trigger-suggestion' && !desired.has(row.packId)) repository.withdrawSuggestion(context, row)
      }
      for (const [packId, evidence] of desired) {
        const prior = rows.find(row => row.packId === packId)
        const first = evidence[0]
        if (first?.kind !== 'trigger-suggestion' || (prior && (prior.sourceKind !== 'trigger-suggestion' || prior.packVersion !== first.candidate.version))) continue
        const binding = subjectPackBindingSchema.parse({
          ...key, bindingId: prior?.bindingId ?? uuidv7(), bindingKind: 'subject', status: 'suggested', sourceKind: first.kind, packId,
          packVersion: first.candidate.version, decisionChoices: {}, evidence, revision: (prior?.revision ?? 0) + 1,
          createdByActorId: prior?.createdByActorId ?? context.actorId, updatedByActorId: context.actorId, createdAt: prior?.createdAt ?? now, updatedAt: now,
        })
        const reason = 'enrollmentId' in first.candidate ? packs.reviewStage(context, visit, binding, ledger)
          : first.candidate.evaluation.status === 'inapplicable' ? 'inapplicable' : undefined
        if (reason) binding.review = { reason, sourceReference: `Ledger/${visit.id}`, sourceVersion: hash(ledger.facts) }
        const signature = (row: SubjectPackBinding) => JSON.stringify([row.evidence, row.review], (name, value: unknown) => name === 'evaluatedAsOf' ? undefined : value)
        if (!prior || signature(binding) !== signature(prior)) repository.saveSubject(context, binding)
      }
      for (const row of rows) {
        if (row.status !== 'adopted' || !snapshot.rows.some(prior => prior.bindingId === row.bindingId && prior.revision === row.revision)) continue
        const stageReview = packs.reviewStage(context, visit, row, ledger)
        const invalid = row.evidence.some(item => (item.kind === 'confirmed-diagnosis' || item.kind === 'performed-procedure')
          && !this.selection.clinicalEvidenceCurrent(context, visit, ledger, item))
        const reason = stageReview ?? (invalid ? 'source-invalid' : undefined)
        if (row.review?.reason === 'hospital-revoked' || row.review?.reason === 'hospital-expired') continue
        const review: SubjectPackBinding['review'] = reason ? { reason, sourceReference: `Ledger/${visit.id}`, sourceVersion: hash(ledger.facts) } : undefined
        if (row.review?.reason !== review?.reason || row.review?.sourceVersion !== review?.sourceVersion) {
          repository.saveSubject(context, { ...row, revision: row.revision + 1, updatedAt: now, updatedByActorId: context.actorId, review })
        }
      }
    }).immediate
    if (!this.beforeCommit) return commit()
    void this.beforeCommit(hash([fingerprint, snapshot.rows.map(row => [row.bindingId, row.revision])])).then(() => {
      if (!this.closed) commit()
    })
  }
}
