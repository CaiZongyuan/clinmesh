import {
  createPatientResponseSchema,
  directIntakeResponseSchema,
  registrationResponseSchema,
  registrationStatusSchema,
  type DirectIntakeInput,
  type PatientSummary,
} from '@clinmesh/contracts/his'
import type { FhirResource } from '@clinmesh/contracts/fhir'
import {
  patientPersonaRevisionContentSchema,
  shanghaiBusinessDate,
  syntheticPatientProfileSchema,
  type PatientPersonaRevision,
  type PatientPersonaRevisionContent,
  type SyntheticCaseInstance,
  type SyntheticPatientProfile,
} from '@clinmesh/contracts/scenario'
import { v7 as uuidv7 } from 'uuid'
import { z } from 'zod'
import {
  resolveActorKind,
  type ActorContext,
  type CommandEffect,
  type CommandResponse,
  type CommandTransaction,
} from '../../../kernel/index.ts'
import {
  isRegistrationLocation,
  returnOriginExtension,
  patientSummary,
} from '../domain/outpatient-rules.ts'
import { WorkflowError } from '../domain/workflow-error.ts'
import type { OutpatientCaseSourceService } from './outpatient-case-source-service.ts'
import type { OutpatientWorkflowContext } from './outpatient-workflow-context.ts'

const DIRECT_INTAKE_SYSTEM_ROLES = new Set<string>([
  'system-background',
  'previsit-intake-system',
])

