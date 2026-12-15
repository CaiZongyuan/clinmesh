import {
  createPatientResponseSchema,
  registrationResponseSchema,
  registrationStatusSchema,
  type PatientSummary,
} from '@clinmesh/contracts/his'
import {
  patientPersonaRevisionContentSchema,
  syntheticPatientProfileSchema,
  type PatientPersonaRevision,
  type PatientPersonaRevisionContent,
  type SyntheticCaseInstance,
  type SyntheticPatientProfile,
} from '@clinmesh/contracts/scenario'
import { v7 as uuidv7 } from 'uuid'
import { z } from 'zod'
import type { ActorContext, CommandEffect, CommandResponse, CommandTransaction } from '../../../kernel/index.ts'
import {
  classifyPayerTypeFromInsuranceDisplay,
  isRegistrationLocation,
  patientPayerTypeExtensionUrl,
  patientSummary,
} from '../domain/outpatient-rules.ts'
import { WorkflowError } from '../domain/workflow-error.ts'
import {
  OUTPATIENT_REGISTRATION_CREATED_EVENT,
  type OutpatientRegistrationCreatedPayload,
} from '../ports.ts'
import type { OutpatientCaseSourceService } from './outpatient-case-source-service.ts'
import type { OutpatientWorkflowContext } from './outpatient-workflow-context.ts'
import type { PrevisitService } from './previsit-service.ts'

const startSyntheticCaseResultSchema = z.object({
  encounterId: z.string().min(1),
  outpatientCaseId: z.string().min(1),
  patientId: z.string().min(1),
  queueTaskId: z.string().min(1),
  registrationId: z.string().min(1),
  status: z.literal('awaiting-triage'),
  syntheticCaseId: z.string().min(1),
}).strict()

export interface OutpatientRegistrationServiceOptions {
  readonly context: OutpatientWorkflowContext
  readonly caseSources: OutpatientCaseSourceService
  readonly previsit?: PrevisitService | undefined
  readonly onPersonaOpeningTurn?: (
    context: ActorContext,
    caseId: string,
    persona: { content: PatientPersonaRevisionContent; revision: number },
  ) => void
}

/**
 * Outpatient registration, synthetic patient creation/search, registration queue,
 * and synthetic case materialization / replay use-cases.
 */
export class OutpatientRegistrationService {
  readonly #context: OutpatientWorkflowContext
  readonly #caseSources: OutpatientCaseSourceService
  readonly #previsit: PrevisitService | undefined
  readonly #onPersonaOpeningTurn: OutpatientRegistrationServiceOptions['onPersonaOpeningTurn']

  constructor(options: OutpatientRegistrationServiceOptions) {
    this.#context = options.context
    this.#caseSources = options.caseSources
    this.#previsit = options.previsit
    this.#onPersonaOpeningTurn = options.onPersonaOpeningTurn
  }

