import { pciSelectionProcedureCodes } from '@clinmesh/contracts/inpatient-pci-selection'
import {
  inpatientAdHocPciConversionSchema,
  inpatientBaseStockMedicationSchema,
  inpatientConsentConfirmationSchema,
  inpatientLegacySurgeryRequestInputSchema,
  inpatientMaterialItemSchema,
  inpatientProcedureItemSchema,
  inpatientProcedureNursingBindingSchema,
  inpatientSurgeryActionInputSchema,
  inpatientSurgeryCatalogSchema,
  inpatientSurgeryCompleteInputSchema,
  inpatientSurgeryCompletionReviewInputSchema,
  inpatientSurgeryConfirmConsentInputSchema,
  inpatientSurgeryConvertToPciInputSchema,
  inpatientSurgeryCorrectMaterialInputSchema,
  inpatientSurgeryExecuteInputSchema,
  inpatientSurgeryExecutionSchema,
  inpatientSurgeryFinalizeStandbyInputSchema,
  inpatientSurgeryLocationSchema,
  inpatientSurgeryMaterialHistorySchema,
  inpatientSurgeryMaterialSelectionSchema,
  inpatientSurgeryMedicationSelectionSchema,
  inpatientSurgeryNursingChargeSchema,
  inpatientSurgeryPractitionerSchema,
  inpatientSurgeryRecordMaterialInputSchema,
  inpatientSurgeryRecordMedicationInputSchema,
  inpatientSurgeryRequestInputSchema,
  inpatientSurgeryRequestSchema,
  inpatientSurgerySchema,
  inpatientSurgeryStartInputSchema,
  inpatientSurgerySupplementMaterialInputSchema,
  type InpatientBaseStockMedication,
  type InpatientProcedureNursingBinding,
  type SurgeryExecutionStage,
  type SurgeryLocationId,
} from '@clinmesh/contracts/inpatient-surgery'
import {
  medicationPackageInsertSchema,
  medicationRouteSchema,
  medicationSafetyRuleSchema,
} from '@clinmesh/contracts/medication-safety'
import {
  SURGICAL_LOCATIONS,
  buildSurgeryServiceRequestFields,
  buildSurgicalConsentDocument,
  formatPractitionerDisplay,
  formatSurgicalConsentSummaryNote,
  isCoronaryAngiographyProcedureCode,
} from '@clinmesh/core/inpatient-surgery-consent'
import {
  DEFAULT_INTRAOPERATIVE_MEDICATION_NOTE,
  buildSurgicalMedicationPackages,
  linkedNursingForProcedureId,
  surgicalMedicationSafetyDose,
  validateSurgicalMedicationSelection,
} from '@clinmesh/core/inpatient-surgery-medications'
import {
  DEFAULT_AD_HOC_PCI_CONVERSION_NOTE,
  DEFAULT_ROUTINE_EXECUTE_NOTE,
  DEFAULT_ROUTINE_START_NOTE,
  DEFAULT_STANDBY_FINALIZATION_NOTE,
  evaluateCompletionNoteRequirement,
  evaluateExecuteNoteRequirement,
  formatPlannedReservationMaterialNote,
  isSamePlannedProcedure,
  mergeExecutionCompletionNote,
} from '@clinmesh/core/inpatient-surgery-notes'
import { medicationRouteConcept } from '@clinmesh/core/medication-safety'
import { v7 as uuidv7 } from 'uuid'
import { z } from 'zod'
import type {
  ActorContext,
  CommandEffect,
  CommandTransaction,
  RepositoryContext,
} from '../../../kernel/index.ts'
import {
  freezeCatalogCoverageJson,
  readConfigInsuranceCoverage,
} from '../../billing/ports.ts'
import {
  getDefaultCompiledHospitalPack,
  getStandardMedicationDoseBasis,
  getStandardMedicationSafety,
  resolveCatalogMedicationRoutes,
} from '../../hospital-catalog/index.ts'
import { InpatientError } from '../domain/inpatient-error.ts'
import { shanghaiBusinessDate } from '../domain/inpatient-rules.ts'
import {
  materialReductions,
  planSurgeryCompletion,
  type MaterialChargeBasis,
} from '../domain/inpatient-surgery-completion.ts'
import type {
  SurgeryExecutionRow,
  SurgeryRequestRow,
} from '../infra/inpatient-surgery-repository.ts'
import { INPATIENT_SURGERY_COMPLETED_EVENT } from '../ports.ts'
import type { InpatientPciSelectionService } from './inpatient-pci-selection.ts'
import type { InpatientUnitContext } from './inpatient-unit-context.ts'

const DEDICATED_SURGICAL_PRACTITIONER_IDS = [
  'practitioner-surgeon-chief',
  'practitioner-surgeon-attending',
] as const

const KNOWN_SURGICAL_PRACTITIONER_ORDER = [
  'practitioner-inpatient-doctor',
  'practitioner-surgeon-chief',
  'practitioner-surgeon-attending',
  'practitioner-outpatient-doctor',
] as const

const storedLocationContentSchema = z.object({
  status: z.string().optional(),
  name: z.string().optional(),
}).loose()

const storedPractitionerRoleContentSchema = z.object({
  active: z.boolean().optional(),
  practitioner: z.object({ reference: z.string().optional() }).loose().optional(),
  code: z.array(z.object({
    text: z.string().optional(),
    coding: z.array(z.object({ code: z.string().optional() }).loose()).optional(),
  }).loose()).optional(),
}).loose()

const storedPractitionerContentSchema = z.object({
  active: z.boolean().optional(),
  name: z.array(z.object({ text: z.string().optional() }).loose()).optional(),
  qualification: z.array(z.object({
    code: z.object({ text: z.string().optional() }).loose().optional(),
  }).loose()).optional(),
}).loose()

const surgicalBaseMedicationConfigSchema = z.object({
  unit: z.string().trim().min(1),
  defaultRouteCode: medicationRouteSchema.optional(),
  allowedRouteCodes: z.array(medicationRouteSchema).min(1).optional(),
  route: z.string().trim().min(1).optional(),
  product: z.object({
    strength: z.string().min(1),
    dosageForm: z.string().min(1),
    packageDescription: z.string().min(1),
  }).loose(),
  inpatientDoses: z.array(z.object({
    doseText: z.string().trim().min(1).max(120),
    quantity: z.number().int().positive().max(1000),
  })).default([]),
  inpatientDoseBasis: z.object({
    amount: z.number().positive(),
    unit: z.string().trim().min(1),
  }).optional(),
  inpatientMaxDoseQuantity: z.number().int().positive().max(1000).optional(),
  safety: medicationSafetyRuleSchema.optional(),
  packageInsert: medicationPackageInsertSchema.optional().catch(undefined),
}).loose()

const surgicalNursingServiceConfigSchema = z.object({
  billingUnit: z.object({ display: z.string().min(1) }).loose(),
  chargeDefinition: z.object({ priceFen: z.number().int().positive().safe() }).loose(),
  surgicalProcedureIds: z.array(z.string().min(1)).min(1),
}).loose()

const storedLinkedNursingSchema = inpatientSurgeryNursingChargeSchema.omit({ chargeId: true })

function clinicalCoding({
  system,
  version,
  code,
  display,
}: z.infer<typeof inpatientProcedureItemSchema>['coding']) {
  return { system, version, code, display }
}

export class InpatientSurgeryService {
  readonly #unit: InpatientUnitContext
  readonly #pciSelection: InpatientPciSelectionService

  constructor(unit: InpatientUnitContext, pciSelection: InpatientPciSelectionService) {
    this.#unit = unit
    this.#pciSelection = pciSelection
  }

  catalog(context: ActorContext): z.infer<typeof inpatientSurgeryCatalogSchema> {
    this.#unit.assertReadRole(context, ['inpatient-doctor', 'ward-nurse', 'medical-records'])
    const cached = this.#unit.readSurgeryCatalogProceduresAndMaterials(context)
    const { medications: baseStockMedications, inactiveIds } = this.#readBaseStockMedications(context)
    const { bindings: nursingBindings } = this.#readNursingBindings(context)
    return {
      procedures: cached.procedures,
      materials: cached.materials,
      locations: this.#readLocations(context),
      practitioners: this.#readPractitioners(context),
      baseStockMedications,
      medicationPackages: buildSurgicalMedicationPackages(baseStockMedications, inactiveIds),
      nursingBindings,
    }
  }

