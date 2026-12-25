import { diagnosisSetGroupPayloadSchema } from '@clinmesh/contracts/clinical-proposal'
import {
  confirmDiagnosisResponseSchema,
  diagnosisDraftResponseSchema,
  type DiagnosisConfirmation,
  type DiagnosisDraftEntry,
} from '@clinmesh/contracts/his'
import { v7 as uuidv7 } from 'uuid'
import type { z } from 'zod'
import {
  provenanceAgents,
  type ActorContext,
  type CommandResponse,
  type CommandTransaction,
} from '../../../kernel/index.ts'
import {
  confirmedDiagnosisConditionSchema,
  encounterDiagnosisConditionReference,
  legacyDiagnosisReferenceFromComposition,
  storedDiagnosisDraftContentSchema,
  structuredClinicalDocumentFromComposition,
} from '../domain/outpatient-rules.ts'
import { WorkflowError } from '../domain/workflow-error.ts'
import type { OutpatientChangesetExecutionResult } from '../ports.ts'
import type { OutpatientWorkflowContext } from './outpatient-workflow-context.ts'

/**
 * Outpatient diagnosis drafting, confirmation, revision superseding,
 * and completed-case diagnosis projection use-cases.
 */
export class OutpatientDiagnosisService {
  readonly #context: OutpatientWorkflowContext

