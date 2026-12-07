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
} from '../domain/outpatient-rules.ts'
import { WorkflowError } from '../domain/workflow-error.ts'
import {
  OUTPATIENT_DIAGNOSIS_CONFIRMED_EVENT,
  type OutpatientDiagnosisConfirmedPayload,
} from '../ports.ts'
import type { OutpatientWorkflowContext } from './outpatient-workflow-context.ts'

/**
 * Outpatient diagnosis drafting, confirmation, revision superseding,
 * and completed-case diagnosis projection use-cases.
 */
export class OutpatientDiagnosisService {
  readonly #context: OutpatientWorkflowContext

  constructor(context: OutpatientWorkflowContext) {
    this.#context = context
  }

  saveDiagnosisDraft(input: {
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
    const encounter = this.#context.fhir.read(input.context, 'Encounter', input.encounterId)
    if (encounter.status !== 'in-progress' || outpatientCase.status === 'completed') {
      throw new WorkflowError('WORKFLOW_CONFLICT', 'The Encounter is not available for diagnosis editing')
    }
    this.#context.assertExpectedVersions(input.expectedVersions, [`Encounter/${input.encounterId}`])
    if (new Set(input.entries.map(entry => entry.catalogItemId)).size !== input.entries.length) {
      throw new WorkflowError('CATALOG_CONFLICT', 'The diagnosis draft contains a duplicate catalog item')
    }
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
    encounterId: string
    expectedDraftVersion: number
    expectedVersions: Record<string, string>
    idempotencyKey: string
  }): CommandResponse<z.infer<typeof confirmDiagnosisResponseSchema.shape.data>> {
    let eventPayload: OutpatientDiagnosisConfirmedPayload | undefined
    const response = this.#context.commands.execute({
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
      eventPayload = result.eventPayload
      return { data: result.data, effects: result.effects }
    })
    if (eventPayload !== undefined) {
      this.#context.events.publish(OUTPATIENT_DIAGNOSIS_CONFIRMED_EVENT, eventPayload, input.context)
    }
    return response
  }

  applyConfirmDiagnosis(transaction: CommandTransaction, input: {
    context: ActorContext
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
    if (draft.entries.filter(entry => entry.role === 'primary').length !== 1) {
      throw new WorkflowError('DIAGNOSIS_PRIMARY_REQUIRED', 'Exactly one primary diagnosis is required')
    }
    const resolvedEntries = draft.entries.map(entry => {
      const coding = entry.referenceConcept
        ?? this.#context.resolvedDiagnosisSelection(input.context, entry).referenceConcept
      if (coding === undefined) {
        throw new WorkflowError('CATALOG_CONFLICT', 'The diagnosis coding snapshot is unavailable')
      }
      return { ...entry, coding }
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
            code: 'active',
            system: 'http://terminology.hl7.org/CodeSystem/condition-clinical',
          }],
        },
        verificationStatus: {
          coding: [{
            code: 'confirmed',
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
      agent: provenanceAgents(input.context, 'Diagnosis confirmer'),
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
        codingSnapshotJson: JSON.stringify(entry.coding),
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
    const confirmation: DiagnosisConfirmation = {
      confirmedAt,
      entries: confirmedEntries.map(({ condition, entry }) => ({
        catalogItemId: entry.catalogItemId,
        code: entry.coding.code,
        conditionId: condition.id,
        conditionVersion: condition.meta?.versionId ?? '1',
        display: entry.coding.display,
        ...(entry.note === undefined ? {} : { note: entry.note }),
        role: entry.role,
        system: entry.coding.system,
      })),
      id: confirmationId,
      provenanceId,
      revisionNumber,
      ...(previousConfirmation === undefined ? {} : { supersedesConfirmationId: previousConfirmation.id }),
    }
    const primary = confirmation.entries.find(entry => entry.role === 'primary')!
    const eventPayload: OutpatientDiagnosisConfirmedPayload = {
      caseId: outpatientCase.case_id,
      encounterId: input.encounterId,
      confirmationId,
      revisionNumber,
      primaryDiagnosisCode: primary.code,
      entryCount: confirmation.entries.length,
    }
    return {
      data: {
        confirmation,
        diagnosisVersion,
        encounterId: input.encounterId,
        encounterVersion: updatedEncounter.meta?.versionId ?? '2',
      },
      effects: [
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
      eventPayload,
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
          system: coding.system,
        }],
        id: `legacy-${row.document_id}`,
        provenanceId: row.provenance_id,
      }
    }
    return undefined
  }
}