  registrationCatalog(context: ActorContext) {
    this.#context.assertRole(context, ['administrator', 'registrar'])
    const rows = this.#context.catalog.listActiveRegistrationItems(context)
    const virtualTime = this.#context.virtualTime(context)
    const locations = this.#context.fhir.search(
      context,
      'Location',
      new URLSearchParams({ _count: '100' }),
    ).resources.filter(location => isRegistrationLocation(location))
    return {
      departments: rows.filter(row => row.kind === 'department').map(row => ({
        id: row.item_id,
        nameEn: row.name_en,
        nameZh: row.name_zh,
        version: row.version,
      })),
      locations: locations.map(location => ({
        id: location.id,
        nameEn: Array.isArray(location.alias) && typeof location.alias[0] === 'string'
          ? location.alias[0]
          : String(location.name ?? ''),
        nameZh: String(location.name ?? ''),
        version: Number(location.meta?.versionId ?? '1'),
      })),
      virtualDate: virtualTime.slice(0, 10),
      visitTypes: rows.filter(row => row.kind === 'visit-type').map(row => ({
        id: row.item_id,
        nameEn: row.name_en,
        nameZh: row.name_zh,
        priceFen: row.price_fen,
        version: row.version,
      })),
    }
  }

  registrationQueue(context: ActorContext, pageSize: number, page = 1) {
    this.#context.assertRole(context, ['registrar'])
    const { total, rows } = this.#context.cases.listRegistrationQueuePage(context, page, pageSize)
    const patients = this.#context.fhir.readBatch(context, 'Patient', rows.map(row => row.patient_id))
    const encounterVersions = this.#context.fhir.readVersionIdsBatch(context, 'Encounter', rows.map(row => row.encounter_id))
    const taskVersions = this.#context.fhir.readVersionIdsBatch(context, 'Task', rows.map(row => row.initial_task_id))
    const previsitBadges = this.#previsit?.queueBadgesByRegistrationIds(
      context,
      rows.map(row => row.registration_id),
    )
    return {
      items: rows.flatMap(row => {
        const patient = patients.get(row.patient_id)
        const encounterVersion = encounterVersions.get(row.encounter_id)
        const taskVersion = taskVersions.get(row.initial_task_id)
        if (patient === undefined || encounterVersion === undefined || taskVersion === undefined) return []
        const previsit = previsitBadges?.get(row.registration_id)
        return [{
          arrivedAt: row.arrived_at,
          caseId: row.case_id,
          encounterId: row.encounter_id,
          encounterVersion,
          patient: patientSummary(patient),
          ...(previsit === undefined ? {} : { previsit }),
          registrationId: row.registration_id,
          registrationNumber: row.registration_number,
          registrationStatus: registrationStatusSchema.parse(row.registration_status),
          status: row.status,
          taskId: row.initial_task_id,
          taskVersion,
        }]
      }),
      page,
      pageSize,
      total,
    }
  }

  createPatient(input: {
    context: ActorContext
    expectedVersions: Record<string, string>
    idempotencyKey: string
    patient: {
      birthDate: string
      gender: 'female' | 'male' | 'other' | 'unknown'
      identifier: string
      name: string
    }
  }): CommandResponse<{ patient: PatientSummary }> {
    return this.#context.commands.execute({
      context: input.context,
      dataSchema: createPatientResponseSchema.shape.data,
      expectedVersions: input.expectedVersions,
      idempotencyKey: input.idempotencyKey,
      input: input.patient,
      operation: 'patient.create-synthetic',
    }, transaction => {
      this.#context.assertRole(input.context, ['registrar'])
      if (this.#context.fhir.hasExactSearchValue(input.context, 'Patient', 'identifier', input.patient.identifier)) {
        throw new WorkflowError('DUPLICATE_PATIENT', 'The synthetic patient identifier already exists')
      }
      const patient = transaction.fhir.create(input.context, {
        resourceType: 'Patient',
        id: uuidv7(),
        extension: [{
          url: 'https://caizongyuan.github.io/clinmesh/fhir/StructureDefinition/synthetic-data',
          valueBoolean: true,
        }],
        identifier: [{
          system: 'https://caizongyuan.github.io/clinmesh/fhir/synthetic-patient-id',
          value: input.patient.identifier,
        }],
        name: [{ text: input.patient.name }],
        gender: input.patient.gender,
        birthDate: input.patient.birthDate,
        active: true,
      })
      return {
        data: { patient: patientSummary(patient) },
        effects: [{
          kind: 'created',
          reference: `Patient/${patient.id}`,
          versionId: patient.meta?.versionId ?? '1',
        }],
      }
    })
  }

  searchPatients(input: {
    context: ActorContext
    page: number
    pageSize: number
    query: string
  }): { items: PatientSummary[]; page: number; pageSize: number; total: number } {
    this.#context.assertRole(input.context, ['registrar', 'triage-nurse', 'outpatient-doctor', 'cashier', 'pharmacist'])
    const normalized = input.query.normalize('NFKC').toLocaleLowerCase()
    const escaped = normalized.replaceAll('\\', '\\\\').replaceAll('%', '\\%').replaceAll('_', '\\_')
    const extraPatientIds = this.#context.cases.listPatientIdsMatchingRegistrationPrefix(input.context, escaped)
    const result = this.#context.fhir.searchPatientsMatching(input.context, {
      normalizedPrefix: escaped,
      extraPatientIds,
      page: input.page,
      pageSize: input.pageSize,
    })
    return {
      items: result.resources.map(patient => patientSummary(patient)),
      page: input.page,
      pageSize: input.pageSize,
      total: result.total,
    }
  }

  register(input: {
    context: ActorContext
    expectedVersions: Record<string, string>
    idempotencyKey: string
    registration: {
      departmentId: string
      locationId: string
      patientId: string
      visitDate: string
      visitTypeId: string
    }
  }) {
    let createdPayload: OutpatientRegistrationCreatedPayload | undefined
    const response = this.#context.commands.execute({
      context: input.context,
      dataSchema: registrationResponseSchema.shape.data,
      expectedVersions: input.expectedVersions,
      idempotencyKey: input.idempotencyKey,
      input: input.registration,
      operation: 'registration.register',
    }, transaction => {
      this.#context.assertRole(input.context, ['registrar'])
      this.#context.assertExpectedVersions(input.expectedVersions, [`Patient/${input.registration.patientId}`])
      const registered = this.#registerPatient(transaction, input.context, input.registration)
      createdPayload = registered.eventPayload
      return { data: registered.data, effects: registered.effects }
    })
    if (createdPayload !== undefined) {
      this.#context.events.publish(OUTPATIENT_REGISTRATION_CREATED_EVENT, createdPayload, input.context)
    }
    return response
  }

  replaySyntheticCases(input: {
    fromContext: ActorContext
    toContext: ActorContext
    transaction: CommandTransaction
  }): void {
    this.#context.assertRole(input.fromContext, ['administrator'])
    const rows = this.#context.externalContext.listSyntheticCaseReplays(input.fromContext)
    for (const row of rows) {
      this.#materializeSyntheticCaseVisit({
        brief: {
          content: patientPersonaRevisionContentSchema.parse(JSON.parse(row.brief_content_json) as unknown),
          revision: row.brief_revision,
        },
        caseId: row.case_id,
        caseRevision: row.case_revision,
        context: input.toContext,
        departmentId: row.department_id,
        locationId: row.location_id,
        profile: {
          demographics: syntheticPatientProfileSchema.shape.demographics.parse(JSON.parse(row.demographics_json)),
          identity: syntheticPatientProfileSchema.shape.identity.parse(JSON.parse(row.identity_json)),
          profileId: row.profile_id,
          revision: row.profile_revision,
        },
        transaction: input.transaction,
        visitDate: this.#context.virtualTime(input.toContext).slice(0, 10),
        visitTypeId: row.visit_type_id,
      })
    }
  }

  startSyntheticCase(input: {
    brief: PatientPersonaRevision
    context: ActorContext
    departmentId: string
    expectedCaseRevision: number
    idempotencyKey: string
    locationId: string
    profile: SyntheticPatientProfile
    syntheticCase: SyntheticCaseInstance
    visitDate: string
    visitTypeId: string
  }) {
    return this.#context.commands.execute({
      context: input.context,
      contextRequirement: 'current',
      dataSchema: startSyntheticCaseResultSchema,
      expectedVersions: {},
      idempotencyKey: input.idempotencyKey,
      idempotencyScope: 'workspace',
      input: {
        activeBriefRevision: input.brief.revision,
        departmentId: input.departmentId,
        expectedCaseRevision: input.expectedCaseRevision,
        locationId: input.locationId,
        syntheticCaseId: input.syntheticCase.caseId,
        visitDate: input.visitDate,
        visitTypeId: input.visitTypeId,
      },
      operation: 'synthetic-case.start-outpatient-visit',
    }, transaction => this.applyStartSyntheticCase(
      transaction,
      input,
      () => this.applyMaterializeSyntheticOutpatientVisit(transaction, input),
    ))
  }

  applyMaterializeSyntheticOutpatientVisit(
    transaction: CommandTransaction,
    input: {
      brief: PatientPersonaRevision
      context: ActorContext
      departmentId: string
      expectedCaseRevision: number
      locationId: string
      profile: SyntheticPatientProfile
      syntheticCase: SyntheticCaseInstance
      visitDate: string
      visitTypeId: string
    },
  ) {
    const materialized = this.#materializeSyntheticCaseVisit({
      brief: input.brief,
      caseId: input.syntheticCase.caseId,
      caseRevision: input.expectedCaseRevision,
      context: input.context,
      departmentId: input.departmentId,
      locationId: input.locationId,
      profile: input.profile,
      transaction,
      visitDate: input.visitDate,
      visitTypeId: input.visitTypeId,
    })
    transaction.onCommit(() => {
      this.#context.events.publish(OUTPATIENT_REGISTRATION_CREATED_EVENT, materialized.eventPayload, input.context)
    })
    return {
      data: {
        encounterId: materialized.data.encounterId,
        outpatientCaseId: materialized.data.outpatientCaseId,
        patientId: materialized.data.patientId,
        queueTaskId: materialized.data.queueTaskId,
        registrationId: materialized.data.registrationId,
        status: 'awaiting-triage' as const,
        syntheticCaseId: input.syntheticCase.caseId,
      },
      effects: materialized.effects,
    }
  }

  applyStartSyntheticCase<Data>(
    transaction: CommandTransaction,
    input: {
      brief: PatientPersonaRevision
      context: ActorContext
      expectedCaseRevision: number
      profile: SyntheticPatientProfile
      syntheticCase: SyntheticCaseInstance
    },
    materialize: (transaction: CommandTransaction) => { data: Data; effects: CommandEffect[] },
  ): { data: Data; effects: CommandEffect[] } {
    this.#context.assertRole(input.context, ['administrator', 'registrar'])
    const current = this.#context.externalContext.findSyntheticCaseInstance(
      input.context.workspaceId,
      input.syntheticCase.caseId,
    )
    if (
      current === undefined
      || current.revision !== input.expectedCaseRevision
      || current.status !== 'brief-ready'
      || current.active_brief_revision !== input.brief.revision
      || current.profile_id !== input.profile.profileId
      || current.profile_revision !== input.profile.revision
    ) {
      throw new WorkflowError('WORKFLOW_CONFLICT', 'The Synthetic Case is not ready to start')
    }
    if (this.#context.externalContext.hasSyntheticCaseMaterialization(input.context.workspaceId, input.syntheticCase.caseId)) {
      throw new WorkflowError('WORKFLOW_CONFLICT', 'The Synthetic Case was already started')
    }
    const now = this.#context.virtualTime(input.context)
    const materialized = materialize(transaction)
    const updated = this.#context.externalContext.markSyntheticCaseStarted({
      workspaceId: input.context.workspaceId,
      caseId: input.syntheticCase.caseId,
      expectedCaseRevision: input.expectedCaseRevision,
      briefRevision: input.brief.revision,
      now,
    })
    if (!updated) {
      throw new WorkflowError('WORKFLOW_CONFLICT', 'The Synthetic Case changed while starting')
    }
    return {
      ...materialized,
      effects: [
        ...materialized.effects,
        {
          kind: 'updated' as const,
          reference: `SyntheticCase/${input.syntheticCase.caseId}`,
          versionId: String(input.expectedCaseRevision + 1),
        },
      ],
    }
  }

  applyMaterializeSyntheticPatient(input: {
    caseId: string
    context: ActorContext
    profile: Pick<SyntheticPatientProfile, 'demographics' | 'identity' | 'profileId' | 'revision'>
    transaction: CommandTransaction
  }) {
    const patient = input.transaction.fhir.create(input.context, {
      active: true,
      address: [{ text: input.profile.identity.address }],
      birthDate: input.profile.demographics.birthDate,
      extension: [{
        url: 'https://caizongyuan.github.io/clinmesh/fhir/StructureDefinition/synthetic-data',
        valueBoolean: true,
      }, {
        url: 'https://caizongyuan.github.io/clinmesh/fhir/StructureDefinition/synthetic-profile',
        valueString: input.profile.profileId,
      }, {
        url: 'https://caizongyuan.github.io/clinmesh/fhir/StructureDefinition/synthetic-case',
        valueString: input.caseId,
      }, {
        url: patientPayerTypeExtensionUrl,
        valueCode: classifyPayerTypeFromInsuranceDisplay(input.profile.identity.insuranceDisplay),
      }],
      gender: input.profile.demographics.gender,
      id: uuidv7(),
      identifier: [{
        system: 'https://caizongyuan.github.io/clinmesh/fhir/synthetic-patient-id',
        value: input.profile.identity.mrn,
      }, {
        system: 'urn:oid:1.2.156.112605.1.1',
        value: input.profile.identity.nationalId,
      }],
      name: [{ text: input.profile.identity.displayName }],
      resourceType: 'Patient',
      telecom: [{ system: 'phone', value: input.profile.identity.phone }, {
        system: 'email', value: input.profile.identity.email,
      }],
    })
    const now = this.#context.virtualTime(input.context)
    this.#context.externalContext.insertSyntheticPatientMaterialization(input.context, {
      profileId: input.profile.profileId,
      patientId: patient.id,
      profileRevision: input.profile.revision,
      createdAt: now,
    })
    return patient
  }

  #materializeSyntheticCaseVisit(input: {
    brief: Pick<PatientPersonaRevision, 'content' | 'revision'>
    caseId: string
    caseRevision: number
    context: ActorContext
    departmentId: string
    locationId: string
    profile: Pick<SyntheticPatientProfile, 'demographics' | 'identity' | 'profileId' | 'revision'>
    transaction: CommandTransaction
    visitDate: string
    visitTypeId: string
  }) {
    const patient = this.applyMaterializeSyntheticPatient(input)
    const now = this.#context.virtualTime(input.context)
    const registered = this.#registerPatient(input.transaction, input.context, {
      materializingSyntheticCase: true,
      departmentId: input.departmentId,
      locationId: input.locationId,
      patientId: patient.id,
      visitDate: input.visitDate,
      visitTypeId: input.visitTypeId,
    })
    this.#onPersonaOpeningTurn?.(
      input.context,
      registered.outpatientCaseId,
      { content: input.brief.content, revision: input.brief.revision },
    )
    this.#context.externalContext.insertSyntheticCaseMaterialization(input.context, {
      caseId: input.caseId,
      caseRevision: input.caseRevision,
      profileId: input.profile.profileId,
      profileRevision: input.profile.revision,
      briefRevision: input.brief.revision,
      patientId: patient.id,
      outpatientCaseId: registered.outpatientCaseId,
      registrationId: registered.data.registrationId,
      encounterId: registered.data.encounterId,
      queueTaskId: registered.data.queueTaskId,
      createdAt: now,
    })
    return {
      data: {
        encounterId: registered.data.encounterId,
        outpatientCaseId: registered.outpatientCaseId,
        patientId: patient.id,
        queueTaskId: registered.data.queueTaskId,
        registrationId: registered.data.registrationId,
      },
      effects: [{
        kind: 'created' as const,
        reference: `Patient/${patient.id}`,
        versionId: patient.meta?.versionId ?? '1',
      }, ...registered.effects],
      eventPayload: registered.eventPayload,
    }
  }

  #registerPatient(
    transaction: CommandTransaction,
    context: ActorContext,
    registration: {
      materializingSyntheticCase?: boolean
      departmentId: string
      locationId: string
      patientId: string
      visitDate: string
      visitTypeId: string
    },
  ) {
    const patient = transaction.fhir.read(context, 'Patient', registration.patientId)
    const department = this.#context.catalogItem(context, registration.departmentId, 'department')
    const location = transaction.fhir.read(context, 'Location', registration.locationId)
    if (!isRegistrationLocation(location)) {
      throw new WorkflowError('CATALOG_CONFLICT', 'The selected registration location is unavailable')
    }
    const visitType = this.#context.catalogItem(context, registration.visitTypeId, 'visit-type')
    if (registration.visitDate !== this.#context.virtualTime(context).slice(0, 10)) {
      throw new WorkflowError('CATALOG_CONFLICT', 'The visit date is outside the active virtual date')
    }
    if (this.#context.activeCaseByPatient(context, patient.id) !== undefined) {
      throw new WorkflowError('WORKFLOW_CONFLICT', 'The patient already has an active outpatient case')
    }
    const source = registration.materializingSyntheticCase === true
      ? undefined
      : this.#caseSources.uniquePatientCaseSource(context, patient.id)
    const caseId = uuidv7()
    const registrationId = uuidv7()
    const encounterId = uuidv7()
    const queueTaskId = uuidv7()
    const accountId = uuidv7()
    const chargeItemId = uuidv7()
    const chargeId = uuidv7()
    const now = this.#context.virtualTime(context)
    const registrationNumber = this.#context.externalContext.allocateRegistrationNumber(registration.visitDate)
    const encounter = transaction.fhir.create(context, {
      resourceType: 'Encounter',
      id: encounterId,
      identifier: [{
        system: 'https://caizongyuan.github.io/clinmesh/fhir/outpatient-encounter',
        value: registrationNumber,
      }],
      status: 'planned',
      class: [{
        coding: [{ code: 'AMB', display: 'ambulatory', system: 'http://terminology.hl7.org/CodeSystem/v3-ActCode' }],
      }],
      subject: { reference: `Patient/${patient.id}` },
      serviceProvider: { reference: 'Organization/organization-clinmesh' },
      location: [{ location: { reference: `Location/${location.id}` }, status: 'active' }],
      actualPeriod: { start: now },
    })
    const task = transaction.fhir.create(context, {
      resourceType: 'Task',
      id: queueTaskId,
      status: 'requested',
      intent: 'order',
      code: { text: 'Outpatient triage' },
      for: { reference: `Patient/${patient.id}` },
      focus: { reference: `Encounter/${encounterId}` },
      owner: { reference: 'PractitionerRole/practitioner-role-triage-nurse' },
      authoredOn: now,
    })
    const account = transaction.fhir.create(context, {
      resourceType: 'Account',
      id: accountId,
      status: 'active',
      subject: [{ reference: `Patient/${patient.id}` }],
      servicePeriod: { start: now },
    })
    const chargeItem = transaction.fhir.create(context, {
      resourceType: 'ChargeItem',
      id: chargeItemId,
      status: 'billable',
      code: { text: visitType.name_zh },
      subject: { reference: `Patient/${patient.id}` },
      encounter: { reference: `Encounter/${encounterId}` },
      account: [{ reference: `Account/${accountId}` }],
      occurrenceDateTime: now,
      quantity: { value: 1 },
      unitPriceComponent: { amount: { currency: 'CNY', value: visitType.price_fen / 100 } },
    })
    this.#context.cases.insertOutpatientCase(context, {
      caseId,
      patientId: patient.id,
      registrationId,
      encounterId,
      accountId,
      departmentId: department.item_id,
      locationId: location.id,
      initialTaskId: queueTaskId,
      now,
    })
    this.#context.diagnostics.registerOutpatientRequestContext(context, {
      caseId,
      patientId: patient.id,
      encounterId,
    })
    if (source !== undefined) {
      this.#context.cases.insertOutpatientCaseSource(context, caseId, source.case_id)
    }
    if (registration.materializingSyntheticCase === true || source !== undefined) {
      this.#context.consultations.insertConsultation(context, caseId)
    }
    this.#context.cases.insertRegistration(context, {
      registrationId,
      caseId,
      registrationNumber,
      patientId: patient.id,
      encounterId,
      visitTypeId: visitType.item_id,
      visitDate: registration.visitDate,
      createdAt: now,
    })
    this.#context.billing.recordOutpatientRegistrationCharge(context, {
      chargeId,
      caseId,
      accountId,
      chargeItemId,
      sourceReference: `Registration/${registrationId}`,
      descriptionZh: visitType.name_zh,
      descriptionEn: visitType.name_en,
      unitPriceFen: visitType.price_fen,
      totalFen: visitType.price_fen,
      createdAt: now,
    })
    return {
      data: {
        accountId,
        chargeItemId,
        encounterId,
        patientId: patient.id,
        queueTaskId,
        registrationId,
        status: 'awaiting-triage' as const,
        totalFen: visitType.price_fen,
      },
      effects: [encounter, task, account, chargeItem].map(resource => ({
        kind: 'created' as const,
        reference: `${resource.resourceType}/${resource.id}`,
        versionId: resource.meta?.versionId ?? '1',
      })),
      eventPayload: {
        caseId,
        registrationId,
        registrationNumber,
        patientId: patient.id,
        encounterId,
        departmentId: department.item_id,
        visitDate: registration.visitDate,
      },
      outpatientCaseId: caseId,
    }
  }
}