  #assertEvidence(context: ActorContext, visit: { case_id: string; patient_id: string }, entries: DiagnosisDraftEntry[]) {
    const references = entries.flatMap(entry => entry.evidence ?? [])
    if (!references.length) return
    const reports = this.#context.hasDiagnostics && references.some(ref => ref.kind === 'report')
      ? this.#context.diagnostics.visitReports(context, visit.case_id) : []
    const facts = references.some(ref => ref.kind === 'external')
      ? this.#context.factLedger?.buildInternalLedger(context, {
          kind: 'outpatient', id: visit.case_id, patientId: visit.patient_id,
        }, { asOf: this.#context.virtualTime(context) }).facts : []
    for (const ref of references) {
      if (ref.kind === 'external' && facts?.some(fact =>
        fact.factId === ref.factId && fact.institutionScope === 'external' && fact.clinicianVerification.verified
        && fact.provenance.reportedFact?.subjectId === visit.case_id
        && fact.provenance.recordId === 'DocumentReference/' + ref.documentId
        && fact.provenance.recordVersion === String(ref.version))) continue
      if (ref.kind === 'report' && reports.some(report =>
        report.reportId === ref.reportId && report.version === ref.version)) continue
      if (ref.kind === 'section') {
        const source = this.#context.documents.findSignedDocumentRevisionSourceByComposition(context, ref.compositionId)
        if (source?.case_id === visit.case_id && structuredClinicalDocumentFromComposition(
          this.#context.fhir.read(context, 'Composition', ref.compositionId),
        )?.[ref.field]?.trim()) continue
      }
      throw new WorkflowError('WORKFLOW_CONFLICT', '诊断依据不可用，请重新核对。')
    }
  }

  constructor(context: OutpatientWorkflowContext) {
    this.#context = context
  }

  saveDiagnosisDraft(input: {
    bypassChangesetOwnershipGuard?: boolean | undefined
    context: ActorContext
    encounterId: string
    entries: DiagnosisDraftEntry[]
    expectedDraftVersion: number
    expectedVersions: Record<string, string>
    idempotencyKey: string
  }): CommandResponse<z.infer<typeof diagnosisDraftResponseSchema.shape.data>> {
    return this.#context.commands.execute({
      authorize: () => {
        this.#context.assertRole(input.context, ['outpatient-doctor'])
        const outpatientCase = this.#context.caseByEncounter(input.context, input.encounterId)
        this.#context.assertCaseResponsibility(input.context, outpatientCase.case_id)
      },
      context: input.context,
      dataSchema: diagnosisDraftResponseSchema.shape.data,
      expectedVersions: input.expectedVersions,
      idempotencyKey: input.idempotencyKey,
      input: {
        encounterId: input.encounterId,
        entries: input.entries,
        expectedDraftVersion: input.expectedDraftVersion,
      },
      operation: 'encounter.save-diagnosis-draft',
    }, transaction => this.applySaveDiagnosisDraft(transaction, input))
  }

  applySaveDiagnosisDraft(_transaction: CommandTransaction, input: {
    bypassChangesetOwnershipGuard?: boolean | undefined
    context: ActorContext
    encounterId: string
    entries: DiagnosisDraftEntry[]
    expectedDraftVersion: number
    expectedVersions: Record<string, string>
    idempotencyKey: string
  }) {
    this.#context.assertRole(input.context, ['outpatient-doctor'])
    const outpatientCase = this.#context.caseByEncounter(input.context, input.encounterId)
    this.#context.assertCaseResponsibility(input.context, outpatientCase.case_id)
    this.#context.assertLegacyDraftWritable(
      input.context,
      outpatientCase.case_id,
      'diagnosis-set',
      'encounter.diagnosis.draft.set',
      input.bypassChangesetOwnershipGuard,
    )
    const encounter = this.#context.fhir.read(input.context, 'Encounter', input.encounterId)
    if (encounter.status !== 'in-progress' || outpatientCase.status === 'completed') {
      throw new WorkflowError('WORKFLOW_CONFLICT', 'The Encounter is not available for diagnosis editing')
    }
    this.#context.assertExpectedVersions(input.expectedVersions, [`Encounter/${input.encounterId}`])
    if (new Set(input.entries.map(entry => entry.catalogItemId)).size !== input.entries.length) {
      throw new WorkflowError('CATALOG_CONFLICT', 'The diagnosis draft contains a duplicate catalog item')
    }
    this.#assertEvidence(input.context, outpatientCase, input.entries)
    const resolvedEntries = input.entries.map(entry => (
      this.#context.resolvedDiagnosisSelection(input.context, entry)
    ))
    this.#context.assertNoLegacyDiagnosisOwner(input.context, outpatientCase.case_id)
    const current = this.#context.diagnoses.findDiagnosisState(input.context, outpatientCase.case_id)
    if ((current?.version ?? 0) !== input.expectedDraftVersion) {
      throw new WorkflowError('WORKFLOW_CONFLICT', 'The diagnosis draft version has changed')
    }
    const draft = JSON.stringify(storedDiagnosisDraftContentSchema.parse({ entries: resolvedEntries }))
    const nextVersion = input.expectedDraftVersion + 1
    const updatedAt = this.#context.virtualTime(input.context)
    if (current === undefined) {
      this.#context.diagnoses.insertDiagnosisState(input.context, {
        caseId: outpatientCase.case_id,
        version: nextVersion,
        status: 'draft',
        draftJson: draft,
        updatedBy: input.context.actorId,
        updatedAt,
      })
    } else {
      const changed = this.#context.diagnoses.updateDiagnosisStateOptimistic(input.context, {
        caseId: outpatientCase.case_id,
        currentVersion: input.expectedDraftVersion,
        status: 'draft',
        draftJson: draft,
        updatedBy: input.context.actorId,
        updatedAt,
      })
      if (!changed) {
        throw new WorkflowError('WORKFLOW_CONFLICT', 'The diagnosis draft version has changed')
      }
    }
    return {
      data: { draftVersion: nextVersion },
      effects: [{
        kind: current === undefined ? 'created' as const : 'updated' as const,
        reference: `DiagnosisDraft/${outpatientCase.case_id}`,
        versionId: String(nextVersion),
      }],
    }
  }

  confirmDiagnosis(input: {
    context: ActorContext
    draftingAgentActorIds?: readonly string[] | undefined
    encounterId: string
    expectedDraftVersion: number
    expectedVersions: Record<string, string>
    idempotencyKey: string
  }): CommandResponse<z.infer<typeof confirmDiagnosisResponseSchema.shape.data>> {
    return this.#context.commands.execute({
      authorize: () => {
        this.#context.assertRole(input.context, ['outpatient-doctor'])
        const outpatientCase = this.#context.caseByEncounter(input.context, input.encounterId)
        this.#context.assertCaseResponsibility(input.context, outpatientCase.case_id)
      },
      context: input.context,
      dataSchema: confirmDiagnosisResponseSchema.shape.data,
      expectedVersions: input.expectedVersions,
      idempotencyKey: input.idempotencyKey,
      input: {
        encounterId: input.encounterId,
        expectedDraftVersion: input.expectedDraftVersion,
      },
      operation: 'encounter.confirm-diagnosis',
    }, transaction => {
      const result = this.applyConfirmDiagnosis(transaction, input)
      return { data: result.data, effects: result.effects }
    })
  }

  applyConfirmDiagnosis(transaction: CommandTransaction, input: {
    context: ActorContext
    draftingAgentActorIds?: readonly string[] | undefined
    encounterId: string
    expectedDraftVersion: number
    expectedVersions: Record<string, string>
    idempotencyKey: string
  }) {
    this.#context.assertRole(input.context, ['outpatient-doctor'])
    if (input.context.practitionerRoleId === undefined) {
      throw new WorkflowError('ROLE_NOT_ALLOWED', 'A Practitioner Role is required to confirm diagnosis')
    }
    const outpatientCase = this.#context.caseByEncounter(input.context, input.encounterId)
    this.#context.assertCaseResponsibility(input.context, outpatientCase.case_id)
    const encounter = transaction.fhir.read(input.context, 'Encounter', input.encounterId)
    if (encounter.status !== 'in-progress' || outpatientCase.status === 'completed') {
      throw new WorkflowError('WORKFLOW_CONFLICT', 'The Encounter is not available for diagnosis confirmation')
    }
    this.#context.assertExpectedVersions(input.expectedVersions, [`Encounter/${input.encounterId}`])
    this.#context.assertNoLegacyDiagnosisOwner(input.context, outpatientCase.case_id)
    const state = this.#context.diagnoses.findDiagnosisState(input.context, outpatientCase.case_id)
    if (
      state?.status !== 'draft'
      || state.draft_json === null
      || state.version !== input.expectedDraftVersion
    ) {
      throw new WorkflowError('WORKFLOW_CONFLICT', 'The diagnosis draft version has changed')
    }
    const draft = storedDiagnosisDraftContentSchema.parse(JSON.parse(state.draft_json))
    if (draft.entries.filter(entry => entry.role === 'primary').length !== 1
      || draft.entries.some(entry => entry.role === 'primary' && entry.verificationStatus === 'refuted')) {
      throw new WorkflowError('DIAGNOSIS_PRIMARY_REQUIRED', 'Exactly one primary diagnosis is required')
    }
    this.#assertEvidence(input.context, outpatientCase, draft.entries)
    // The original ordinary-visit confirmation meant a definitive diagnosis.
    // Never infer it from an assistant draft, a specialist visit or a mixed-status set.
    const legacyConfirmation = !this.#context.requiresSameVisitReview(input.context, outpatientCase.case_id)
      && !input.draftingAgentActorIds?.length
      && draft.entries.every(entry => entry.verificationStatus === undefined)
    const resolvedEntries = draft.entries.map(entry => {
      const coding = entry.referenceConcept
        ?? this.#context.resolvedDiagnosisSelection(input.context, entry).referenceConcept
      if (coding === undefined) {
        throw new WorkflowError('CATALOG_CONFLICT', 'The diagnosis coding snapshot is unavailable')
      }
      const verificationStatus = entry.verificationStatus ?? (legacyConfirmation ? 'confirmed' : 'provisional')
      return { ...entry, coding, verificationStatus }
    })
    const previousConfirmation = this.#context.confirmedDiagnoses(input.context, outpatientCase.case_id)
    const revisionNumber = (previousConfirmation?.revisionNumber ?? 0) + 1
    const confirmedAt = this.#context.virtualTime(input.context)
    const supersededConditions = (previousConfirmation?.entries ?? []).map(entry => {
      const condition = transaction.fhir.read(input.context, 'Condition', entry.conditionId)
      const { clinicalStatus: _clinicalStatus, ...conditionWithoutClinicalStatus } = condition
      return transaction.fhir.update(input.context, {
        ...conditionWithoutClinicalStatus,
        verificationStatus: {
          coding: [{
            code: 'entered-in-error',
            system: 'http://terminology.hl7.org/CodeSystem/condition-ver-status',
          }],
        },
      }, entry.conditionVersion)
    })
    const confirmedEntries = resolvedEntries.map(entry => ({
      condition: transaction.fhir.create(input.context, {
        resourceType: 'Condition',
        id: uuidv7(),
        category: [{
          coding: [{
            code: 'encounter-diagnosis',
            display: 'Encounter Diagnosis',
            system: 'http://terminology.hl7.org/CodeSystem/condition-category',
          }],
        }],
        clinicalStatus: {
          coding: [{
            code: entry.verificationStatus === 'refuted' ? 'inactive' : 'active',
            system: 'http://terminology.hl7.org/CodeSystem/condition-clinical',
          }],
        },
        verificationStatus: {
          coding: [{
            code: entry.verificationStatus,
            system: 'http://terminology.hl7.org/CodeSystem/condition-ver-status',
          }],
        },
        code: {
          coding: [{
            code: entry.coding.code,
            display: entry.coding.display,
            system: entry.coding.system,
          }],
          text: entry.coding.display,
        },
        subject: { reference: `Patient/${outpatientCase.patient_id}` },
        encounter: { reference: `Encounter/${input.encounterId}` },
        recordedDate: confirmedAt,
        recorder: { reference: `PractitionerRole/${input.context.practitionerRoleId}` },
        ...(entry.note === undefined ? {} : { note: [{ text: entry.note }] }),
      }),
      entry,
    }))
    const supersededConditionReferences = new Set(
      (previousConfirmation?.entries ?? []).map(entry => `Condition/${entry.conditionId}`),
    )
    const currentEncounterDiagnoses = Array.isArray(encounter.diagnosis)
      ? encounter.diagnosis.filter(diagnosis => (
          !supersededConditionReferences.has(encounterDiagnosisConditionReference(diagnosis) ?? '')
        ))
      : []
    const updatedEncounter = transaction.fhir.update(input.context, {
      ...encounter,
      diagnosis: [
        ...currentEncounterDiagnoses,
        ...confirmedEntries.map(({ condition, entry }) => ({
          condition: [{ reference: { reference: `Condition/${condition.id}` } }],
          use: [{
            coding: [{
              code: entry.role,
              display: entry.role === 'primary' ? 'Primary diagnosis' : 'Secondary diagnosis',
              system: 'https://caizongyuan.github.io/clinmesh/fhir/CodeSystem/encounter-diagnosis-role',
            }],
          }],
        })),
      ],
    }, encounter.meta?.versionId ?? '1')
    const provenanceId = uuidv7()
    const provenance = transaction.fhir.createImmutable(input.context, {
      resourceType: 'Provenance',
      id: provenanceId,
      target: [
        ...supersededConditions.map(condition => ({ reference: `Condition/${condition.id}` })),
        ...confirmedEntries.map(({ condition }) => ({ reference: `Condition/${condition.id}` })),
        { reference: `Encounter/${input.encounterId}` },
      ],
      recorded: confirmedAt,
      activity: {
        text: previousConfirmation === undefined
          ? 'Encounter diagnosis confirmation'
          : 'Encounter diagnosis revision',
      },
      agent: provenanceAgents(input.context, 'Diagnosis confirmer', {
        draftingAgentActorIds: input.draftingAgentActorIds,
      }),
    })
    const confirmationId = uuidv7()
    this.#context.diagnoses.insertConfirmation(input.context, {
      confirmationId,
      caseId: outpatientCase.case_id,
      revisionNumber,
      supersedesConfirmationId: previousConfirmation?.id ?? null,
      provenanceId,
      confirmedByActorId: input.context.actorId,
      confirmedByPractitionerRoleId: input.context.practitionerRoleId,
      confirmedAt,
    })
    confirmedEntries.forEach(({ condition, entry }, index) => {
      this.#context.diagnoses.insertDiagnosisEntry(input.context, {
        confirmationId,
        ordinal: index + 1,
        conditionId: condition.id,
        catalogItemId: entry.catalogItemId,
        codingSnapshotJson: JSON.stringify({ ...entry.coding, evidence: entry.evidence, verificationStatus: entry.verificationStatus }),
        role: entry.role,
      })
    })
    const diagnosisVersion = state.version + 1
    const changed = this.#context.diagnoses.updateDiagnosisStateConfirmOptimistic(input.context, {
      caseId: outpatientCase.case_id,
      currentVersion: state.version,
      updatedBy: input.context.actorId,
      updatedAt: confirmedAt,
    })
    if (!changed) {
      throw new WorkflowError('WORKFLOW_CONFLICT', 'The diagnosis draft version has changed')
    }
    const packEffects = this.#context.packSelection?.factsChanged(input.context, { kind: 'outpatient', id: outpatientCase.case_id, patientId: outpatientCase.patient_id }) ?? []
    const confirmation: DiagnosisConfirmation = {
      confirmedAt,
      confirmedByDisplay: this.#context.resolvePractitionerRoleDisplayName(input.context, input.context.practitionerRoleId)
        ?? input.context.practitionerRoleId,
      entries: confirmedEntries.map(({ condition, entry }) => ({
        catalogItemId: entry.catalogItemId,
        code: entry.coding.code,
        conditionId: condition.id,
        conditionVersion: condition.meta?.versionId ?? '1',
        display: entry.coding.display,
        ...(entry.note === undefined ? {} : { note: entry.note }),
        role: entry.role,
        evidence: entry.evidence,
        verificationStatus: entry.verificationStatus,
        system: entry.coding.system,
      })),
      id: confirmationId,
      provenanceId,
      revisionNumber,
      ...(previousConfirmation === undefined ? {} : { supersedesConfirmationId: previousConfirmation.id }),
    }
    transaction.onCommit(() => {
      this.#context.emitClinicalEvent({
        kind: 'diagnosis-revised',
        context: input.context,
        caseId: outpatientCase.case_id,
        encounterId: input.encounterId,
      })
    })
    return {
      data: {
        confirmation,
        diagnosisVersion,
        encounterId: input.encounterId,
        encounterVersion: updatedEncounter.meta?.versionId ?? '2',
      },
      effects: [
        ...packEffects,
        ...supersededConditions.map(condition => ({
          kind: 'updated' as const,
          reference: `Condition/${condition.id}`,
          versionId: condition.meta?.versionId ?? '2',
        })),
        ...confirmedEntries.map(({ condition }) => ({
          kind: 'created' as const,
          reference: `Condition/${condition.id}`,
          versionId: condition.meta?.versionId ?? '1',
        })),
        {
          kind: 'updated' as const,
          reference: `Encounter/${input.encounterId}`,
          versionId: updatedEncounter.meta?.versionId ?? '2',
        },
        {
          kind: 'created' as const,
          reference: `Provenance/${provenance.id}`,
          versionId: provenance.meta?.versionId ?? '1',
        },
        {
          kind: 'created' as const,
          reference: `DiagnosisConfirmation/${confirmationId}`,
          versionId: '1',
        },
        {
          kind: 'updated' as const,
          reference: `DiagnosisDraft/${outpatientCase.case_id}`,
          versionId: String(diagnosisVersion),
        },
      ],
    }
  }

  executeChangesetDiagnosisSetGroup(input: {
    readonly context: ActorContext
    readonly caseId: string
    readonly payload: Record<string, unknown>
    readonly expectedVersions: Readonly<Record<string, string>>
    readonly idempotencyKey: string
    readonly draftingAgentActorIds?: readonly string[] | undefined
  }): OutpatientChangesetExecutionResult {
    const outpatientCase = this.#context.cases.findCaseById(input.context, input.caseId)
    if (outpatientCase === undefined) {
      throw new WorkflowError('WORKFLOW_CONFLICT', 'The outpatient case was not found')
    }
    const encounterRef = `Encounter/${outpatientCase.encounter_id}`
    const encounterVersion = input.expectedVersions[encounterRef]
    if (encounterVersion === undefined) {
      throw new WorkflowError('WORKFLOW_CONFLICT', `Expected versions must include ${encounterRef}`)
    }
    const parsed = diagnosisSetGroupPayloadSchema.parse(input.payload)
    if (parsed.items.length === 0) {
      throw new WorkflowError('DIAGNOSIS_PRIMARY_REQUIRED', '诊断组缺少可确认的诊断条目')
    }
    const entries: DiagnosisDraftEntry[] = parsed.items.map(item => ({
      catalogItemId: item.catalogItemId,
      role: item.role,
      evidence: item.evidence,
      verificationStatus: item.verificationStatus,
      ...(item.note === undefined ? {} : { note: item.note }),
    }))
    const currentDraftVersion = this.#context.diagnoses.findDiagnosisState(
      input.context,
      outpatientCase.case_id,
    )?.version ?? 0
    const draftResult = this.saveDiagnosisDraft({
      bypassChangesetOwnershipGuard: true,
      context: input.context,
      encounterId: outpatientCase.encounter_id,
      entries,
      expectedDraftVersion: currentDraftVersion,
      expectedVersions: { [encounterRef]: encounterVersion },
      idempotencyKey: `${input.idempotencyKey}:draft`,
    })
    const confirmResult = this.confirmDiagnosis({
      context: input.context,
      draftingAgentActorIds: input.draftingAgentActorIds,
      encounterId: outpatientCase.encounter_id,
      expectedDraftVersion: draftResult.data.draftVersion,
      expectedVersions: { [encounterRef]: encounterVersion },
      idempotencyKey: input.idempotencyKey,
    })
    return {
      catalogOperationId: 'encounter.diagnosis.confirm',
      commandOperation: 'encounter.confirm-diagnosis',
      data: {
        ...(confirmResult.data as Record<string, unknown>),
        provenanceId: confirmResult.data.confirmation.provenanceId,
      },
      effects: [...draftResult.effects, ...confirmResult.effects],
      warnings: [...draftResult.warnings, ...confirmResult.warnings],
      updatedVersions: {
        [encounterRef]: confirmResult.data.encounterVersion,
      },
    }
  }

  completedCaseDiagnosis(context: ActorContext, caseId: string) {
    const confirmation = this.#context.confirmedDiagnoses(context, caseId)
    if (confirmation !== undefined) return confirmation
    const rows = [...this.#context.documents.listSignedDocumentsForCase(context, caseId)].reverse()
    for (const row of rows) {
      const conditionReference = legacyDiagnosisReferenceFromComposition(
        this.#context.fhir.read(context, 'Composition', row.composition_id),
      )
      if (conditionReference === undefined) continue
      const conditionId = conditionReference.slice('Condition/'.length)
      const resource = this.#context.fhir.read(context, 'Condition', conditionId)
      const condition = confirmedDiagnosisConditionSchema.parse(resource)
      const coding = condition.code.coding[0]
      if (coding === undefined) continue
      const catalogItemId = this.#context.catalog.findDiagnosisItemIdByCode(context, coding.system, coding.code)
      const note = condition.note?.[0]?.text
      return {
        confirmedAt: row.signed_at,
        entries: [{
          ...(catalogItemId === undefined ? {} : { catalogItemId }),
          code: coding.code,
          conditionId,
          conditionVersion: resource.meta?.versionId ?? '1',
          display: coding.display,
          ...(note === undefined ? {} : { note }),
          role: 'primary' as const,
          verificationStatus: condition.verificationStatus.coding[0]!.code,
          system: coding.system,
        }],
        id: `legacy-${row.document_id}`,
        provenanceId: row.provenance_id,
      }
    }
    return undefined
  }
}