function isOutpatientDoctorPractitionerRole(resource: FhirResource): boolean {
  if (resource.resourceType !== 'PractitionerRole' || resource.active === false) return false
  if (!Array.isArray(resource.code)) return false
  return resource.code.some((entry) => {
    if (typeof entry !== 'object' || entry === null) return false
    const record = entry as { text?: unknown; coding?: unknown }
    if (record.text === 'outpatient-doctor') return true
    if (Array.isArray(record.coding)) {
      return record.coding.some(coding => (
        typeof coding === 'object'
        && coding !== null
        && (coding as { code?: unknown }).code === 'outpatient-doctor'
      ))
    }
    return false
  })
}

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
  readonly #onPersonaOpeningTurn: OutpatientRegistrationServiceOptions['onPersonaOpeningTurn']

  constructor(options: OutpatientRegistrationServiceOptions) {
    this.#context = options.context
    this.#caseSources = options.caseSources
    this.#onPersonaOpeningTurn = options.onPersonaOpeningTurn
  }

  registrationCatalog(context: ActorContext) {
    if (!(context.actorKind === 'system' && context.actorId === 'system:simulation-registrar')) this.#context.assertRole(context, ['administrator', 'registrar'])
    const rows = this.#context.catalog.listActiveRegistrationItems(context)
    const virtualTime = this.#context.virtualTime(context)
    const locations = this.#context.fhir.search(
      context,
      'Location',
      new URLSearchParams({ _count: '100' }),
    ).resources
      .filter(location => isRegistrationLocation(location))
      .toSorted((left, right) => (left.id < right.id ? -1 : left.id > right.id ? 1 : 0))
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
      virtualDate: shanghaiBusinessDate(virtualTime),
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
    const { total, rows } = this.#context.cases.listRegistrationQueuePage(
      context, page, pageSize, this.#context.externalContext.listArchivedDoctorQueueCaseIds?.(context),
    )
    const patients = this.#context.fhir.readBatch(context, 'Patient', rows.map(row => row.patient_id))
    const encounterVersions = this.#context.fhir.readVersionIdsBatch(context, 'Encounter', rows.map(row => row.encounter_id))
    const taskVersions = this.#context.fhir.readVersionIdsBatch(context, 'Task', rows.map(row => row.initial_task_id))
    return {
      items: rows.flatMap(row => {
        const patient = patients.get(row.patient_id)
        const encounterVersion = encounterVersions.get(row.encounter_id)
        const taskVersion = taskVersions.get(row.initial_task_id)
        if (patient === undefined || encounterVersion === undefined || taskVersion === undefined) return []
        return [{
          arrivedAt: row.arrived_at,
          caseId: row.case_id,
          encounterId: row.encounter_id,
          encounterVersion,
          patient: patientSummary(patient, { omitAddress: true }),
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
    this.#context.assertRole(input.context, [
      'registrar',
      'triage-nurse',
      'outpatient-doctor',
      'inpatient-doctor',
      'ward-nurse',
      'followup-nurse',
      'cashier',
      'pharmacist',
      'medical-records',
      'medical-insurance',
    ])
    const normalized = input.query.normalize('NFKC').toLocaleLowerCase()
    const escaped = normalized.replaceAll('\\', '\\\\').replaceAll('%', '\\%').replaceAll('_', '\\_')
    const extraPatientIds = this.#context.cases.listPatientIdsMatchingRegistrationPrefix(input.context, escaped)
    const accessFilter = this.#context.accessJudgment === undefined
      ? undefined
      : { actor: input.context, predicatePort: this.#context.accessJudgment }
    const result = this.#context.fhir.searchPatientsMatching(input.context, {
      normalizedPrefix: escaped,
      extraPatientIds,
      page: input.page,
      pageSize: input.pageSize,
      ...(accessFilter === undefined ? {} : { accessFilter }),
    })
    const omitAddress = input.context.roleCode === 'registrar'
    return {
      items: result.resources.map(patient => patientSummary(patient, { omitAddress })),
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
    return this.#context.commands.execute({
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
      return { data: registered.data, effects: registered.effects }
    })
  }

  directIntake(input: {
    context: ActorContext
    expectedVersions: Record<string, string>
    idempotencyKey: string
    intake: DirectIntakeInput
  }) {
    if (input.context.roleCode === 'previsit-intake-system'
      && (input.context.systemScope?.patientId !== input.intake.patientId
        || input.context.systemScope?.requestId !== input.idempotencyKey)) {
      throw new WorkflowError('ROLE_NOT_ALLOWED', '诊前直入仅限当前会话及绑定患者')
    }
    const intake = {
      ...input.intake,
      initialStatus: input.intake.initialStatus ?? 'awaiting-doctor' as const,
      intakeSource: input.intake.intakeSource ?? 'direct-intake' as const,
    }
    const assertAuthorized = () => {
      const actorKind = resolveActorKind(input.context)
      if (actorKind === 'agent') {
        throw new WorkflowError('ROLE_NOT_ALLOWED', '门诊直入接诊不允许由智能体身份直接调用')
      }
      const isSystem = actorKind === 'system'
      if (isSystem) {
        if (!DIRECT_INTAKE_SYSTEM_ROLES.has(input.context.roleCode)) {
          throw new WorkflowError('ROLE_NOT_ALLOWED', '当前系统主体未被授权执行门诊直入接诊')
        }
      } else {
        if (input.context.roleCode !== 'outpatient-doctor') {
          throw new WorkflowError('ROLE_NOT_ALLOWED', '门诊直入接诊仅允许授权门诊医生或入站数据流系统主体调用')
        }
        if (
          intake.targetPractitionerRoleId !== undefined
          && intake.targetPractitionerRoleId !== input.context.practitionerRoleId
        ) {
          throw new WorkflowError('ROLE_NOT_ALLOWED', '人类门诊医生不可代他人指定责任执业角色创建直入病例')
        }
      }
      if (intake.intakeSource === 'external-sync' && !isSystem) {
        throw new WorkflowError('ROLE_NOT_ALLOWED', 'external-sync 外部同步直入接诊仅允许系统主体调用')
      }
    }

    return this.#context.commands.execute({
      authorize: assertAuthorized,
      context: input.context,
      dataSchema: directIntakeResponseSchema.shape.data,
      expectedVersions: input.expectedVersions,
      idempotencyKey: input.idempotencyKey,
      input: intake,
      operation: 'outpatient.case.direct-intake',
    }, transaction => {
      this.#context.assertExpectedVersions(input.expectedVersions, [`Patient/${intake.patientId}`])
      return this.#createDirectCase(transaction, input, intake)
    })
  }

  returnVisit(context: ActorContext, patientId: string, originEncounterId: string) {
    const origin = this.#context.cases.findCaseByEncounter(context, originEncounterId)
    if (!origin || origin.patient_id !== patientId || !this.#context.cases.findCaseInScenarioRun(context, origin.case_id)) {
      throw new WorkflowError('WORKFLOW_CONFLICT', '原就诊与当前患者或场景不符')
    }
    const encounter = this.#context.fhir.read(context, 'Encounter', originEncounterId)
    const location = z.array(z.object({ location: z.object({ reference: z.string().regex(/^Location\/[^/]+$/) }) })).nonempty().parse(encounter.location)
    return this.#createDirectCase({ fhir: this.#context.fhir }, { context }, {
      patientId, departmentId: origin.department_id, locationId: location[0]!.location.reference.slice('Location/'.length),
      intakeSource: 'return-window', initialStatus: 'first-visit',
    }, originEncounterId)
  }

  #createDirectCase(transaction: Pick<CommandTransaction, 'fhir'>, input: { context: ActorContext }, intake: DirectIntakeInput, originEncounterId?: string) {
      const patient = transaction.fhir.read(input.context, 'Patient', intake.patientId)
      const department = this.#context.catalogItem(input.context, intake.departmentId, 'department')
      const location = transaction.fhir.read(input.context, 'Location', intake.locationId)
      if (location.resourceType !== 'Location' || location.status !== 'active') {
        throw new WorkflowError('CATALOG_CONFLICT', '所选门诊接诊地点不可用')
      }
      const now = this.#context.virtualTime(input.context)
      const activeDate = shanghaiBusinessDate(now)
      const visitDate = intake.visitDate ?? activeDate
      if (visitDate !== activeDate) {
        throw new WorkflowError('CATALOG_CONFLICT', '就诊日期超出当前有效业务日期')
      }
      const visitType = intake.visitTypeId !== undefined
        ? this.#context.catalogItem(input.context, intake.visitTypeId, 'visit-type')
        : this.#defaultVisitType(input.context)
      const responsiblePractitionerRoleId = this.#resolveDirectIntakeResponsibleRoleId(
        transaction,
        input.context,
        intake.targetPractitionerRoleId,
      )
      if (this.#context.activeCaseByPatient(input.context, patient.id) !== undefined) {
        throw new WorkflowError('WORKFLOW_CONFLICT', 'The patient already has an active outpatient case')
      }
      const source = this.#caseSources.uniquePatientCaseSource(input.context, patient.id)
      const caseId = uuidv7()
      const registrationId = uuidv7()
      const encounterId = uuidv7()
      const initialTaskId = uuidv7()
      const doctorTaskId = uuidv7()
      const accountId = uuidv7()
      const registrationNumber = this.#context.externalContext.allocateRegistrationNumber(visitDate)
      const isFirstVisit = intake.initialStatus === 'first-visit'

      const serviceProviderRef = this.#context.resolveHospitalOrganizationReference(transaction.fhir, input.context)
      const encounter = transaction.fhir.create(input.context, {
        resourceType: 'Encounter',
        id: encounterId,
        identifier: [{
          system: 'https://caizongyuan.github.io/clinmesh/fhir/outpatient-encounter',
          value: registrationNumber,
        }],
        status: 'in-progress',
        class: [{
          coding: [{ code: 'AMB', display: 'ambulatory', system: 'http://terminology.hl7.org/CodeSystem/v3-ActCode' }],
        }],
        subject: { reference: `Patient/${patient.id}` },
        serviceProvider: { reference: serviceProviderRef },
        location: [{ location: { reference: `Location/${location.id}` }, status: 'active' }],
        actualPeriod: { start: now },
        ...(isFirstVisit
          ? {
              extension: [{
                url: 'https://caizongyuan.github.io/clinmesh/fhir/StructureDefinition/workflow-phase',
                valueCode: 'first-visit',
              }, ...(originEncounterId ? [{
                url: returnOriginExtension,
                valueReference: { reference: `Encounter/${originEncounterId}` },
              }, {
                url: 'https://caizongyuan.github.io/clinmesh/fhir/StructureDefinition/payment-gate-policy', valueCode: 'waived',
              }] : [])],
            }
          : {}),
      })
      const initialTask = transaction.fhir.create(input.context, {
        resourceType: 'Task',
        id: initialTaskId,
        status: 'completed',
        intent: 'order',
        code: { text: 'Outpatient direct intake' },
        for: { reference: `Patient/${patient.id}` },
        focus: { reference: `Encounter/${encounterId}` },
        owner: { reference: `PractitionerRole/${responsiblePractitionerRoleId}` },
        authoredOn: now,
        executionPeriod: { start: now, end: now },
      })
      const doctorTask = transaction.fhir.create(input.context, {
        resourceType: 'Task',
        id: doctorTaskId,
        status: isFirstVisit ? 'in-progress' : 'requested',
        intent: 'order',
        code: { text: 'Outpatient consultation' },
        for: { reference: `Patient/${patient.id}` },
        focus: { reference: `Encounter/${encounterId}` },
        owner: { reference: `PractitionerRole/${responsiblePractitionerRoleId}` },
        authoredOn: now,
        ...(isFirstVisit ? { executionPeriod: { start: now } } : {}),
      })
      const account = transaction.fhir.create(input.context, {
        resourceType: 'Account',
        id: accountId,
        status: 'active',
        subject: [{ reference: `Patient/${patient.id}` }],
        servicePeriod: { start: now },
      })

      this.#context.cases.insertOutpatientCase(input.context, {
        caseId,
        patientId: patient.id,
        registrationId,
        encounterId,
        accountId,
        departmentId: department.item_id,
        locationId: location.id,
        initialTaskId,
        doctorTaskId,
        status: intake.initialStatus,
        now,
      })
      const directSourceKind = intake.intakeSource === 'external-sync'
        ? 'external-sync' as const
        : 'direct-intake' as const
      const bindPersonalAttending = isFirstVisit
        || intake.targetPractitionerRoleId !== undefined
        || intake.intakeSource === 'external-sync'
      if (bindPersonalAttending) {
        this.#context.cases.insertCaseResponsibilityIfAbsent(input.context, {
          caseId,
          practitionerRoleId: responsiblePractitionerRoleId,
          assignedAt: now,
        })
      }
      this.#context.externalContext.registerOutpatientRequestContext(input.context, {
        caseId,
        patientId: patient.id,
        encounterId,
      })
      if (source !== undefined) {
        this.#context.cases.insertOutpatientCaseSource(input.context, caseId, source.case_id)
      }
      this.#context.consultations.insertConsultation(input.context, caseId)
      this.#context.cases.insertRegistration(input.context, {
        registrationId,
        caseId,
        registrationNumber,
        patientId: patient.id,
        encounterId,
        visitTypeId: visitType.item_id,
        visitDate,
        status: isFirstVisit ? 'in-progress' : 'triaged',
        intakeSource: intake.intakeSource,
        createdAt: now,
      })
      const packEffects = !isFirstVisit || intake.visitTypeId === undefined ? [] : this.#context.packSelection?.visitCreated(input.context, { kind: 'outpatient', id: caseId, patientId: patient.id }) ?? []
      this.#context.previsitTasks()?.create(input.context, { visitId: registrationId, patientId: patient.id, visitDate })
      this.#context.careTeamWrite?.recordOutpatientUnitPool(input.context, {
        caseId,
        patientId: patient.id,
        departmentId: department.item_id,
        sourceKind: directSourceKind,
        sourceReference: `Registration/${registrationId}`,
        assignedAt: now,
      })
      if (bindPersonalAttending) {
        this.#context.careTeamWrite?.claimOutpatientAttending(input.context, {
          caseId,
          patientId: patient.id,
          departmentId: department.item_id,
          practitionerRoleId: responsiblePractitionerRoleId,
          sourceKind: isFirstVisit ? 'outpatient-claim' : directSourceKind,
          sourceReference: `Encounter/${encounterId}`,
          assignedAt: now,
        })
      }

      return {
        data: {
          accountId,
          caseId,
          consultationVersion: 1,
          doctorTaskId,
          doctorTaskVersion: doctorTask.meta?.versionId ?? '1',
          encounterId,
          encounterVersion: encounter.meta?.versionId ?? '1',
          initialTaskId,
          intakeSource: intake.intakeSource,
          patientId: patient.id,
          registrationId,
          registrationNumber,
          responsiblePractitionerRoleId,
          status: intake.initialStatus,
        },
        effects: [...[encounter, initialTask, doctorTask, account].map(resource => ({
          kind: 'created' as const,
          reference: `${resource.resourceType}/${resource.id}`,
          versionId: resource.meta?.versionId ?? '1',
        })), ...packEffects],
      }
  }

  #defaultVisitType(context: ActorContext) {
    const first = this.#context.catalog
      .listActiveRegistrationItems(context)
      .find(item => item.kind === 'visit-type')
    if (first === undefined) {
      throw new WorkflowError('CATALOG_CONFLICT', '当前工作区缺少可用的门诊号别配置')
    }
    return this.#context.catalogItem(context, first.item_id, 'visit-type')
  }

  #resolveDirectIntakeResponsibleRoleId(
    transaction: Pick<CommandTransaction, 'fhir'>,
    context: ActorContext,
    targetPractitionerRoleId?: string,
  ): string {
    if (targetPractitionerRoleId !== undefined) {
      const role = transaction.fhir.tryRead(context, 'PractitionerRole', targetPractitionerRoleId)
      if (role === undefined || !isOutpatientDoctorPractitionerRole(role)) {
        throw new WorkflowError('CATALOG_CONFLICT', '目标责任执业角色不存在或非有效门诊医生岗位')
      }
      return targetPractitionerRoleId
    }
    if (resolveActorKind(context) === 'system') {
      throw new WorkflowError('WORKFLOW_CONFLICT', '系统主体执行直入接诊时必须显式指定目标责任执业角色')
    }
    return this.#context.requiredPractitionerRoleId(context)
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
        visitDate: shanghaiBusinessDate(this.#context.virtualTime(input.toContext)),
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
      faceToFace?: boolean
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
      faceToFace: input.faceToFace === true,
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
    if (!(input.context.actorKind === 'system' && input.context.actorId === 'system:simulation-registrar' && input.context.systemScope?.requestId === input.syntheticCase.caseId)) this.#context.assertRole(input.context, ['administrator', 'registrar'])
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
    return this.#context.externalContext.materializeSyntheticPatient(input)
  }

  #materializeSyntheticCaseVisit(input: {
    faceToFace?: boolean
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
      faceToFace: input.faceToFace === true,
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
    }
  }

  #registerPatient(
    transaction: CommandTransaction,
    context: ActorContext,
    registration: {
      materializingSyntheticCase?: boolean
      faceToFace?: boolean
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
    const now = this.#context.virtualTime(context)
    if (registration.visitDate !== shanghaiBusinessDate(now)) {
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
    const registrationNumber = this.#context.externalContext.allocateRegistrationNumber(registration.visitDate)
    const serviceProviderRef = this.#context.resolveHospitalOrganizationReference(transaction.fhir, context)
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
      serviceProvider: { reference: serviceProviderRef },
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
    const requiresLocalPayment = this.#context.requiresLocalPayment
    const chargeItem = requiresLocalPayment
      ? transaction.fhir.create(context, {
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
        }, { sourceModule: 'billing' })
      : undefined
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
    this.#context.externalContext.registerOutpatientRequestContext(context, {
      caseId,
      patientId: patient.id,
      encounterId,
    })
    if (source !== undefined) {
      this.#context.cases.insertOutpatientCaseSource(context, caseId, source.case_id)
    }
    if (registration.materializingSyntheticCase === true || source !== undefined) {
      this.#context.consultations.insertConsultation(context, caseId, registration.faceToFace)
    }
    this.#context.cases.insertRegistration(context, {
      registrationId,
      caseId,
      registrationNumber,
      patientId: patient.id,
      encounterId,
      visitTypeId: visitType.item_id,
      visitDate: registration.visitDate,
      intakeSource: 'registrar',
      createdAt: now,
    })
    this.#context.previsitTasks()?.create(context, { visitId: registrationId, patientId: patient.id, visitDate: registration.visitDate })
    this.#context.careTeamWrite?.recordOutpatientUnitPool(context, {
      caseId,
      patientId: patient.id,
      departmentId: department.item_id,
      sourceKind: 'registration',
      sourceReference: `Registration/${registrationId}`,
      assignedAt: now,
    })
    if (requiresLocalPayment) {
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
    }
    return {
      data: {
        accountId,
        ...(requiresLocalPayment ? { chargeItemId } : {}),
        encounterId,
        intakeSource: 'registrar' as const,
        patientId: patient.id,
        queueTaskId,
        registrationId,
        status: 'awaiting-triage' as const,
        totalFen: requiresLocalPayment ? visitType.price_fen : 0,
      },
      effects: [encounter, task, account, ...(chargeItem === undefined ? [] : [chargeItem])].map(resource => ({
        kind: 'created' as const,
        reference: `${resource.resourceType}/${resource.id}`,
        versionId: resource.meta?.versionId ?? '1',
      })),
      outpatientCaseId: caseId,
    }
  }
}