  #readBaseStockMedications(context: RepositoryContext) {
    const rows = this.#unit.catalogRepository.listSurgicalBaseStockMedications(
      context.workspaceId,
      context.epoch,
    )
    const defaultPack = getDefaultCompiledHospitalPack()
    const inactiveIds = new Set<string>()
    const configByItemId = new Map<string, string>()
    const medications: InpatientBaseStockMedication[] = []
    for (const row of rows) {
      if (row.active !== 1) {
        inactiveIds.add(row.item_id)
        continue
      }
      if (row.price_fen <= 0) continue
      const parsedConfig = surgicalBaseMedicationConfigSchema.safeParse(JSON.parse(row.config_json))
      if (!parsedConfig.success) continue
      const config = parsedConfig.data
      const routes = resolveCatalogMedicationRoutes(config, row.name_zh)
      const safety = config.safety ?? getStandardMedicationSafety(defaultPack, row.item_id)
      const doseBasis = config.inpatientDoseBasis ?? getStandardMedicationDoseBasis(defaultPack, row.item_id)
      const singleLimitQuantity = safety?.doseLimits.unit === config.unit
        ? Math.floor(safety.doseLimits.maximumSingleDose)
        : safety && doseBasis && doseBasis.unit === safety.doseLimits.unit
          ? Math.floor(safety.doseLimits.maximumSingleDose / doseBasis.amount)
          : 100
      const maxDoseQuantity = Math.min(
        1000,
        config.inpatientMaxDoseQuantity
          ?? Math.max(1, singleLimitQuantity, ...config.inpatientDoses.map(dose => dose.quantity)),
      )
      configByItemId.set(row.item_id, row.config_json)
      medications.push(inpatientBaseStockMedicationSchema.parse({
        id: row.item_id,
        version: row.version,
        code: row.code,
        display: row.name_zh,
        unit: config.unit,
        priceFen: row.price_fen,
        strength: config.product.strength,
        packageDescription: config.product.packageDescription,
        ...routes,
        doses: config.inpatientDoses,
        ...(doseBasis === undefined ? {} : { doseBasis }),
        maxDoseQuantity,
        ...(safety === undefined ? {} : { safety }),
        ...(config.packageInsert === undefined ? {} : { packageInsert: config.packageInsert }),
      }))
    }
    return { medications, inactiveIds, configByItemId }
  }

  #readNursingBindings(context: RepositoryContext) {
    const rows = this.#unit.catalogRepository.listSurgicalCompletionNursingServices(
      context.workspaceId,
      context.epoch,
    )
    const configByServiceId = new Map<string, string>()
    const bindings: InpatientProcedureNursingBinding[] = []
    for (const row of rows) {
      const parsed = surgicalNursingServiceConfigSchema.safeParse(JSON.parse(row.config_json))
      if (!parsed.success) continue
      configByServiceId.set(row.service_id, row.config_json)
      bindings.push(inpatientProcedureNursingBindingSchema.parse({
        serviceId: row.service_id,
        serviceVersion: row.version,
        display: row.name_zh,
        unit: parsed.data.billingUnit.display,
        priceFen: parsed.data.chargeDefinition.priceFen,
        procedureIds: parsed.data.surgicalProcedureIds,
      }))
    }
    return { bindings, configByServiceId }
  }

  #readLocations(context: RepositoryContext) {
    const byId = new Map<string, z.infer<typeof storedLocationContentSchema>>()
    for (const item of SURGICAL_LOCATIONS) {
      if (!this.#unit.fhir.exists(context, 'Location', item.id)) continue
      const resource = this.#unit.fhir.read(context, 'Location', item.id)
      byId.set(item.id, storedLocationContentSchema.parse(resource))
    }
    return SURGICAL_LOCATIONS.flatMap((item) => {
      const stored = byId.get(item.id)
      if (!stored || stored.status !== 'active') return []
      const name = stored.name && stored.name.trim().length > 0 ? stored.name.trim() : item.name
      return [inpatientSurgeryLocationSchema.parse({ id: item.id, name, nameEn: item.nameEn })]
    })
  }

  #readPractitioners(context: RepositoryContext) {
    const roleResources = this.#unit.fhir.listActiveByType(context, 'PractitionerRole')
    const eligibleIds = new Set<string>(DEDICATED_SURGICAL_PRACTITIONER_IDS)
    for (const resource of roleResources) {
      const parsed = storedPractitionerRoleContentSchema.parse(resource)
      if (parsed.active === false) continue
      const ref = parsed.practitioner?.reference ?? ''
      if (!ref.startsWith('Practitioner/')) continue
      const codes = (parsed.code ?? []).flatMap(codeEntry => [
        ...(codeEntry.text === undefined ? [] : [codeEntry.text]),
        ...(codeEntry.coding ?? []).flatMap(coding => (coding.code === undefined ? [] : [coding.code])),
      ])
      if (codes.some(code => code === 'inpatient-doctor' || code === 'outpatient-doctor')) {
        eligibleIds.add(ref.slice('Practitioner/'.length))
      }
    }
    const practitionerResources = this.#unit.fhir.listActiveByType(context, 'Practitioner')
    const orderIndex = (id: string) => {
      const idx = (KNOWN_SURGICAL_PRACTITIONER_ORDER as readonly string[]).indexOf(id)
      return idx === -1 ? KNOWN_SURGICAL_PRACTITIONER_ORDER.length : idx
    }
    return practitionerResources
      .filter((resource): resource is typeof resource & { id: string } =>
        typeof resource.id === 'string' && eligibleIds.has(resource.id),
      )
      .flatMap((resource) => {
        const parsed = storedPractitionerContentSchema.parse(resource)
        if (parsed.active === false) return []
        const firstName = parsed.name?.[0]?.text?.trim()
        const nameText = firstName && firstName.length > 0 ? firstName : resource.id
        const firstTitle = parsed.qualification?.[0]?.code?.text?.trim()
        const titleText = firstTitle && firstTitle.length > 0 ? firstTitle : undefined
        return [inpatientSurgeryPractitionerSchema.parse({
          id: resource.id,
          name: nameText,
          ...(titleText === undefined ? {} : { title: titleText }),
        })]
      })
      .sort((left, right) => orderIndex(left.id) - orderIndex(right.id) || left.id.localeCompare(right.id))
  }

  #surgicalLocation(context: RepositoryContext, locationId: SurgeryLocationId) {
    const location = this.#readLocations(context).find(item => item.id === locationId)
    if (!location) {
      throw new InpatientError('INPATIENT_SURGERY_LOCATION_INVALID', '手术执行地点不可用或未启用', 409)
    }
    return { id: location.id, name: location.name }
  }

  #surgicalPractitioner(context: RepositoryContext, practitionerId: string) {
    const practitioner = this.#readPractitioners(context).find(item => item.id === practitionerId)
    if (!practitioner) {
      throw new InpatientError('INPATIENT_SURGERY_PRACTITIONER_INVALID', '主刀医师或第一助手须为本院有效临床医师', 409)
    }
    return practitioner
  }

  read(context: ActorContext, admissionId: string): z.infer<typeof inpatientSurgerySchema> {
    this.#unit.assertReadRole(context, ['inpatient-doctor', 'ward-nurse', 'medical-records'])
    this.#unit.readAdmissionBinding(context, admissionId)
    const rows = this.#unit.surgeryRepo.listRequests(context, admissionId)
    return inpatientSurgerySchema.parse({
      admissionId,
      encounterVersion: this.#unit.fhir.read(context, 'Encounter', admissionId).meta!.versionId,
      virtualTime: this.#unit.virtualTime(context),
      requests: rows.map(row => inpatientSurgeryRequestSchema.parse({
        id: row.request_id,
        admissionId,
        version: row.version,
        status: row.status,
        ...(row.surgery_type === null ? {} : { surgeryType: row.surgery_type }),
        plannedProcedure: JSON.parse(row.planned_procedure_json),
        plannedFor: row.planned_for,
        ...(row.location_json === null ? {} : { location: JSON.parse(row.location_json) }),
        ...(row.surgeon_json === null ? {} : { surgeon: JSON.parse(row.surgeon_json) }),
        ...(row.assistant_json === null ? {} : { assistant: JSON.parse(row.assistant_json) }),
        ...(row.anesthesia_method === null ? {} : { anesthesiaMethod: row.anesthesia_method }),
        preopOrderPolicy: row.preop_order_policy,
        ...(row.standby_ad_hoc_pci === 1 ? { standbyAdHocPci: true } : {}),
        ...(row.ad_hoc_pci_json === null ? {} : { adHocPci: JSON.parse(row.ad_hoc_pci_json) }),
        ...(row.standby_finalization_json === null ? {} : { standbyFinalization: JSON.parse(row.standby_finalization_json) }),
        reason: row.reason,
        requestedAt: row.requested_at,
        requestedBy: row.requested_by,
        organizationId: row.organization_id,
        ...(row.preop_check_json === null ? {} : { preopCheck: JSON.parse(row.preop_check_json) }),
        ...(row.consent_confirmation_json === null ? {} : { consentConfirmation: JSON.parse(row.consent_confirmation_json) }),
        ...(row.cancellation_json === null ? {} : { cancellation: JSON.parse(row.cancellation_json) }),
      })),
      executions: this.executedForAdmission(context, admissionId),
      inProgress: this.#executions(context, admissionId, 'in-progress'),
    })
  }

  /** 首页与术后医嘱只消费已完成操作；术中事实通过独立集合返回。 */
  executedForAdmission(context: ActorContext, admissionId: string) {
    return this.#executions(context, admissionId, 'completed')
  }

  #executions(context: ActorContext, admissionId: string, status: 'in-progress' | 'completed') {
    this.#unit.assertReadRole(context, ['inpatient-doctor', 'ward-nurse', 'medical-records'])
    this.#unit.readAdmissionBinding(context, admissionId)
    return this.executionFacts(context, admissionId, status)
  }

  /** 仅供受信住院规则读取已提交事实；HTTP 读取继续经过 executions 的岗位校验。 */
  executionFacts(
    context: RepositoryContext,
    admissionId: string,
    status: 'in-progress' | 'completed',
  ): Array<z.infer<typeof inpatientSurgeryExecutionSchema>> {
    const rows = this.#unit.surgeryRepo.listExecutions(context, admissionId, status)
    if (rows.length === 0) return []
    const materialCharges = new Map(
      this.#unit.billing
        .listInpatientChargeLookupByKind(context, admissionId, 'material')
        .map(item => [item.source_id, item]),
    )
    const medicationCharges = new Map(
      this.#unit.billing
        .listInpatientChargeLookupByKind(context, admissionId, 'medication')
        .map(item => [item.source_id, item]),
    )
    const serviceCharges = new Map(
      this.#unit.billing
        .listInpatientChargeLookupByKind(context, admissionId, 'service')
        .map(item => [item.source_id, item]),
    )

    return rows.map((row) => {
      const rawMaterials = this.#unit.catalogRepository.listInpatientSurgeryMaterialsByExecution(
        context.workspaceId,
        context.epoch,
        row.execution_id,
      )
      const useIds = rawMaterials.map(item => item.material_use_id)
      const recordByUseId = this.#unit.surgeryRepo.listMaterialRecordsByUseIds(context, useIds)
      const correctionByUseId = this.#unit.surgeryRepo.listMaterialCorrectionsByUseIds(context, useIds)

      const uses = rawMaterials.map(item => ({
        id: item.material_use_id,
        item: JSON.parse(item.item_json),
        quantity: item.quantity,
        amountFen: item.amount_fen,
      }))

      const medicationRows = this.#unit.pharmacy.listInpatientSurgeryMedications(context, row.execution_id)
      const medications = medicationRows.map(item => ({
        id: item.medication_use_id,
        administrationId: item.administration_id,
        medicationId: item.medication_id,
        catalogVersion: item.catalog_version,
        display: item.display,
        doseText: item.dose_text,
        quantity: item.quantity,
        unit: item.unit,
        routeCode: item.route_code,
        priceFen: item.price_fen,
        amountFen: item.amount_fen,
        recordedAt: item.recorded_at,
        recordedBy: item.recorded_by,
        practitionerRoleId: item.practitioner_role_id,
        note: item.note,
        chargeId: medicationCharges.get(item.medication_use_id)?.charge_id ?? null,
      }))

      const linkedNursing = row.linked_nursing_json === null
        ? undefined
        : {
            ...storedLinkedNursingSchema.parse(JSON.parse(row.linked_nursing_json)),
            chargeId: serviceCharges.get(row.execution_id)?.charge_id ?? null,
          }

      const actualProcedure = inpatientProcedureItemSchema.parse(JSON.parse(row.actual_procedure_json))
      const sameSessionNursingIncluded = row.same_session_nursing_included === 1

      return inpatientSurgeryExecutionSchema.parse({
        id: row.execution_id,
        admissionId,
        requestId: row.request_id,
        ...(row.execution_stage === 'ad-hoc-pci' ? { executionStage: 'ad-hoc-pci' as const } : {}),
        actualProcedure,
        performedAt: row.performed_at,
        performedBy: row.performed_by,
        practitionerRoleId: row.practitioner_role_id,
        organizationId: row.organization_id,
        note: row.note,
        ...(row.completed_at === null ? {} : { completedAt: row.completed_at }),
        materials: uses.filter((_item, index) => !correctionByUseId.has(rawMaterials[index]!.material_use_id)),
        materialHistory: rawMaterials.map((item, index) => {
          const rec = recordByUseId.get(item.material_use_id)
          const corr = correctionByUseId.get(item.material_use_id)
          return {
            ...uses[index],
            recordedAt: rec?.recorded_at ?? row.performed_at,
            recordedBy: rec?.recorded_by ?? row.performed_by,
            practitionerRoleId: rec?.practitioner_role_id ?? row.practitioner_role_id,
            recordingKind: rec?.recording_kind ?? 'initial',
            note: rec?.note ?? row.note,
            reservationId: rec?.reservation_id ?? null,
            chargeId: materialCharges.get(item.material_use_id)?.charge_id ?? null,
            correction: corr === undefined
              ? null
              : {
                  id: corr.correction_id,
                  recordedAt: corr.recorded_at,
                  recordedBy: corr.recorded_by,
                  practitionerRoleId: corr.practitioner_role_id,
                  note: corr.note,
                  replacementMaterialUseId: corr.replacement_use_id,
                  originalChargeId: corr.original_charge_id,
                  reversalChargeId: corr.reversal_charge_id,
                },
          }
        }),
        ...(medications.length === 0 ? {} : { medications }),
        ...(linkedNursing === undefined ? {} : { linkedNursing }),
        ...(sameSessionNursingIncluded ? { sameSessionNursingIncluded: true as const } : {}),
      })
    })
  }

  /** 调用者先授权；目标护士在接收事务内检查时尚未接管住院。 */
  assertNoPending(context: ActorContext, admissionId: string): void {
    if (this.#unit.surgeryRepo.hasPendingRequests(context, admissionId)) {
      throw new InpatientError('INPATIENT_SURGERY_PENDING', '尚有未实施、待同台决策或未取消的手术申请')
    }
  }

  assertExecution(context: ActorContext, admissionId: string, executionId: string): void {
    this.#unit.admissionBinding(context, admissionId)
    const row = this.#unit.surgeryRepo.findExecutionById(context, admissionId, executionId)
    if (row === undefined) {
      throw new InpatientError('INPATIENT_SURGERY_EXECUTION_REQUIRED', '术后医嘱须引用本次住院已实施的手术')
    }
    const procedure = this.#unit.fhir.read(context, 'Procedure', executionId)
    if (procedure.status !== 'completed') {
      throw new InpatientError('INPATIENT_SURGERY_EXECUTION_REQUIRED', '术后医嘱须引用本次住院已实施的手术')
    }
  }

  request(context: ActorContext, raw: unknown, idempotencyKey: string) {
    if (!inpatientSurgeryRequestInputSchema.safeParse(raw).success) {
      const legacy = inpatientLegacySurgeryRequestInputSchema.safeParse(raw)
      if (legacy.success) {
        const replayed = this.#unit.commands.replayIfExists({
          context,
          input: legacy.data,
          idempotencyKey,
          operation: 'inpatient.surgery.request',
          expectedVersions: { [`Encounter/${legacy.data.admissionId}`]: legacy.data.encounterVersion },
          dataSchema: inpatientSurgerySchema,
        })
        if (replayed !== null) return replayed
      }
    }
    const input = inpatientSurgeryRequestInputSchema.parse(raw)
    return this.#unit.commands.execute({
      context,
      input,
      idempotencyKey,
      operation: 'inpatient.surgery.request',
      expectedVersions: { [`Encounter/${input.admissionId}`]: input.encounterVersion },
      dataSchema: inpatientSurgerySchema,
      authorize: () => this.#authorize(context, input.admissionId, ['inpatient-doctor']),
    }, (transaction) => {
      this.#unit.assertNotArchived(context, input.admissionId)
      const admission = this.#unit.assertAdmitted(context, input.admissionId)
      const now = this.#unit.virtualTime(context)
      if (Date.parse(input.plannedFor) < Date.parse(now)) {
        throw new InpatientError('INPATIENT_SURGERY_TIME_CONFLICT', '计划手术时间不能早于当前虚拟时间')
      }
      const item = this.#procedure(context, input.procedureId, input.catalogVersion)
      const id = uuidv7()
      const standbyAdHocPci = input.standbyAdHocPci === true
      if (standbyAdHocPci && !isCoronaryAngiographyProcedureCode(item.coding.code)) {
        throw new InpatientError('INPATIENT_SURGERY_STANDBY_PCI_UNSUPPORTED', '仅冠脉造影术式（88.5500 / 88.5600）支持勾选备选同台 PCI', 400)
      }
      const location = this.#surgicalLocation(context, input.locationId)
      const surgeon = this.#surgicalPractitioner(context, input.surgeonPractitionerId)
      const assistant = input.assistantPractitionerId === undefined
        ? undefined
        : this.#surgicalPractitioner(context, input.assistantPractitionerId)
      if (assistant && assistant.id === surgeon.id) {
        throw new InpatientError('INPATIENT_SURGERY_PRACTITIONER_CONFLICT', '主刀医师与第一助手不能为同一人', 400)
      }
      const indicationCheck = this.#unit.cds.checkOrderIndication({
        asOf: now,
        candidateCodes: [item.coding.code, item.id],
        catalogItemId: item.id,
        context,
        gate: 'inpatient-pci-plan',
        itemCode: item.coding.code,
        orderDisplay: item.coding.display,
        orderKind: 'procedure',
        subject: { id: admission.id, kind: 'inpatient', patientId: admission.patientId },
      })
      const pciCheck = pciSelectionProcedureCodes.includes(item.coding.code)
        ? this.#unit.cds.evaluateInpatientPciPlanQuality(context, { admissionId: admission.id })
        : undefined
      const combinedCheck = pciCheck === undefined
        ? indicationCheck
        : this.#unit.cds.mergeChecks(pciCheck, indicationCheck)
      const quality = combinedCheck.redLines.length > 0 || combinedCheck.alerts.length > 0 || pciSelectionProcedureCodes.includes(item.coding.code)
        ? this.#unit.cds.enforceClinicalQuality(context, {
            check: combinedCheck,
            operation: 'inpatient.surgery.request',
            override: input.clinicalOverride,
            patientId: admission.patientId,
            subjectReference: `Encounter/${admission.id}`,
          })
        : { effects: [] }
      this.#unit.surgeryRepo.insertRequest(context, {
        requestId: id,
        admissionId: admission.id,
        surgeryType: input.surgeryType,
        plannedProcedureJson: JSON.stringify(item),
        plannedFor: input.plannedFor,
        locationJson: JSON.stringify(location),
        surgeonJson: JSON.stringify(surgeon),
        assistantJson: assistant ? JSON.stringify(assistant) : null,
        anesthesiaMethod: input.anesthesiaMethod,
        preopOrderPolicy: input.preopOrderPolicy,
        standbyAdHocPci: standbyAdHocPci ? 1 : 0,
        reason: input.reason,
        requestedAt: now,
        requestedBy: context.actorId,
        organizationId: admission.organizationId,
      })
      this.#unit.fhir.create(context, {
        resourceType: 'ServiceRequest',
        id,
        status: 'active',
        intent: 'order',
        ...buildSurgeryServiceRequestFields({
          surgeryType: input.surgeryType,
          location,
          surgeon,
          assistant,
          anesthesiaMethod: input.anesthesiaMethod,
          preopOrderPolicy: input.preopOrderPolicy,
          ...(standbyAdHocPci ? { standbyAdHocPci: true } : {}),
        }),
        code: { concept: { coding: [clinicalCoding(item.coding)], text: item.coding.display } },
        subject: { reference: `Patient/${admission.patientId}` },
        encounter: { reference: `Encounter/${admission.id}` },
        authoredOn: now,
        occurrenceDateTime: input.plannedFor,
        requester: { reference: `PractitionerRole/${context.practitionerRoleId}` },
        note: [{ text: input.reason }],
      })
      this.#pciSelection.prepareDraft(context, admission.id, id)
      this.#unit.billing.triggerAutomaticMaterialEstimate(context, admission.id, id, transaction)
      return {
        data: this.read(context, admission.id),
        effects: [{ kind: 'created' as const, reference: `ServiceRequest/${id}`, versionId: '1' }, ...quality.effects],
        ...(quality.receipt === undefined ? {} : { clinicalQuality: quality.receipt }),
      }
    })
  }

  confirmConsent(context: ActorContext, raw: unknown, idempotencyKey: string) {
    if (!inpatientSurgeryConfirmConsentInputSchema.safeParse(raw).success) {
      const legacy = inpatientSurgeryActionInputSchema.safeParse(raw)
      if (legacy.success) {
        const replayed = this.#unit.commands.replayIfExists({
          context,
          input: legacy.data,
          idempotencyKey,
          operation: 'inpatient.surgery.confirm-consent',
          expectedVersions: {},
          dataSchema: inpatientSurgerySchema,
        })
        if (replayed !== null) return replayed
      }
    }
    const input = inpatientSurgeryConfirmConsentInputSchema.parse(raw)
    return this.#unit.commands.execute({
      context,
      input,
      idempotencyKey,
      operation: 'inpatient.surgery.confirm-consent',
      expectedVersions: {},
      dataSchema: inpatientSurgerySchema,
      authorize: () => this.#authorize(context, input.admissionId, ['inpatient-doctor']),
    }, () => {
      this.#unit.assertNotArchived(context, input.admissionId)
      const admission = this.#unit.assertAdmitted(context, input.admissionId)
      const row = this.#currentRequest(context, input)
      if (this.#unit.surgeryRepo.hasAnyExecution(context, row.request_id)) {
        throw new InpatientError('INPATIENT_SURGERY_IN_PROGRESS', '手术已经开始，不能撤销或重做术前准备')
      }
      if (row.consent_confirmation_json !== null) {
        throw new InpatientError('INPATIENT_SURGERY_CONFLICT', '该准备事实已记录，请刷新手术记录')
      }
      const now = this.#unit.virtualTime(context)
      const patient = this.#unit.fhir.read(context, 'Patient', admission.patientId)
      const patientNames = z.array(z.object({ text: z.string().optional() })).optional().parse(patient.name)
      const patientName = patientNames?.[0]?.text?.trim() || admission.patientId
      const patientGender = z.enum(['female', 'male', 'other', 'unknown']).optional().safeParse(patient.gender).data ?? 'unknown'
      const patientBirthDate = z.iso.date().optional().safeParse(patient.birthDate).data ?? null
      const diagnosis = this.#unit.readDiagnosis(context, input.admissionId)
      if (diagnosis.revision !== input.expectedDiagnosisRevision) {
        throw new InpatientError('INPATIENT_SURGERY_CONFLICT', '住院诊断已更新，请重新核对知情同意书后再确认签署')
      }
      const primaryEntry = diagnosis.entries.find(entry => entry.role === 'primary')
      const plannedProcedure = inpatientProcedureItemSchema.parse(JSON.parse(row.planned_procedure_json))
      const location = row.location_json === null ? null : inpatientSurgeryLocationSchema.pick({ id: true, name: true }).parse(JSON.parse(row.location_json))
      const surgeon = row.surgeon_json === null ? null : inpatientSurgeryPractitionerSchema.parse(JSON.parse(row.surgeon_json))
      const assistant = row.assistant_json === null ? null : inpatientSurgeryPractitionerSchema.parse(JSON.parse(row.assistant_json))
      const talkingDoctorId = context.practitionerId ?? 'practitioner-inpatient-doctor'
      const talkingDoctor = this.#readPractitioners(context).find(item => item.id === talkingDoctorId)
      const talkingDoctorName = talkingDoctor ? formatPractitionerDisplay(talkingDoctor) : talkingDoctorId
      const document = buildSurgicalConsentDocument({
        patient: {
          name: patientName,
          gender: patientGender,
          birthDate: patientBirthDate,
          inpatientNumber: admission.row.inpatient_number,
        },
        primaryDiagnosis: primaryEntry ? { code: primaryEntry.coding.code, display: primaryEntry.coding.display } : null,
        surgeryNotice: {
          surgeryType: row.surgery_type,
          procedureCode: plannedProcedure.coding.code,
          procedureDisplay: plannedProcedure.coding.display,
          plannedFor: row.planned_for,
          locationName: location?.name ?? null,
          anesthesiaMethod: row.anesthesia_method,
          surgeonName: surgeon ? formatPractitionerDisplay(surgeon) : null,
          assistantName: assistant ? formatPractitionerDisplay(assistant) : null,
          ...(row.standby_ad_hoc_pci === 1 ? { standbyAdHocPci: true } : {}),
        },
        individualizedRisks: input.individualizedRisks,
        signature: {
          signerRole: input.signerRole,
          signerName: input.signerName,
          signerRelationship: input.signerRelationship,
          talkingDoctorId,
          talkingDoctorName,
          signedAt: now,
        },
      })
      const summaryNote = formatSurgicalConsentSummaryNote(document, input.note)
      const fact = JSON.stringify({
        actorId: context.actorId,
        practitionerRoleId: context.practitionerRoleId,
        recordedAt: now,
        note: summaryNote,
        document,
      })
      const ready = row.preop_check_json !== null
      this.#unit.surgeryRepo.updateRequestConsent(context, {
        requestId: row.request_id,
        expectedVersion: row.version,
        consentConfirmationJson: fact,
        nextStatus: ready ? 'ready' : 'requested',
      })
      const effects: CommandEffect[] = [{
        kind: 'updated',
        reference: `InpatientSurgeryRequest/${row.request_id}`,
        versionId: String(row.version + 1),
      }]
      return { data: this.read(context, input.admissionId), effects }
    })
  }

  prepare(context: ActorContext, raw: unknown, idempotencyKey: string, action: 'check-preop' | 'cancel') {
    const input = inpatientSurgeryActionInputSchema.parse(raw)
    return this.#unit.commands.execute({
      context,
      input,
      idempotencyKey,
      operation: `inpatient.surgery.${action}`,
      expectedVersions: {},
      dataSchema: inpatientSurgerySchema,
      authorize: () => this.#authorize(context, input.admissionId, action === 'check-preop' ? ['ward-nurse'] : ['inpatient-doctor']),
    }, () => {
      this.#unit.assertNotArchived(context, input.admissionId)
      this.#unit.assertAdmitted(context, input.admissionId)
      const row = this.#currentRequest(context, input)
      if (this.#unit.surgeryRepo.hasAnyExecution(context, row.request_id)) {
        throw new InpatientError('INPATIENT_SURGERY_IN_PROGRESS', '手术已经开始，不能撤销或重做术前准备')
      }
      const existingFact = action === 'check-preop' ? row.preop_check_json : row.cancellation_json
      if (existingFact !== null) {
        throw new InpatientError('INPATIENT_SURGERY_CONFLICT', '该准备事实已记录，请刷新手术记录')
      }
      const fact = JSON.stringify({
        actorId: context.actorId,
        practitionerRoleId: context.practitionerRoleId,
        recordedAt: this.#unit.virtualTime(context),
        note: input.note,
      })
      if (action === 'check-preop') {
        const ready = row.consent_confirmation_json !== null
        this.#unit.surgeryRepo.updateRequestPreopCheck(context, {
          requestId: row.request_id,
          expectedVersion: row.version,
          preopCheckJson: fact,
          nextStatus: ready ? 'ready' : 'requested',
        })
      } else {
        this.#unit.surgeryRepo.cancelRequest(context, {
          requestId: row.request_id,
          expectedVersion: row.version,
          cancellationJson: fact,
        })
      }
      const effects: CommandEffect[] = [{
        kind: 'updated',
        reference: `InpatientSurgeryRequest/${row.request_id}`,
        versionId: String(row.version + 1),
      }]
      if (action === 'cancel') {
        this.#updateRequestProjection(context, row.request_id, 'revoked', effects)
        this.#unit.billing.releaseRequestReservationsInTransaction(
          context,
          input.admissionId,
          row.request_id,
          `手术计划已取消：${input.note}`,
          effects,
        )
      }
      return { data: this.read(context, input.admissionId), effects }
    })
  }

  convertToPci(context: ActorContext, raw: unknown, idempotencyKey: string) {
    const input = inpatientSurgeryConvertToPciInputSchema.parse(raw)
    return this.#unit.commands.execute({
      context,
      input,
      idempotencyKey,
      operation: 'inpatient.surgery.convert-to-pci',
      expectedVersions: {},
      dataSchema: inpatientSurgerySchema,
      authorize: () => this.#authorize(context, input.admissionId, ['inpatient-doctor']),
    }, (transaction) => {
      this.#unit.assertNotArchived(context, input.admissionId)
      const admission = this.#unit.assertAdmitted(context, input.admissionId)
      const row = this.#requestRow(context, input)
      if (row.standby_ad_hoc_pci !== 1 || row.status !== 'standby-pci') {
        throw new InpatientError('INPATIENT_SURGERY_CONFLICT', '仅已完成造影且处于同台 PCI 待决策状态的备选申请可直接转行 PCI')
      }
      if (row.preop_check_json === null || row.consent_confirmation_json === null) {
        throw new InpatientError('INPATIENT_SURGERY_NOT_READY', '原术前核对或联合知情同意书缺失，不能直接转行同台 PCI')
      }
      const consent = inpatientConsentConfirmationSchema.parse(JSON.parse(row.consent_confirmation_json))
      if (consent.document?.templateId !== 'coronary-angiography-ad-hoc-pci') {
        throw new InpatientError('INPATIENT_SURGERY_CONSENT_REQUIRED', '未签署冠脉造影及必要时同台 PCI 联合知情同意书，不能直接转行同台 PCI')
      }
      if (row.ad_hoc_pci_json !== null || this.#unit.surgeryRepo.findExecutionForStage(context, row.request_id, 'ad-hoc-pci')) {
        throw new InpatientError('INPATIENT_SURGERY_CONFLICT', '该申请已存在同台 PCI 转换或执行记录，请刷新核对')
      }
      const primaryExecution = this.#unit.surgeryRepo.findExecutionForStage(context, row.request_id, 'primary')
      if (!primaryExecution || primaryExecution.status !== 'completed') {
        throw new InpatientError('INPATIENT_SURGERY_CONFLICT', '第一阶段冠脉造影尚未完成，不能转行同台 PCI')
      }
      const report = this.#unit.diagnostics
        .readInpatientAngiographyReports(context, admission.id)
        .find(item => item.procedureId === primaryExecution.execution_id)
      if (!report || report.status === 'processing') {
        throw new InpatientError('INPATIENT_SURGERY_CONFLICT', '冠脉造影报告仍在生成中，请待造影报告出具后再确认同台转行 PCI')
      }
      const usableReport = report.status === 'final'
        || (report.status === 'partial'
          && (report.vessels.length > 0 || report.measurements.length > 0 || report.targetSite !== null || report.conclusion !== null))
      if (!usableReport) {
        throw new InpatientError('INPATIENT_SURGERY_CONFLICT', '本次冠脉造影未产出有效造影报告，不能直接转行同台 PCI，请仅完成造影结束本台手术')
      }
      const procedure = this.#procedure(context, input.procedureId, input.catalogVersion)
      if (!pciSelectionProcedureCodes.includes(procedure.coding.code)) {
        throw new InpatientError('INPATIENT_SURGERY_CONFLICT', '同台转行仅支持冠脉介入治疗（PCI）术式', 400)
      }
      const quality = this.#unit.cds.enforceClinicalQuality(context, {
        check: this.#unit.cds.evaluateInpatientPciPlanQuality(context, {
          admissionId: admission.id,
          reportReferences: [`DiagnosticReport/${report.id}`],
        }),
        operation: 'inpatient.surgery.convert-to-pci',
        override: input.clinicalOverride,
        patientId: admission.patientId,
        subjectReference: `Encounter/${admission.id}`,
      })
      const now = this.#unit.virtualTime(context)
      const conversionNote = input.note?.trim() || DEFAULT_AD_HOC_PCI_CONVERSION_NOTE
      const conversion = inpatientAdHocPciConversionSchema.parse({
        status: 'converted',
        procedure,
        convertedAt: now,
        convertedBy: context.actorId,
        practitionerRoleId: context.practitionerRoleId!,
        note: conversionNote,
        angiographyExecutionId: primaryExecution.execution_id,
        angiographyReportId: report.id,
      })
      this.#unit.surgeryRepo.updateRequestAdHocPci(context, {
        requestId: row.request_id,
        expectedVersion: row.version,
        adHocPciJson: JSON.stringify(conversion),
      })
      const effects: CommandEffect[] = [
        { kind: 'updated', reference: `InpatientSurgeryRequest/${row.request_id}`, versionId: String(row.version + 1) },
        ...quality.effects,
      ]
      this.#updateRequestProjection(
        context,
        row.request_id,
        'active',
        effects,
        `台内转行同台 PCI（${procedure.coding.code} ${procedure.coding.display}）：${conversionNote}`,
      )
      this.#pciSelection.prepareDraft(context, admission.id, row.request_id)
      this.#unit.billing.triggerAutomaticMaterialEstimate(context, admission.id, row.request_id, transaction, 'ad-hoc-pci')
      return {
        data: this.read(context, admission.id),
        effects,
        ...(quality.receipt === undefined ? {} : { clinicalQuality: quality.receipt }),
      }
    })
  }

  finalizeStandby(context: ActorContext, raw: unknown, idempotencyKey: string) {
    const input = inpatientSurgeryFinalizeStandbyInputSchema.parse(raw)
    return this.#unit.commands.execute({
      context,
      input,
      idempotencyKey,
      operation: 'inpatient.surgery.finalize-standby',
      expectedVersions: {},
      dataSchema: inpatientSurgerySchema,
      authorize: () => this.#authorize(context, input.admissionId, ['inpatient-doctor']),
    }, () => {
      this.#unit.assertNotArchived(context, input.admissionId)
      this.#unit.assertAdmitted(context, input.admissionId)
      const row = this.#requestRow(context, input)
      if (row.status !== 'standby-pci') {
        throw new InpatientError('INPATIENT_SURGERY_CONFLICT', '仅处于同台 PCI 待决策状态的申请可结束待机收口')
      }
      const pciExecution = this.#unit.surgeryRepo.findExecutionForStage(context, row.request_id, 'ad-hoc-pci')
      if (pciExecution) {
        throw new InpatientError('INPATIENT_SURGERY_IN_PROGRESS', '同台 PCI 已经开始或完成，不能通过待机收口结束')
      }
      const existingAdHoc = row.ad_hoc_pci_json === null
        ? undefined
        : inpatientAdHocPciConversionSchema.parse(JSON.parse(row.ad_hoc_pci_json))
      const explicitNote = input.note?.trim() || undefined
      if (existingAdHoc?.status === 'converted' && !explicitNote) {
        throw new InpatientError('INPATIENT_SURGERY_NOTE_REQUIRED', '放弃已确认转换的同台 PCI 计划须填写临床原因', 400)
      }
      const now = this.#unit.virtualTime(context)
      const finalNote = explicitNote ?? DEFAULT_STANDBY_FINALIZATION_NOTE
      const finalization = {
        actorId: context.actorId,
        practitionerRoleId: context.practitionerRoleId!,
        recordedAt: now,
        note: finalNote,
      }
      const nextAdHoc = existingAdHoc?.status === 'converted'
        ? inpatientAdHocPciConversionSchema.parse({
            ...existingAdHoc,
            status: 'cancelled',
            cancellation: finalization,
          })
        : existingAdHoc
      this.#unit.surgeryRepo.finalizeStandbyRequest(context, {
        requestId: row.request_id,
        expectedVersion: row.version,
        adHocPciJson: nextAdHoc === undefined ? null : JSON.stringify(nextAdHoc),
        standbyFinalizationJson: JSON.stringify(finalization),
      })
      const effects: CommandEffect[] = [
        { kind: 'updated', reference: `InpatientSurgeryRequest/${row.request_id}`, versionId: String(row.version + 1) },
      ]
      this.#unit.billing.releaseStageReservationsInTransaction(
        context,
        input.admissionId,
        row.request_id,
        'ad-hoc-pci',
        `已放弃同台 PCI：${finalNote}`,
        effects,
      )
      if (existingAdHoc?.status === 'converted') {
        this.#unit.billing.cancelStageMaterialEstimateInTransaction(context, input.admissionId, row.request_id, 'ad-hoc-pci', effects)
      }
      this.#updateRequestProjection(context, row.request_id, 'completed', effects, finalNote)
      if (row.preop_order_policy === 'stop-on-completion') {
        const primaryExecution = this.#unit.surgeryRepo.findExecutionForStage(context, row.request_id, 'primary')
        const procedureDisplay = primaryExecution
          ? inpatientProcedureItemSchema.parse(JSON.parse(primaryExecution.actual_procedure_json)).coding.display
          : inpatientProcedureItemSchema.parse(JSON.parse(row.planned_procedure_json)).coding.display
        this.#unit.pharmacy.requestStopInpatientOrdersForSurgeryCompletion(
          context,
          row.admission_id,
          row.request_id,
          primaryExecution?.execution_id ?? row.request_id,
          procedureDisplay,
          effects,
        )
      }
      return { data: this.read(context, input.admissionId), effects }
    })
  }

  execute(context: ActorContext, raw: unknown, idempotencyKey: string) {
    const input = inpatientSurgeryExecuteInputSchema.parse(raw)
    let completedEventPayload: {
      admissionId: string
      requestId: string
      executionId: string
      executionStage: SurgeryExecutionStage
      procedureCode: string
      procedureDisplay: string
      completedAt: string
    } | undefined
    const response = this.#unit.commands.execute({
      context,
      input,
      idempotencyKey,
      operation: 'inpatient.surgery.execute',
      expectedVersions: {},
      dataSchema: inpatientSurgerySchema,
      authorize: () => this.#authorize(context, input.admissionId, ['inpatient-doctor']),
    }, (transaction) => {
      const { row, stage, planned, partOfExecutionId } = this.#readyRequest(context, input)
      const effects: CommandEffect[] = []
      const actual = this.#procedure(context, input.procedureId, input.catalogVersion)
      const selections = input.materials.map((selection) => {
        if (selection.reservationId === undefined) return selection
        const reservation = this.#unit.billing.findInpatientMaterialReservation(
          context,
          input.admissionId,
          selection.reservationId,
        )
        if (!reservation) {
          throw new InpatientError('INPATIENT_RESERVATION_NOT_FOUND', '未找到本次住院的耗材预留', 404)
        }
        if (reservation.consumed_quantity !== 0 || reservation.quantity !== selection.quantity) {
          throw new InpatientError('INPATIENT_RESERVATION_CONFLICT', '一次性完成仍须按整笔原预留替换，请使用逐笔登记处理部分使用')
        }
        return { ...selection, expectedReservationVersion: reservation.version }
      })
      const activeRequestReservations = this.#unit.billing.listActiveStageReservationQuantities(
        context,
        input.admissionId,
        row.request_id,
        stage,
      )
      const { noteRequired, procedureChanged } = evaluateExecuteNoteRequirement({
        actual,
        planned,
        materials: selections,
        activeRequestReservations: activeRequestReservations.map(item => ({ id: item.reservation_id, quantity: item.quantity })),
        planBasis: this.#unit.billing.materialPlansForRequestFacts(context, input.admissionId, row.request_id, stage),
      })
      const explicitNote = input.note?.trim() || undefined
      if (noteRequired && !explicitNote) {
        throw new InpatientError(
          'INPATIENT_SURGERY_NOTE_REQUIRED',
          procedureChanged ? '实际术式偏离原计划术式，请填写变更原因' : '存在计划外耗材或未按本台预留完整消耗，请填写补录依据',
          400,
        )
      }
      const resolvedNote = explicitNote ?? DEFAULT_ROUTINE_EXECUTE_NOTE
      const execution = this.#createExecution(context, row, actual, resolvedNote, 'completed', effects, stage, partOfExecutionId)
      this.#billProcedure(context, execution, effects)
      for (const selection of selections) {
        this.#writeMaterial(context, execution, selection, explicitNote, effects)
      }
      for (const medication of input.medications ?? []) {
        this.#writeMedication(context, execution, medication, explicitNote, effects)
      }
      this.#billLinkedNursing(context, execution, effects)
      const completedAt = this.#finish(context, row, execution, resolvedNote, effects, transaction)
      completedEventPayload = {
        admissionId: input.admissionId,
        requestId: row.request_id,
        executionId: execution.execution_id,
        executionStage: stage,
        procedureCode: actual.coding.code,
        procedureDisplay: actual.coding.display,
        completedAt,
      }
      return { data: this.read(context, input.admissionId), effects }
    })
    if (completedEventPayload !== undefined) {
      this.#unit.events.publish(INPATIENT_SURGERY_COMPLETED_EVENT, completedEventPayload, context)
    }
    return response
  }

  start(context: ActorContext, raw: unknown, idempotencyKey: string) {
    const input = inpatientSurgeryStartInputSchema.parse(raw)
    return this.#unit.commands.execute({
      context,
      input,
      idempotencyKey,
      operation: 'inpatient.surgery.start',
      expectedVersions: {},
      dataSchema: inpatientSurgerySchema,
      authorize: () => this.#authorize(context, input.admissionId, ['inpatient-doctor']),
    }, () => {
      const { row, stage, planned, partOfExecutionId } = this.#readyRequest(context, input)
      const effects: CommandEffect[] = []
      const actual = this.#procedure(context, input.procedureId, input.catalogVersion)
      const explicitNote = input.note?.trim() || undefined
      if (!isSamePlannedProcedure(actual, planned) && !explicitNote) {
        throw new InpatientError('INPATIENT_SURGERY_NOTE_REQUIRED', '实际术式偏离原计划术式，请填写变更原因', 400)
      }
      this.#createExecution(context, row, actual, explicitNote ?? DEFAULT_ROUTINE_START_NOTE, 'in-progress', effects, stage, partOfExecutionId)
      this.#advanceRequest(context, row, effects)
      return { data: this.read(context, input.admissionId), effects }
    })
  }

  recordMaterial(context: ActorContext, raw: unknown, idempotencyKey: string) {
    const input = inpatientSurgeryRecordMaterialInputSchema.parse(raw)
    return this.#unit.commands.execute({
      context,
      input,
      idempotencyKey,
      operation: 'inpatient.surgery.record-material',
      expectedVersions: {},
      dataSchema: inpatientSurgerySchema,
      authorize: () => this.#authorize(context, input.admissionId, ['inpatient-doctor']),
    }, () => {
      const { request, execution } = this.#requireInProgressExecution(context, input)
      const effects: CommandEffect[] = []
      this.#writeMaterial(context, execution, input.material, input.note?.trim() || undefined, effects)
      this.#advanceRequest(context, request, effects)
      return { data: this.read(context, input.admissionId), effects }
    })
  }

  recordMedication(context: ActorContext, raw: unknown, idempotencyKey: string) {
    const input = inpatientSurgeryRecordMedicationInputSchema.parse(raw)
    return this.#unit.commands.execute({
      context,
      input,
      idempotencyKey,
      operation: 'inpatient.surgery.record-medication',
      expectedVersions: {},
      dataSchema: inpatientSurgerySchema,
      authorize: () => this.#authorize(context, input.admissionId, ['inpatient-doctor']),
    }, () => {
      const { request, execution } = this.#requireInProgressExecution(context, input)
      const effects: CommandEffect[] = []
      this.#writeMedication(context, execution, input.medication, input.note?.trim() || undefined, effects)
      this.#advanceRequest(context, request, effects)
      return { data: this.read(context, input.admissionId), effects }
    })
  }

  #requireInProgressExecution(
    context: ActorContext,
    input: { admissionId: string; requestId: string; expectedRequestVersion: number; executionId: string },
  ) {
    this.#unit.assertNotArchived(context, input.admissionId)
    this.#unit.assertAdmitted(context, input.admissionId)
    const request = this.#inProgressRequest(context, input)
    const execution = this.#unit.surgeryRepo.findExecutionById(context, input.admissionId, input.executionId)
    if (!execution || execution.request_id !== request.request_id || execution.status !== 'in-progress') {
      throw new InpatientError('INPATIENT_SURGERY_NOT_IN_PROGRESS', '须引用本次住院正在进行的手术')
    }
    return { request, execution }
  }

  supplementMaterial(context: ActorContext, raw: unknown, idempotencyKey: string) {
    const input = inpatientSurgerySupplementMaterialInputSchema.parse(raw)
    return this.#unit.commands.execute({
      context,
      input,
      idempotencyKey,
      operation: 'inpatient.surgery.supplement-material',
      expectedVersions: {},
      dataSchema: inpatientSurgerySchema,
      authorize: () => this.#authorize(context, input.admissionId, ['inpatient-doctor']),
    }, () => {
      this.#unit.assertNotArchived(context, input.admissionId)
      const admission = this.#unit.admissionBinding(context, input.admissionId)
      if (admission.financialStatus !== 'open') {
        throw new InpatientError('INPATIENT_ACCOUNT_SETTLED', '已结算住院账户不能补登记耗材')
      }
      if (admission.status !== 'admitted') {
        throw new InpatientError('INPATIENT_STATE_CONFLICT', '仅在院患者可以补登记术后耗材')
      }
      const request = this.#requestRow(context, input)
      const execution = this.#unit.surgeryRepo.findExecutionById(context, input.admissionId, input.executionId)
      if (!['completed', 'standby-pci'].includes(request.status) || !execution || execution.request_id !== request.request_id || execution.status !== 'completed') {
        throw new InpatientError('INPATIENT_SURGERY_NOT_COMPLETED', '须引用本次住院已完成的原手术')
      }
      const effects: CommandEffect[] = []
      this.#writeMaterial(context, execution, input.material, input.note, effects, {
        addendumCharge: input.expectedCharge,
        recordingKind: 'postoperative-addendum',
      })
      this.#advanceRequest(context, request, effects)
      return { data: this.read(context, input.admissionId), effects }
    })
  }

  correctMaterial(context: ActorContext, raw: unknown, idempotencyKey: string) {
    const input = inpatientSurgeryCorrectMaterialInputSchema.parse(raw)
    return this.#unit.commands.execute({
      context,
      input,
      idempotencyKey,
      operation: 'inpatient.surgery.correct-material',
      expectedVersions: {},
      dataSchema: inpatientSurgerySchema,
      authorize: () => this.#authorize(context, input.admissionId, ['inpatient-doctor']),
    }, () => {
      this.#unit.assertNotArchived(context, input.admissionId)
      const request = this.#requestRow(context, input)
      const execution = this.#unit.surgeryRepo.findExecutionById(context, input.admissionId, input.executionId)
      const admission = this.#unit.admissionBinding(context, input.admissionId)
      if (admission.financialStatus !== 'open') {
        throw new InpatientError('INPATIENT_ACCOUNT_SETTLED', '已结算住院账户不能更正临床耗材记录')
      }
      if (!execution || execution.request_id !== request.request_id) {
        throw new InpatientError('INPATIENT_SURGERY_NOT_FOUND', '未找到本次住院的手术', 404)
      }
      const effects: CommandEffect[] = []
      this.#applyCorrection(context, input, execution, effects)
      this.#advanceRequest(context, request, effects)
      return { data: this.read(context, input.admissionId), effects }
    })
  }

  #applyCorrection(
    context: ActorContext,
    input: z.infer<typeof inpatientSurgeryCorrectMaterialInputSchema>,
    execution: SurgeryExecutionRow,
    effects: CommandEffect[],
    replacementSnapshot?: z.infer<typeof inpatientMaterialItemSchema>,
  ) {
    const material = this.#unit.catalogRepository.findInpatientSurgeryMaterial(
      context.workspaceId,
      context.epoch,
      execution.execution_id,
      input.materialUseId,
    )
    if (!material) {
      throw new InpatientError('INPATIENT_MATERIAL_USE_NOT_FOUND', '未找到本手术的耗材使用', 404)
    }
    if (this.#unit.surgeryRepo.hasMaterialCorrection(context, input.materialUseId)) {
      throw new InpatientError('INPATIENT_MATERIAL_USE_CORRECTED', '该使用已更正，请核对当前有效记录')
    }
    const record = this.#unit.surgeryRepo.findMaterialRecord(context, input.materialUseId)
    const charge = this.#unit.billing
      .listInpatientChargeLookupByKind(context, input.admissionId, 'material')
      .find(item => item.source_id === input.materialUseId)
    if (!charge) {
      throw new InpatientError('INPATIENT_MATERIAL_CHARGE_MISSING', '原耗材费用缺失，须先核实账务')
    }
    const now = this.#unit.virtualTime(context)
    const existingReversalId = this.#unit.billing.findInpatientChargeReversalId(context, input.admissionId, charge.charge_id)
    const reversalId = existingReversalId ?? this.#unit.billing.reverseInpatientCharge(context, {
      admissionId: input.admissionId,
      chargeId: charge.charge_id,
      expectedChargeVersion: charge.version,
      reason: input.note,
      serviceDate: shanghaiBusinessDate(now),
      virtualTime: now,
    }, effects)
    let replacement = input.replacement
    const reservationId = record?.reservation_id ?? null
    if (reservationId !== null) {
      const reservation = this.#unit.billing.findInpatientMaterialReservationById(context, reservationId)
      if (!reservation || reservation.consumed_quantity < material.quantity) {
        throw new InpatientError('INPATIENT_RESERVATION_CONFLICT', '原预留消耗与使用不一致，须先核实')
      }
      if (replacement?.reservationId === reservationId) {
        if (replacement.expectedReservationVersion !== reservation.version) {
          throw new InpatientError('INPATIENT_RESERVATION_CONFLICT', '原预留版本已变化，请重新核对')
        }
        // 同一事务先退回原消耗；替换继续使用刚核实的预留及其内部新版本。
        replacement = { ...replacement, expectedReservationVersion: reservation.version + 1 }
      }
      const released = reservation.status === 'released' || reservation.release_reason !== null
      this.#unit.billing.restoreInpatientMaterialReservation(context, {
        reservationId,
        expectedVersion: reservation.version,
        quantity: material.quantity,
        released,
        fallbackReleaseReason: '术后更正收拢本手术未使用预留余量',
      }, effects)
    }
    const replacementId = replacement === undefined
      ? null
      : this.#writeMaterial(context, execution, replacement, input.note, effects, {
          restoredReservationId: reservationId ?? undefined,
          frozenItem: replacementSnapshot,
          recordingKind: record?.recording_kind ?? 'initial',
        })
    const correctionId = uuidv7()
    this.#unit.surgeryRepo.insertMaterialCorrection(context, {
      correctionId,
      materialUseId: input.materialUseId,
      replacementUseId: replacementId,
      originalChargeId: charge.charge_id,
      reversalChargeId: reversalId,
      recordedAt: now,
      recordedBy: context.actorId,
      practitionerRoleId: context.practitionerRoleId!,
      note: input.note,
    })
    const procedure = this.#unit.fhir.read(context, 'Procedure', execution.execution_id)
    const updated = this.#unit.fhir.updateProjection(
      context,
      { ...procedure, note: [...z.array(z.object({ text: z.string() })).parse(procedure.note ?? []), { text: input.note }] },
      procedure.meta!.versionId!,
    )
    effects.push(
      { kind: 'created', reference: `InpatientSurgeryMaterialCorrection/${correctionId}`, versionId: '1' },
      { kind: 'updated', reference: `Procedure/${execution.execution_id}`, versionId: updated.meta!.versionId! },
    )
  }

  complete(context: ActorContext, raw: unknown, idempotencyKey: string) {
    const input = inpatientSurgeryCompleteInputSchema.parse(raw)
    let completedEventPayload: {
      admissionId: string
      requestId: string
      executionId: string
      executionStage: SurgeryExecutionStage
      procedureCode: string
      procedureDisplay: string
      completedAt: string
    } | undefined
    const response = this.#unit.commands.execute({
      context,
      input,
      idempotencyKey,
      operation: 'inpatient.surgery.complete',
      expectedVersions: {},
      dataSchema: inpatientSurgerySchema,
      authorize: () => this.#authorize(context, input.admissionId, ['inpatient-doctor']),
    }, (transaction) => {
      this.#unit.assertNotArchived(context, input.admissionId)
      this.#unit.assertAdmitted(context, input.admissionId)
      const request = this.#inProgressRequest(context, input)
      const execution = this.#unit.surgeryRepo.findExecutionById(context, input.admissionId, input.executionId)
      if (!execution || execution.request_id !== request.request_id || execution.status !== 'in-progress') {
        throw new InpatientError('INPATIENT_SURGERY_NOT_IN_PROGRESS', '须完成本次住院正在进行的原手术')
      }
      const stage = execution.execution_stage
      const effects: CommandEffect[] = []
      const explicitNote = input.note?.trim() || undefined
      let resolvedNote = explicitNote
      if (input.reconciliation) {
        const { reconciliation, ...common } = input
        const { expectedFingerprint, ...draft } = reconciliation
        const planned = this.#completionPlan(context, { ...common, ...draft })
        const { preview } = planned
        resolvedNote = planned.resolvedNote
        if (preview.fingerprint !== expectedFingerprint) {
          throw new InpatientError('INPATIENT_SURGERY_REVIEW_CONFLICT', '核实依据已变化，请重新预览差额后确认')
        }
        // 同一预留的减少先退回余量，随后才可按其他冻结依据增加。
        for (const row of preview.materials.toSorted((left, right) => left.deltaQuantity - right.deltaQuantity)) {
          const selection = {
            materialId: row.item.id,
            catalogVersion: row.item.version,
            ...(row.reservationId === null ? {} : { reservationId: row.reservationId }),
          }
          if (row.deltaQuantity > 0) {
            const reservation = this.#unit.billing.reservations(context, input.admissionId).reservations
              .find(item => item.id === row.reservationId)
            this.#writeMaterial(context, execution, {
              ...selection,
              quantity: row.deltaQuantity,
              ...(reservation ? { expectedReservationVersion: reservation.version } : {}),
            }, resolvedNote, effects, { frozenItem: row.item })
          } else if (row.deltaQuantity < 0) {
            const snapshot = this.read(context, input.admissionId).inProgress.find(item => item.id === input.executionId)!
            const uses = row.materialUseIds.map(id => snapshot.materials.find(item => item.id === id)!)
            for (const { materialUseId, quantity } of materialReductions(uses, row.quantity)) {
              const reservation = this.#unit.billing.reservations(context, input.admissionId).reservations
                .find(item => item.id === row.reservationId)
              this.#applyCorrection(context, {
                ...common,
                note: resolvedNote,
                materialUseId,
                ...(quantity === 0 ? {} : {
                  replacement: {
                    ...selection,
                    quantity,
                    ...(reservation ? { expectedReservationVersion: reservation.version } : {}),
                  },
                }),
              }, execution, effects, row.item)
            }
          }
        }
        for (const selected of reconciliation.releaseReservations) {
          const reservation = this.#unit.billing.reservations(context, input.admissionId).reservations
            .find(item => item.id === selected.reservationId)!
          this.#unit.billing.finalizeInpatientMaterialReservation(context, {
            reservationId: reservation.id,
            expectedVersion: reservation.version,
            releaseReason: resolvedNote,
          }, effects)
        }
      } else if (!resolvedNote) {
        const currentExecution = this.read(context, input.admissionId).inProgress
          .find(item => item.id === input.executionId && item.requestId === input.requestId)!
        const plannedProcedure = stage === 'ad-hoc-pci' && request.ad_hoc_pci_json !== null
          ? inpatientAdHocPciConversionSchema.parse(JSON.parse(request.ad_hoc_pci_json)).procedure
          : inpatientProcedureItemSchema.parse(JSON.parse(request.planned_procedure_json))
        const allReservations = this.#unit.billing.reservations(context, input.admissionId).reservations
        const requestReservationIds = new Set(
          allReservations
            .filter(item => item.requestId === input.requestId && (item.surgeryStage ?? 'primary') === stage)
            .map(item => item.id),
        )
        const hasUnusedReservation = allReservations.some(item =>
          item.requestId === input.requestId
          && (item.surgeryStage ?? 'primary') === stage
          && item.status === 'reserved'
          && (item.remainingQuantity ?? item.quantity - item.consumedQuantity) > 0,
        )
        const activeHistory = currentExecution.materialHistory.filter(use => use.correction === null)
        const notePolicy = evaluateCompletionNoteRequirement({
          finalMaterials: activeHistory.map(use => ({
            materialId: use.item.id,
            catalogVersion: use.item.version,
            quantity: use.quantity,
            deltaQuantity: 0,
            reservationId: use.reservationId,
          })),
          requestReservationIds,
          hasUnusedReservation,
          planBasis: this.#unit.billing.materialPlansForRequestFacts(context, input.admissionId, input.requestId, stage),
          samePlannedProcedure: isSamePlannedProcedure(currentExecution.actualProcedure, plannedProcedure),
        })
        if (notePolicy.noteRequired) {
          throw new InpatientError('INPATIENT_SURGERY_NOTE_REQUIRED', '存在未消耗本台预留或未核实的术前清单差异，请填写核实说明', 400)
        }
        resolvedNote = notePolicy.defaultNote
      }
      const actual = inpatientProcedureItemSchema.parse(JSON.parse(execution.actual_procedure_json))
      const completedAt = this.#finish(context, request, execution, resolvedNote, effects, transaction, Boolean(explicitNote))
      completedEventPayload = {
        admissionId: input.admissionId,
        requestId: request.request_id,
        executionId: execution.execution_id,
        executionStage: stage,
        procedureCode: actual.coding.code,
        procedureDisplay: actual.coding.display,
        completedAt,
      }
      const retained = this.#unit.billing.reservations(context, input.admissionId).reservations
        .filter(item => item.requestId === input.requestId && (item.surgeryStage ?? 'primary') === stage && item.status === 'reserved')
      return {
        data: this.read(context, input.admissionId),
        effects,
        warnings: retained.map(item => `未选择释放的原预留已保留：${item.id}，余量 ${item.remainingQuantity} ${item.unit ?? '单位未确认'}`),
      }
    })
    if (completedEventPayload !== undefined) {
      this.#unit.events.publish(INPATIENT_SURGERY_COMPLETED_EVENT, completedEventPayload, context)
    }
    return response
  }

  previewCompletion(context: ActorContext, raw: unknown) {
    const input = inpatientSurgeryCompletionReviewInputSchema.parse(raw)
    this.#authorize(context, input.admissionId, ['inpatient-doctor'])
    return this.#completionPlan(context, input).preview
  }

  #completionPlan(context: ActorContext, input: z.infer<typeof inpatientSurgeryCompletionReviewInputSchema>) {
    this.#unit.assertNotArchived(context, input.admissionId)
    this.#unit.assertAdmitted(context, input.admissionId)
    const request = this.#inProgressRequest(context, input)
    const execution = this.read(context, input.admissionId).inProgress
      .find(item => item.id === input.executionId && item.requestId === input.requestId)
    if (!execution) {
      throw new InpatientError('INPATIENT_SURGERY_NOT_IN_PROGRESS', '须核实本次住院正在进行的原手术')
    }
    const stage: SurgeryExecutionStage = execution.executionStage ?? 'primary'
    const plannedProcedure = stage === 'ad-hoc-pci' && request.ad_hoc_pci_json !== null
      ? inpatientAdHocPciConversionSchema.parse(JSON.parse(request.ad_hoc_pci_json)).procedure
      : inpatientProcedureItemSchema.parse(JSON.parse(request.planned_procedure_json))
    const frozen = this.#unit.billing.listInpatientMaterialReservationSnapshots(context, input.admissionId)
    const reservationItems: Record<string, z.infer<typeof inpatientMaterialItemSchema>> = {}
    for (const row of frozen) {
      const historical = execution.materialHistory.filter(use => use.reservationId === row.reservation_id)
      const snapshot = row.material_snapshot_json !== null
        ? inpatientMaterialItemSchema.parse(JSON.parse(row.material_snapshot_json))
        : historical.length > 0 && historical.every(use => JSON.stringify(use.item) === JSON.stringify(historical[0]!.item))
          ? historical[0]!.item
          : undefined
      if (snapshot) reservationItems[row.reservation_id] = snapshot
    }
    const materialUseIds = new Set(
      this.#unit.catalogRepository
        .listInpatientSurgeryMaterialsByExecution(context.workspaceId, context.epoch, input.executionId)
        .map(item => item.material_use_id),
    )
    const chargeLookup = this.#unit.billing.listInpatientChargeLookupByKind(context, input.admissionId, 'material')
    const charges: MaterialChargeBasis = Object.fromEntries(
      chargeLookup
        .filter(row => materialUseIds.has(row.source_id))
        .map(row => [row.source_id, {
          chargeId: row.charge_id,
          version: row.version,
          amountFen: row.amount_fen,
          reversalId: row.reversal_id,
        }]),
    )
    const catalog = this.catalog(context)
    const linked = linkedNursingForProcedureId(catalog.nursingBindings, execution.actualProcedure.id)
    const sameSessionNursingIncluded = stage === 'ad-hoc-pci'
      && linked !== undefined
      && this.#primaryHasBilledNursingService(context, input.requestId, linked.serviceId)
    const willEnterStandbyPci = stage === 'primary'
      && request.standby_ad_hoc_pci === 1
      && isCoronaryAngiographyProcedureCode(execution.actualProcedure.coding.code)
    const autoStopPreopOrders = !willEnterStandbyPci && request.preop_order_policy === 'stop-on-completion'
      ? this.#unit.pharmacy.previewAutoStopPreopOrders(context, input.admissionId, input.requestId)
      : []
    return planSurgeryCompletion(
      input,
      execution,
      plannedProcedure,
      catalog,
      this.#unit.billing.reservations(context, input.admissionId),
      reservationItems,
      charges,
      {
        workspaceId: context.workspaceId,
        epoch: context.epoch,
        actorId: context.actorId,
        practitionerRoleId: context.practitionerRoleId!,
      },
      this.#unit.billing.materialPlansForRequestFacts(context, input.admissionId, input.requestId, stage),
      {
        executionStage: stage,
        sameSessionNursingIncluded,
        preopOrderPolicy: request.preop_order_policy,
        autoStopPreopOrders,
      },
    )
  }

  #readyRequest(context: ActorContext, input: { admissionId: string; requestId: string; expectedRequestVersion: number }) {
    this.#unit.assertNotArchived(context, input.admissionId)
    this.#unit.assertAdmitted(context, input.admissionId)
    const row = this.#requestRow(context, input)
    if (row.status === 'ready') {
      if (row.preop_check_json === null || row.consent_confirmation_json === null) {
        throw new InpatientError('INPATIENT_SURGERY_NOT_READY', '术前检查核对与已签署知情同意确认均须完成')
      }
      if (this.#unit.surgeryRepo.findExecutionForStage(context, row.request_id, 'primary')) {
        throw new InpatientError('INPATIENT_SURGERY_IN_PROGRESS', '手术已经开始，请逐笔登记并完成原手术')
      }
      return {
        row,
        stage: 'primary' as const,
        planned: inpatientProcedureItemSchema.parse(JSON.parse(row.planned_procedure_json)),
        partOfExecutionId: undefined as string | undefined,
      }
    }
    if (row.status === 'standby-pci' && row.standby_ad_hoc_pci === 1) {
      if (row.preop_check_json === null || row.consent_confirmation_json === null) {
        throw new InpatientError('INPATIENT_SURGERY_NOT_READY', '原术前检查核对或联合知情同意书缺失')
      }
      const adHoc = row.ad_hoc_pci_json === null
        ? undefined
        : inpatientAdHocPciConversionSchema.parse(JSON.parse(row.ad_hoc_pci_json))
      if (adHoc?.status !== 'converted') {
        throw new InpatientError('INPATIENT_SURGERY_NOT_READY', '请先确认同台转行 PCI 术式后再开始第二阶段手术')
      }
      if (this.#unit.surgeryRepo.findExecutionForStage(context, row.request_id, 'ad-hoc-pci')) {
        throw new InpatientError('INPATIENT_SURGERY_IN_PROGRESS', '同台 PCI 已经开始，请逐笔登记并完成原手术')
      }
      return {
        row,
        stage: 'ad-hoc-pci' as const,
        planned: adHoc.procedure,
        partOfExecutionId: adHoc.angiographyExecutionId,
      }
    }
    if (!['requested', 'ready', 'standby-pci'].includes(row.status)) {
      throw new InpatientError('INPATIENT_SURGERY_CONFLICT', '手术申请状态已变化')
    }
    throw new InpatientError('INPATIENT_SURGERY_NOT_READY', '术前检查核对与已签署知情同意确认均须完成')
  }

  #createExecution(
    context: ActorContext,
    row: SurgeryRequestRow,
    actual: z.infer<typeof inpatientProcedureItemSchema>,
    note: string,
    status: 'in-progress' | 'completed',
    effects: CommandEffect[],
    stage: SurgeryExecutionStage = 'primary',
    partOfExecutionId?: string,
  ): SurgeryExecutionRow {
    const admission = this.#unit.admissionBinding(context, row.admission_id)
    const id = uuidv7()
    const now = this.#unit.virtualTime(context)
    this.#unit.surgeryRepo.insertExecution(context, {
      executionId: id,
      requestId: row.request_id,
      admissionId: admission.id,
      executionStage: stage,
      actualProcedureJson: JSON.stringify(actual),
      performedAt: now,
      performedBy: context.actorId,
      practitionerRoleId: context.practitionerRoleId!,
      organizationId: admission.organizationId,
      note,
      status,
      completedAt: status === 'completed' ? now : null,
    })
    this.#unit.fhir.createProjection(context, {
      resourceType: 'Procedure',
      id,
      status,
      code: { coding: [clinicalCoding(actual.coding)], text: actual.coding.display },
      subject: { reference: `Patient/${admission.patientId}` },
      encounter: { reference: `Encounter/${admission.id}` },
      basedOn: [{ reference: `ServiceRequest/${row.request_id}` }],
      ...(partOfExecutionId === undefined ? {} : { partOf: [{ reference: `Procedure/${partOfExecutionId}` }] }),
      occurrenceDateTime: now,
      recorded: now,
      performer: [{
        actor: { reference: `PractitionerRole/${context.practitionerRoleId}` },
        onBehalfOf: { reference: `Organization/${admission.organizationId}` },
      }],
      note: [{ text: note }],
    })
    effects.push({ kind: 'created', reference: `Procedure/${id}`, versionId: '1' })
    return this.#unit.surgeryRepo.findExecutionById(context, row.admission_id, id)!
  }

  #billProcedure(context: ActorContext, execution: SurgeryExecutionRow, effects: CommandEffect[]): void {
    const actual = inpatientProcedureItemSchema.parse(JSON.parse(execution.actual_procedure_json))
    const now = this.#unit.virtualTime(context)
    this.#unit.billing.recordInpatientCharge(context, {
      admissionId: execution.admission_id,
      organizationId: execution.organization_id,
      kind: 'surgery',
      sourceId: execution.execution_id,
      amountFen: actual.chargeDefinition.priceFen,
      serviceDate: shanghaiBusinessDate(now),
      virtualTime: now,
      label: actual.coding.display,
      coverageJson: JSON.stringify({
        code: `synthetic-inpatient-surgery:${actual.id}`,
        version: `item-v${actual.version}`,
        included: true,
        priorSelfPayBps: 0,
      }),
    }, effects)
  }

  #primaryHasBilledNursingService(context: RepositoryContext, requestId: string, serviceId: string): boolean {
    const linkedJson = this.#unit.surgeryRepo.findPrimaryCompletedLinkedNursingJson(context, requestId)
    if (!linkedJson) return false
    return storedLinkedNursingSchema.parse(JSON.parse(linkedJson)).serviceId === serviceId
  }

  #billLinkedNursing(context: ActorContext, execution: SurgeryExecutionRow, effects: CommandEffect[]): void {
    const actual = inpatientProcedureItemSchema.parse(JSON.parse(execution.actual_procedure_json))
    const { bindings, configByServiceId } = this.#readNursingBindings(context)
    const linked = linkedNursingForProcedureId(bindings, actual.id)
    if (!linked) return
    if (execution.execution_stage === 'ad-hoc-pci' && this.#primaryHasBilledNursingService(context, execution.request_id, linked.serviceId)) {
      this.#unit.surgeryRepo.markExecutionSameSessionNursingIncluded(context, execution.execution_id)
      return
    }
    const now = this.#unit.virtualTime(context)
    const stored = storedLinkedNursingSchema.parse({
      serviceId: linked.serviceId,
      serviceVersion: linked.serviceVersion,
      display: linked.display,
      unit: linked.unit,
      amountFen: linked.priceFen,
    })
    this.#unit.surgeryRepo.updateExecutionLinkedNursing(context, execution.execution_id, JSON.stringify(stored))
    const coverageJson = freezeCatalogCoverageJson(
      `synthetic-inpatient-service:${linked.serviceId}`,
      `item-v${linked.serviceVersion}`,
      readConfigInsuranceCoverage(configByServiceId.get(linked.serviceId)),
    )
    this.#unit.billing.recordInpatientCharge(context, {
      admissionId: execution.admission_id,
      organizationId: execution.organization_id,
      kind: 'service',
      sourceId: execution.execution_id,
      amountFen: linked.priceFen,
      serviceDate: shanghaiBusinessDate(now),
      virtualTime: now,
      label: `${linked.display}（${actual.coding.display}）`,
      coverageJson,
    }, effects)
  }

  #finish(
    context: ActorContext,
    request: SurgeryRequestRow,
    execution: SurgeryExecutionRow,
    note: string,
    effects: CommandEffect[],
    transaction: CommandTransaction,
    explicitNote = true,
  ): string {
    const now = this.#unit.virtualTime(context)
    if (execution.status === 'in-progress') {
      this.#billProcedure(context, execution, effects)
      this.#billLinkedNursing(context, execution, effects)
    }
    const actual = inpatientProcedureItemSchema.parse(JSON.parse(execution.actual_procedure_json))
    const enterStandbyPci = execution.execution_stage === 'primary'
      && request.standby_ad_hoc_pci === 1
      && isCoronaryAngiographyProcedureCode(actual.coding.code)
    const nextRequestStatus = enterStandbyPci ? 'standby-pci' : 'completed'
    const executionNote = execution.status === 'in-progress'
      ? mergeExecutionCompletionNote(execution.note, note, explicitNote)
      : note
    this.#unit.surgeryRepo.completeInProgressExecution(context, execution.execution_id, now, executionNote)
    this.#unit.surgeryRepo.updateRequestStatusVersioned(context, request.request_id, request.version, nextRequestStatus)
    if (execution.status === 'in-progress') {
      const procedure = this.#unit.fhir.read(context, 'Procedure', execution.execution_id)
      const updated = this.#unit.fhir.updateProjection(
        context,
        { ...procedure, status: 'completed', note: [...z.array(z.object({ text: z.string() })).parse(procedure.note ?? []), { text: note }] },
        procedure.meta!.versionId!,
      )
      effects.push({ kind: 'updated', reference: `Procedure/${execution.execution_id}`, versionId: updated.meta!.versionId! })
    }
    effects.push({ kind: 'updated', reference: `InpatientSurgeryRequest/${request.request_id}`, versionId: String(request.version + 1) })
    if (!enterStandbyPci) {
      this.#updateRequestProjection(context, request.request_id, 'completed', effects)
      if (request.preop_order_policy === 'stop-on-completion') {
        this.#unit.pharmacy.requestStopInpatientOrdersForSurgeryCompletion(
          context,
          request.admission_id,
          request.request_id,
          execution.execution_id,
          actual.coding.display,
          effects,
        )
      }
    }
    this.#unit.diagnostics.scheduleInpatientAngiography(context, request.admission_id, execution.execution_id, transaction)
    return now
  }

  #advanceRequest(context: ActorContext, row: SurgeryRequestRow, effects: CommandEffect[]): void {
    this.#unit.surgeryRepo.bumpRequestVersion(context, row.request_id, row.version)
    effects.push({ kind: 'updated', reference: `InpatientSurgeryRequest/${row.request_id}`, versionId: String(row.version + 1) })
  }

  #writeMaterial(
    context: ActorContext,
    execution: SurgeryExecutionRow,
    selection: z.infer<typeof inpatientSurgeryMaterialSelectionSchema>,
    note: string | undefined,
    effects: CommandEffect[],
    {
      restoredReservationId,
      frozenItem,
      addendumCharge,
      recordingKind = 'initial',
    }: {
      restoredReservationId?: string | undefined
      frozenItem?: z.infer<typeof inpatientMaterialItemSchema> | undefined
      recordingKind?: z.infer<typeof inpatientSurgeryMaterialHistorySchema>['recordingKind']
      addendumCharge?: z.infer<typeof inpatientSurgerySupplementMaterialInputSchema>['expectedCharge']
    } = {},
  ): string {
    const reservation = selection.reservationId === undefined
      ? undefined
      : this.#unit.billing.findInpatientMaterialReservation(context, execution.admission_id, selection.reservationId)
    if (selection.reservationId !== undefined && !reservation) {
      throw new InpatientError('INPATIENT_RESERVATION_NOT_FOUND', '未找到本次住院的耗材预留', 404)
    }
    if (reservation && (
      (reservation.status !== 'reserved' && !(reservation.status === 'released' && reservation.reservation_id === restoredReservationId))
      || reservation.version !== selection.expectedReservationVersion
      || reservation.material_id !== selection.materialId
      || reservation.catalog_version !== selection.catalogVersion
      || reservation.quantity - reservation.consumed_quantity < selection.quantity
      || (reservation.request_id !== null && (reservation.request_id !== execution.request_id || reservation.surgery_stage !== execution.execution_stage))
    )) {
      throw new InpatientError('INPATIENT_RESERVATION_CONFLICT', '预留余量、产品、版本或手术归属已变化，请重新核对')
    }
    const explicitNote = note?.trim() || undefined
    if (!explicitNote && (!reservation || reservation.request_id !== execution.request_id || reservation.surgery_stage !== execution.execution_stage)) {
      throw new InpatientError('INPATIENT_SURGERY_NOTE_REQUIRED', '计划外耗材或非本台手术预留使用须填写临床原因', 400)
    }
    const resolvedNote = explicitNote ?? formatPlannedReservationMaterialNote(reservation!.reason)
    const current = this.#unit.readSurgeryCatalogProceduresAndMaterials(context).materials
      .find(item => item.id === selection.materialId && item.version === selection.catalogVersion)
    if (!frozenItem && (!current || !('chargeDefinition' in current))) {
      throw new InpatientError('CATALOG_CONFLICT', '耗材目录、版本或计价单位不可用')
    }
    const basis = frozenItem ?? inpatientMaterialItemSchema.parse(current)
    if (addendumCharge && reservation) {
      const frozen = reservation.material_snapshot_json === null
        ? undefined
        : inpatientMaterialItemSchema.parse(JSON.parse(reservation.material_snapshot_json))
      if (
        !frozen
        || frozen.id !== basis.id
        || frozen.version !== basis.version
        || frozen.chargeDefinition.id !== basis.chargeDefinition.id
        || frozen.chargeDefinition.unit !== basis.chargeDefinition.unit
      ) {
        throw new InpatientError('INPATIENT_RESERVATION_CONFLICT', '预留的冻结收费依据不完整或与当前目录不一致，请核对后按当前目录登记额外使用')
      }
    }
    const item = reservation
      ? { ...basis, chargeDefinition: { ...basis.chargeDefinition, priceFen: reservation.price_fen } }
      : basis
    if (addendumCharge && (
      addendumCharge.id !== item.chargeDefinition.id
      || addendumCharge.priceFen !== item.chargeDefinition.priceFen
      || addendumCharge.unit !== item.chargeDefinition.unit
    )) {
      throw new InpatientError('CATALOG_CONFLICT', '耗材计费依据已变化，请刷新并重新核对新增费用')
    }
    const id = uuidv7()
    const now = this.#unit.virtualTime(context)
    const amountFen = z.number().int().nonnegative().safe().parse(item.chargeDefinition.priceFen * selection.quantity)
    this.#unit.catalogRepository.insertInpatientSurgeryMaterial(context.workspaceId, context.epoch, {
      materialUseId: id,
      executionId: execution.execution_id,
      itemJson: JSON.stringify(item),
      quantity: selection.quantity,
      amountFen,
    })
    this.#unit.surgeryRepo.insertMaterialRecord(context, {
      materialUseId: id,
      reservationId: selection.reservationId ?? null,
      recordedAt: now,
      recordedBy: context.actorId,
      practitionerRoleId: context.practitionerRoleId!,
      note: resolvedNote,
      recordingKind,
    })
    if (reservation) {
      const consumed = reservation.consumed_quantity + selection.quantity
      const replaced = consumed === reservation.quantity
      this.#unit.billing.consumeInpatientMaterialReservation(context, {
        reservationId: reservation.reservation_id,
        expectedVersion: reservation.version,
        consumedQuantity: consumed,
        status: replaced ? 'replaced' : reservation.status,
        materialUseId: replaced ? id : null,
      }, effects)
    }
    this.#unit.billing.recordInpatientCharge(context, {
      admissionId: execution.admission_id,
      organizationId: execution.organization_id,
      kind: 'material',
      sourceId: id,
      serviceDate: shanghaiBusinessDate(now),
      virtualTime: now,
      amountFen,
      label: item.display,
      coverageJson: JSON.stringify({
        code: `synthetic-inpatient-material:${item.id}`,
        version: `item-v${item.version}`,
        included: false,
        priorSelfPayBps: 0,
      }),
    }, effects)
    effects.push({ kind: 'created', reference: `InpatientSurgeryMaterial/${id}`, versionId: '1' })
    return id
  }

  #writeMedication(
    context: ActorContext,
    execution: SurgeryExecutionRow,
    selection: z.infer<typeof inpatientSurgeryMedicationSelectionSchema>,
    note: string | undefined,
    effects: CommandEffect[],
  ): string {
    const admission = this.#unit.admissionBinding(context, execution.admission_id)
    const { medications, configByItemId } = this.#readBaseStockMedications(context)
    const item = medications.find(
      candidate => candidate.id === selection.medicationId && candidate.version === selection.catalogVersion,
    )
    if (!item) throw new InpatientError('CATALOG_CONFLICT', '台内基数药目录或版本无效')
    const safetyDose = surgicalMedicationSafetyDose(item, selection.doseText, selection.quantity)
    const candidate = {
      catalogItemId: item.id,
      code: item.code,
      display: item.display,
      pharmacologyClasses: item.safety?.pharmacologyClasses ?? this.#unit.cds.medicationClasses(context, item.id),
      doseLimits: item.safety?.doseLimits,
      doseText: safetyDose,
      frequencyCode: 'ONCE',
    }
    const redLineCheck = () => {
      const check = this.#unit.cds.evaluateInpatientOrderQuality(context, {
        admissionId: admission.id,
        patientId: admission.patientId,
        medication: candidate,
        active: [],
        skipRenal: true,
      })
      return check.redLines.length > 0 ? check : undefined
    }
    const validation = validateSurgicalMedicationSelection(item, selection)
    if (!validation.ok) {
      if (validation.reason === 'MEDICATION_ROUTE_NOT_ALLOWED') {
        throw new InpatientError('CATALOG_CONFLICT', '给药途径不符合台内基数药允许范围', 409, 'MEDICATION_ROUTE_NOT_ALLOWED', redLineCheck())
      }
      throw new InpatientError('CATALOG_CONFLICT', '剂量、单位或每次数量不符合台内基数药目录', 409, 'MEDICATION_DOSAGE_NOT_ALLOWED', redLineCheck())
    }
    const check = redLineCheck()
    if (check?.redLines.some(line => line.code === 'MEDICATION_ALLERGY_CONFLICT')) {
      throw new InpatientError('CATALOG_CONFLICT', '药品与已确认的有效药物过敏冲突', 409, 'MEDICATION_ALLERGY_CONFLICT', check)
    }
    const id = uuidv7()
    const administrationId = uuidv7()
    const now = this.#unit.virtualTime(context)
    const resolvedNote = note?.trim() || DEFAULT_INTRAOPERATIVE_MEDICATION_NOTE
    const amountFen = z.number().int().nonnegative().safe().parse(item.priceFen * selection.quantity)
    this.#unit.pharmacy.insertInpatientSurgeryMedication(context, {
      medicationUseId: id,
      executionId: execution.execution_id,
      administrationId,
      medicationId: item.id,
      catalogVersion: item.version,
      display: item.display,
      doseText: selection.doseText,
      quantity: selection.quantity,
      unit: item.unit,
      routeCode: selection.routeCode,
      priceFen: item.priceFen,
      amountFen,
      recordedAt: now,
      recordedBy: context.actorId,
      practitionerRoleId: context.practitionerRoleId!,
      note: resolvedNote,
    })
    this.#unit.fhir.create(context, {
      resourceType: 'MedicationAdministration',
      id: administrationId,
      status: 'completed',
      medication: { reference: { reference: `Medication/${item.id}`, display: item.display } },
      subject: { reference: `Patient/${admission.patientId}` },
      encounter: { reference: `Encounter/${admission.id}` },
      partOf: [{ reference: `Procedure/${execution.execution_id}` }],
      occurenceDateTime: now,
      recorded: now,
      performer: [{ actor: { reference: { reference: `PractitionerRole/${context.practitionerRoleId}` } } }],
      dosage: {
        route: medicationRouteConcept(selection.routeCode),
        text: selection.doseText,
        dose: { value: selection.quantity, unit: item.unit },
      },
      note: [{ text: resolvedNote }],
    })
    const actual = inpatientProcedureItemSchema.parse(JSON.parse(execution.actual_procedure_json))
    const coverageJson = freezeCatalogCoverageJson(
      `synthetic-inpatient-medication:${item.id}`,
      `item-v${item.version}`,
      readConfigInsuranceCoverage(configByItemId.get(item.id)),
    )
    this.#unit.billing.recordInpatientCharge(context, {
      admissionId: execution.admission_id,
      organizationId: execution.organization_id,
      kind: 'medication',
      sourceId: id,
      serviceDate: shanghaiBusinessDate(now),
      virtualTime: now,
      amountFen,
      label: `${item.display}（${actual.coding.display} · ${selection.doseText}）`,
      coverageJson,
    }, effects)
    effects.push(
      { kind: 'created', reference: `MedicationAdministration/${administrationId}`, versionId: '1' },
      { kind: 'created', reference: `InpatientSurgeryMedication/${id}`, versionId: '1' },
    )
    return id
  }

  #authorize(context: ActorContext, admissionId: string, roles: string[]): void {
    this.#unit.assertRole(context, roles)
    this.#unit.admissionBinding(context, admissionId)
  }

  #procedure(context: ActorContext, id: string, version: number) {
    const item = this.#unit.readSurgeryCatalogProceduresAndMaterials(context).procedures
      .find(candidate => candidate.id === id && candidate.version === version)
    if (!item) throw new InpatientError('CATALOG_CONFLICT', '术式目录或版本无效')
    return item
  }

  #requestRow(context: ActorContext, input: { admissionId: string; requestId: string; expectedRequestVersion: number }): SurgeryRequestRow {
    const row = this.#unit.surgeryRepo.findRequest(context, input.admissionId, input.requestId)
    if (!row) throw new InpatientError('INPATIENT_SURGERY_NOT_FOUND', '未找到本次住院的手术申请', 404)
    if (row.version !== input.expectedRequestVersion) {
      throw new InpatientError('INPATIENT_SURGERY_CONFLICT', '手术申请版本已变化')
    }
    return row
  }

  #currentRequest(context: ActorContext, input: { admissionId: string; requestId: string; expectedRequestVersion: number }): SurgeryRequestRow {
    const row = this.#requestRow(context, input)
    if (!['requested', 'ready'].includes(row.status)) {
      throw new InpatientError('INPATIENT_SURGERY_CONFLICT', '手术申请状态已变化')
    }
    return row
  }

  #inProgressRequest(context: ActorContext, input: { admissionId: string; requestId: string; expectedRequestVersion: number }): SurgeryRequestRow {
    const row = this.#requestRow(context, input)
    if (!['ready', 'standby-pci'].includes(row.status)) {
      throw new InpatientError('INPATIENT_SURGERY_CONFLICT', '手术申请状态已变化')
    }
    return row
  }

  #updateRequestProjection(
    context: ActorContext,
    id: string,
    status: 'active' | 'revoked' | 'completed',
    effects: CommandEffect[],
    noteText?: string,
  ): void {
    const request = this.#unit.fhir.read(context, 'ServiceRequest', id)
    const nextNotes = noteText === undefined
      ? request.note
      : [...z.array(z.object({ text: z.string() })).parse(request.note ?? []), { text: noteText }]
    const updated = this.#unit.fhir.update(
      context,
      { ...request, status, ...(nextNotes === undefined ? {} : { note: nextNotes }) },
      request.meta!.versionId!,
    )
    effects.push({ kind: 'updated', reference: `ServiceRequest/${id}`, versionId: updated.meta!.versionId! })
  }
}
