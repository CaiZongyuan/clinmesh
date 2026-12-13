import {
  inpatientOrderIssueGroupPayloadSchema,
  inpatientOrderStopGroupPayloadSchema,
} from '@clinmesh/contracts/clinical-proposal'
import type { ClinicalOverrideInput } from '@clinmesh/contracts/clinical-quality'
import {
  inpatientChargeReverseInputSchema,
  inpatientChargesResponseSchema,
  inpatientChargesSchema,
  inpatientDiagnosisConfirmInputSchema,
  inpatientDispenseReturnInputSchema,
  inpatientOrderReturnResponseSchema,
  inpatientOrderReturnInputSchema,
  inpatientDispenseInputSchema,
  inpatientDispenseSchema,
  inpatientExecutionActionInputSchema,
  inpatientExecutionSchema,
  inpatientFullCatalogSchema,
  inpatientFullClinicalResponseSchema,
  inpatientFullClinicalSchema,
  inpatientOrderActionInputSchema,
  inpatientOrderIssueInputSchema,
  inpatientOrderReasonInputSchema,
  inpatientOrderSchema,
  inpatientPharmacyListSchema,
  inpatientPharmacyResponseSchema,
  inpatientPharmacySchema,
  type InpatientOrder,
} from '@clinmesh/contracts/inpatient-clinical'
import type { InpatientSurgeryAutoStopOrderPreview } from '@clinmesh/contracts/inpatient-surgery'
import { medicationRouteSchema, type MedicationRoute } from '@clinmesh/contracts/medication-safety'
import { SHANGHAI_OFFSET_MS } from '@clinmesh/core/as-of-cutoff'
import { resolveInpatientDose } from '@clinmesh/core/inpatient-dose'
import {
  medicationCombinationConflict,
  medicationDoseConflict,
  medicationIndicationMatches,
  medicationRouteAllowed,
  medicationRouteConcept,
  medicationScheduledHours,
} from '@clinmesh/core/medication-safety'
import { v7 as uuidv7 } from 'uuid'
import { z } from 'zod'
import {
  provenanceAgents,
  resolveActorKind,
  type ActorContext,
  type CommandEffect,
  type CommandExecutor,
  type FhirRepository,
  type RepositoryContext,
} from '../../../kernel/index.ts'
import {
  freezeCatalogCoverageJson,
  readConfigInsuranceCoverage,
  type BillingPharmacyPort,
} from '../../billing/ports.ts'
import type { CdsPort } from '../../cds/ports.ts'
import {
  inpatientMedicationConfigSchema as medicationConfigSchema,
  inpatientMedicationMissingFields,
  resolveCatalogMedicationRoutes,
  type HospitalCatalogRepository,
} from '../../hospital-catalog/index.ts'
import {
  allergyIntoleranceResourceSchema,
  businessDate,
  inpatientServiceConfigSchema,
} from '../domain/pharmacy-helpers.ts'
import type {
  InpatientExecutionRow,
  InpatientOrderRow,
  PharmacyRepository,
} from '../infra/pharmacy-repository.ts'
import {
  type PharmacyChangesetExecutionResult,
  type PharmacyContextPort,
  type PharmacyDownstreamReturnExtension,
  type PharmacyInpatientAdmissionBinding,
  type PharmacyInpatientContextPort,
} from '../ports.ts'
import { createPharmacyInpatientError } from './pharmacy-events.ts'

export type InpatientOrdersBillingPort = Pick<
  BillingPharmacyPort,
  'readInpatientChargeFacts' | 'recordInpatientOrderCharge' | 'reverseInpatientCharge'
>

export type InpatientOrdersCdsPort = Pick<
  CdsPort,
  | 'checkOrderIndication'
  | 'enforceClinicalQuality'
  | 'enforceOrderIndication'
  | 'evaluateInpatientOrderQuality'
  | 'inpatientSafetyDose'
  | 'latestInpatientVitalSigns'
  | 'latestRiskAssessment'
  | 'medicationClasses'
  | 'mergeChecks'
>

export interface InpatientOrdersOptions {
  readonly billing: InpatientOrdersBillingPort
  readonly catalogRepository: HospitalCatalogRepository
  readonly cds: InpatientOrdersCdsPort
  readonly commands: CommandExecutor
  readonly contextPort: PharmacyContextPort
  readonly fhir: FhirRepository
  readonly inpatientContext: PharmacyInpatientContextPort
  readonly repository: PharmacyRepository
}

export class InpatientOrders {
  #medicationConfigs = new Map<string, ReturnType<typeof medicationConfigSchema.parse> | null>()
  readonly #billing: InpatientOrdersBillingPort
  readonly #catalog: HospitalCatalogRepository
  readonly #cds: InpatientOrdersCdsPort
  readonly #commands: CommandExecutor
  readonly #context: PharmacyContextPort
  readonly #fhir: FhirRepository
  readonly #inpatient: PharmacyInpatientContextPort
  #downstreamReturnExtension: PharmacyDownstreamReturnExtension | undefined
  readonly #repository: PharmacyRepository

  constructor(options: InpatientOrdersOptions) {
    this.#billing = options.billing
    this.#catalog = options.catalogRepository
    this.#cds = options.cds
    this.#commands = options.commands
    this.#context = options.contextPort
    this.#fhir = options.fhir
    this.#inpatient = options.inpatientContext
    this.#repository = options.repository
  }

  setDownstreamReturnExtension(extension: PharmacyDownstreamReturnExtension | undefined): void {
    this.#downstreamReturnExtension = extension
  }

  #parseMedicationConfig(priceFen: number, configJson: string) {
    const key = `${priceFen}:${configJson}`
    if (this.#medicationConfigs.has(key)) return this.#medicationConfigs.get(key)!
    if (this.#medicationConfigs.size >= 512) this.#medicationConfigs.clear()
    const raw: unknown = JSON.parse(configJson)
    const parsed = inpatientMedicationMissingFields(raw, priceFen).length > 0
      ? null
      : Object.freeze(medicationConfigSchema.parse(raw))
    this.#medicationConfigs.set(key, parsed)
    return parsed
  }

  catalog(context: ActorContext) {
    this.#inpatient.assertRole(context, ['inpatient-doctor', 'ward-nurse'])
    const rows = this.#catalog.listActiveDiagnoses(context.workspaceId, context.epoch)
    return inpatientFullCatalogSchema.parse({
      ...this.medicationsAndServices(context),
      diagnoses: rows.map(row => ({
        id: row.item_id,
        system: row.code_system,
        code: row.code,
        display: row.name_zh,
        version: String(row.version),
        sourceLocator: 'operational:diagnosis_catalog',
      })),
    })
  }

  medications(context: ActorContext, ids?: string[]) {
    const medications = this.#catalog.listActiveOutpatientMedications(
      context.workspaceId,
      context.epoch,
      ids,
    )
    if (medications.length === 0) return []
    const locationId = context.roleCode === 'pharmacist' ? context.locationId ?? '' : 'location-pharmacist'
    const today = businessDate(this.#context.virtualTime(context))
    return medications.flatMap(row => {
      const config = this.#parseMedicationConfig(row.price_fen, row.config_json)
      if (config === null) return []
      const routes = resolveCatalogMedicationRoutes(config, row.name_zh)
      return [{
        id: row.item_id,
        display: row.name_zh,
        version: row.version,
        priceFen: row.price_fen,
        unit: config.unit,
        strength: config.product.strength,
        packageDescription: config.product.packageDescription,
        ...(config.packageInsert ? { packageInsert: config.packageInsert } : {}),
        ...routes,
        ...(config.safety ? { safety: config.safety } : {}),
        doses: [...config.inpatientDoses],
        ...(config.inpatientDoseBasis ? { doseBasis: { ...config.inpatientDoseBasis } } : {}),
        maxDoseQuantity: Math.min(
          config.inpatientMaxDoseQuantity ?? Math.max(...config.inpatientDoses.map(dose => dose.quantity)),
          config.safety && config.inpatientDoseBasis?.unit === config.safety.doseLimits.unit
            ? Math.floor(config.safety.doseLimits.maximumSingleDose / config.inpatientDoseBasis.amount)
            : 100,
        ),
        frequencyCodes: config.allowedFrequencyCodes.filter(
          (code): code is 'QD' | 'BID' | 'TID' | 'QN' | 'PRN' | 'ONCE' =>
            ['QD', 'BID', 'TID', 'QN', 'PRN', 'ONCE'].includes(code),
        ),
        lots: this.#repository
          .listAvailableInventoryLots(context, row.item_id, locationId, today)
          .map(lot => ({
            id: lot.lot_id,
            version: lot.version,
            quantityOnHand: lot.quantity_on_hand,
            expiresOn: lot.expires_on,
          })),
      }]
    })
  }

  catalogPrices(context: ActorContext) {
    const medications = this.#catalog.listActiveOutpatientMedications(context.workspaceId, context.epoch)
    const services = this.#catalog.listActiveInpatientExecutionServices(context.workspaceId, context.epoch)
    return {
      medications: medications.flatMap(row =>
        this.#parseMedicationConfig(row.price_fen, row.config_json) === null
          ? []
          : [[row.item_id, row.version, row.price_fen] as [string, number, number]],
      ),
      services: services.map(row => [
        row.service_id,
        row.version,
        inpatientServiceConfigSchema.parse(JSON.parse(row.config_json)).chargeDefinition.priceFen,
      ] as [string, number, number]),
    }
  }

  medicationsAndServices(context: ActorContext) {
    const services = this.#catalog.listActiveInpatientExecutionServices(context.workspaceId, context.epoch)
    return {
      medications: this.medications(context),
      services: services.map(row => {
        const config = inpatientServiceConfigSchema.parse(JSON.parse(row.config_json))
        return {
          id: row.service_id,
          display: row.name_zh,
          version: row.version,
          priceFen: config.chargeDefinition.priceFen,
          unit: config.billingUnit.display,
        }
      }),
    }
  }

  orderFacts(context: ActorContext, admissionId: string, medicationOnly = false) {
    const rows = this.#repository.listInpatientOrders(context, admissionId, medicationOnly)
    const orders = rows.map(row => this.orderDto(context, row))
    const executions = this.#repository
      .listInpatientExecutions(context, admissionId, medicationOnly)
      .map(row =>
        inpatientExecutionSchema.parse({
          id: row.execution_id,
          orderId: row.order_id,
          scheduledFor: row.scheduled_for,
          status: row.status,
          version: row.version,
          ...(row.administration_id === null ? {} : { administrationId: row.administration_id }),
          ...(row.reason === null ? {} : { reason: row.reason }),
        }),
      )
    const dispenses = this.#repository
      .listInpatientDispenses(context, admissionId, medicationOnly)
      .map(row =>
        inpatientDispenseSchema.parse({
          id: row.dispense_id,
          executionId: row.execution_id,
          lotId: row.lot_id,
          quantity: row.quantity,
          dispensedAt: row.dispensed_at,
          dispensedBy: row.dispensed_by,
        }),
      )
    return { orders, executions, dispenses }
  }

  chargeFacts(context: RepositoryContext, admissionId: string) {
    return this.#billing.readInpatientChargeFacts(context, admissionId)
  }

  facts(context: ActorContext, admissionId: string) {
    return { ...this.orderFacts(context, admissionId), ...this.chargeFacts(context, admissionId) }
  }

  pharmacyAdmission(context: ActorContext, admissionId: string) {
    const binding = this.#inpatient.readAdmissionBinding(context, admissionId)
    const patient = this.#fhir.read(context, 'Patient', binding.patientId)
    const names = z.array(z.object({ text: z.string().optional() })).optional().parse(patient.name)
    return {
      admissionId,
      patientId: binding.patientId,
      patientName: names?.[0]?.text ?? binding.patientId,
      inpatientNumber: binding.inpatientNumber,
      wardId: binding.wardId,
      status: binding.status,
    }
  }

  pharmacyList(context: ActorContext) {
    this.#inpatient.assertReadRole(context, ['pharmacist'])
    const medAdmissionIds = this.#repository.listAdmissionIdsWithMedicationOrders(context)
    const orderedIds = this.#inpatient.listAdmissionsByIdsOrdered(context, medAdmissionIds)
    return inpatientPharmacyListSchema.parse({
      items: orderedIds.map(admissionId => this.pharmacyAdmission(context, admissionId)),
    })
  }

  pharmacy(context: ActorContext, admissionId: string) {
    this.#inpatient.assertReadRole(context, ['pharmacist'])
    const admission = this.pharmacyAdmission(context, admissionId)
    const facts = this.orderFacts(context, admissionId, true)
    const allergies = this.#fhir.search(
      context,
      'AllergyIntolerance',
      new URLSearchParams({ patient: `Patient/${admission.patientId}`, _count: '100' }),
    ).resources
    const medicationAllergies = allergies.filter(resource => {
      const allergy = allergyIntoleranceResourceSchema.parse(resource)
      return allergy.category?.includes('medication')
        && allergy.clinicalStatus?.coding?.some(item => item.code === 'active')
        && allergy.verificationStatus?.coding?.some(item => item.code === 'confirmed')
    }).map(resource => {
      const code = z.object({
        text: z.string().optional(),
        coding: z.array(z.object({ code: z.string(), display: z.string().optional() })).optional(),
      }).parse(resource.code)
      return {
        id: resource.id,
        display: code.text ?? code.coding?.[0]?.display ?? code.coding?.[0]?.code ?? '药物过敏',
      }
    })
    return inpatientPharmacySchema.parse({
      admission,
      ...facts,
      executions: facts.executions.map(({ administrationId: _administration, ...execution }) => execution),
      medications: this.medications(context, [...new Set(facts.orders.map(order => order.catalogItemId))])
        .map(({ id, display, unit, lots }) => ({ id, display, unit, lots })),
      medicationAllergies,
    })
  }

  charges(context: ActorContext, admissionId: string) {
    this.#inpatient.assertReadRole(context, ['cashier'])
    const admission = this.#inpatient.readAdmissionBinding(context, admissionId)
    return inpatientChargesSchema.parse({
      admissionId,
      financialStatus: admission.financialStatus,
      ...this.chargeFacts(context, admissionId),
    })
  }

  orderDto(context: ActorContext, row: InpatientOrderRow): InpatientOrder {
    const surgeryExecutionId = this.#repository.findPostoperativeOrderSurgeryExecutionId(context, row.order_id)
    const request = this.#fhir.read(
      context,
      row.kind === 'medication' ? 'MedicationRequest' : 'ServiceRequest',
      row.order_id,
    )
    const stopReason = z.array(z.object({ id: z.string().optional(), text: z.string() }))
      .parse(request.note ?? [])
      .find(note => note.id === 'clinmesh-stop-reason')?.text
    const instructions = row.kind === 'medication'
      ? z.array(z.object({ patientInstruction: z.string().trim().min(1).max(500).optional() }).loose())
          .parse(request.dosageInstruction ?? [])[0]?.patientInstruction
      : undefined
    return inpatientOrderSchema.parse({
      id: row.order_id,
      admissionId: row.admission_id,
      kind: row.kind,
      duration: row.duration,
      catalogItemId: row.catalog_item_id,
      catalogVersion: row.catalog_version,
      display: row.display,
      doseText: row.dose_text,
      doseQuantity: row.dose_quantity,
      unit: row.unit,
      frequencyCode: row.frequency_code,
      ...(row.kind === 'medication' ? { routeCode: medicationRouteSchema.parse(row.route_code) } : {}),
      ...(instructions === undefined ? {} : { instructions }),
      state: row.state,
      version: row.version,
      requestVersion: request.meta!.versionId,
      ...(surgeryExecutionId === undefined ? {} : { surgeryExecutionId }),
      ...(stopReason === undefined ? {} : { stopReason }),
      signedAt: row.signed_at,
      signedBy: row.signed_by,
      organizationId: row.organization_id,
      ...(row.verified_at === null ? {} : { verifiedAt: row.verified_at }),
      ...(row.stopped_at === null ? {} : { stoppedAt: row.stopped_at }),
    })
  }

  order(context: ActorContext, admissionId: string, orderId: string): InpatientOrderRow {
    const row = this.#repository.findInpatientOrder(context, admissionId, orderId)
    if (row === undefined) {
      throw createPharmacyInpatientError(this.#context, 'INPATIENT_ORDER_NOT_FOUND', '未找到本次住院的医嘱', 404)
    }
    return row
  }

  assertAdmitted(context: ActorContext, admissionId: string): PharmacyInpatientAdmissionBinding {
    const admission = this.#inpatient.admissionBinding(context, admissionId)
    if (admission.status !== 'admitted') {
      throw createPharmacyInpatientError(this.#context, 'INPATIENT_STATE_CONFLICT', '仅在院且未办理出院的住院可以操作医嘱')
    }
    return admission
  }

  issue(
    context: ActorContext,
    raw: unknown,
    idempotencyKey: string,
    options?: { readonly draftingAgentActorIds?: readonly string[] | undefined },
  ) {
    const input = inpatientOrderIssueInputSchema.parse(raw)
    return this.#commands.execute({
      context,
      input,
      idempotencyKey,
      operation: 'inpatient.order.issue',
      expectedVersions: { [`Encounter/${input.admissionId}`]: input.encounterVersion },
      dataSchema: inpatientFullClinicalResponseSchema.shape.data,
      authorize: () => {
        this.#inpatient.assertRole(context, ['inpatient-doctor'])
        this.#inpatient.admissionBinding(context, input.admissionId)
      },
    }, transaction => {
      this.#inpatient.assertNotArchived(context, input.admissionId)
      const admission = this.assertAdmitted(context, input.admissionId)
      if (input.surgeryExecutionId !== undefined) {
        this.#inpatient.assertSurgeryExecution(context, admission.id, input.surgeryExecutionId)
      }
      if (input.expectedDrgFingerprint !== undefined) {
        this.#inpatient.assertDrgOrderReview(
          context,
          input.admissionId,
          input.selection,
          input.expectedDrgFingerprint,
        )
      }
      const selection = input.selection
      const catalog = this.catalog(context)
      if (selection.kind === 'medication' && selection.frequencyCode === 'ONCE' && input.duration !== 'temporary') {
        throw createPharmacyInpatientError(
          this.#context,
          'CATALOG_CONFLICT',
          'ONCE 仅允许用于临时医嘱',
          409,
          'MEDICATION_ONCE_REQUIRES_TEMPORARY',
        )
      }
      let itemId: string
      let display: string
      let catalogVersion: number
      let unit: string
      let price: number
      let doseText = ''
      let frequency: 'QD' | 'BID' | 'TID' | 'QN' | 'PRN' | 'ONCE' = 'QD'
      let routeCode: MedicationRoute | null = null
      let quantity: number
      let coverageJson: string
      let quality: ReturnType<InpatientOrdersCdsPort['enforceClinicalQuality']> = { effects: [] }
      if (selection.kind === 'medication') {
        const item = catalog.medications.find(candidate => candidate.id === selection.catalogItemId)
        if (item === undefined || item.version !== selection.catalogVersion) {
          throw createPharmacyInpatientError(this.#context, 'CATALOG_CONFLICT', '住院药品目录或版本无效')
        }
        const catalogRow = this.#catalog.findOutpatientCatalogItemById(context.workspaceId, context.epoch, item.id)
        if (catalogRow === undefined) {
          throw createPharmacyInpatientError(this.#context, 'CATALOG_CONFLICT', '住院药品目录或版本无效')
        }
        const config = medicationConfigSchema.parse(JSON.parse(catalogRow.config_json))
        const routes = resolveCatalogMedicationRoutes(config, item.display)
        const dose = resolveInpatientDose({
          unit: config.unit,
          doses: config.inpatientDoses,
          ...(config.inpatientDoseBasis ? { doseBasis: config.inpatientDoseBasis } : {}),
          ...(config.inpatientMaxDoseQuantity ? { maxDoseQuantity: config.inpatientMaxDoseQuantity } : {}),
        }, selection.doseText)
        const safetyDose = this.#cds.inpatientSafetyDose(
          catalogRow.config_json,
          selection.doseText,
          selection.doseQuantity,
        ) ?? selection.doseText
        const active = this.orderFacts(context, admission.id).orders.filter(
          order => order.kind === 'medication' && ['signed', 'verified'].includes(order.state),
        )
        const activeQuality = active.map(other => ({
          catalogItemId: other.catalogItemId,
          display: other.display,
          pharmacologyClasses: this.#cds.medicationClasses(context, other.catalogItemId),
        }))
        const candidate = {
          catalogItemId: item.id,
          code: catalogRow.code,
          display: item.display,
          pharmacologyClasses: config.safety?.pharmacologyClasses ?? this.#cds.medicationClasses(context, item.id),
          doseLimits: config.safety?.doseLimits,
          doseText: safetyDose,
          frequencyCode: selection.frequencyCode,
        }
        const redLineCheck = () => {
          const check = this.#cds.evaluateInpatientOrderQuality(context, {
            admissionId: admission.id,
            patientId: admission.patientId,
            medication: candidate,
            active: activeQuality,
            skipRenal: true,
          })
          return check.redLines.length > 0 ? check : undefined
        }
        if (!medicationRouteAllowed(routes.allowedRouteCodes, selection.routeCode)) {
          throw createPharmacyInpatientError(
            this.#context,
            'CATALOG_CONFLICT',
            '给药途径不符合住院药品目录允许范围',
            409,
            'MEDICATION_ROUTE_NOT_ALLOWED',
            redLineCheck(),
          )
        }
        if (
          !config.availableScopes.includes('inpatient')
          || !config.allowedFrequencyCodes.includes(selection.frequencyCode)
          || !('quantity' in dose)
          || dose.quantity !== selection.doseQuantity
          || (config.safety && medicationDoseConflict(config.safety.doseLimits, safetyDose, selection.frequencyCode) !== undefined)
        ) {
          throw createPharmacyInpatientError(
            this.#context,
            'CATALOG_CONFLICT',
            '剂量、单位、频次或每次数量不符合住院目录',
            409,
            'MEDICATION_DOSAGE_NOT_ALLOWED',
            redLineCheck(),
          )
        }
        const diagnoses = this.diagnosis(context, admission.id).entries
        const indicationMatches = config.safety
          ? medicationIndicationMatches(config.safety.indicationPrefixes, diagnoses.map(entry => entry.coding.code))
          : diagnoses.some(entry => entry.coding.sourceLocator === 'operational:diagnosis_catalog'
              ? config.allowedDiagnosisCatalogItemIds.includes(entry.coding.id)
              : config.inpatientIndications.some(indication =>
                  indication.id === entry.coding.id
                  && indication.system === entry.coding.system
                  && indication.version === entry.coding.version
                  && indication.code === entry.coding.code
                  && indication.sourceLocator === entry.coding.sourceLocator,
                ))
        if (!indicationMatches) {
          throw createPharmacyInpatientError(
            this.#context,
            'CATALOG_CONFLICT',
            '本次住院确诊不符合药品适应症',
            409,
            'MEDICATION_DIAGNOSIS_NOT_ALLOWED',
          )
        }
        const allergies = this.#fhir.search(
          context,
          'AllergyIntolerance',
          new URLSearchParams({ patient: `Patient/${admission.patientId}`, _count: '100' }),
        ).resources
        if (allergies.some(allergy => {
          const value = allergyIntoleranceResourceSchema.parse(allergy)
          return value.category?.includes('medication')
            && value.clinicalStatus?.coding?.some(c => c.code === 'active')
            && value.verificationStatus?.coding?.some(c => c.code === 'confirmed')
            && value.code?.coding?.some(c => c.code === catalogRow.code)
        })) {
          throw createPharmacyInpatientError(
            this.#context,
            'CATALOG_CONFLICT',
            '药品与已确认的有效药物过敏冲突',
            409,
            'MEDICATION_ALLERGY_CONFLICT',
            redLineCheck(),
          )
        }
        for (const other of active) {
          const otherRow = this.#catalog.findOutpatientCatalogItemById(
            context.workspaceId,
            context.epoch,
            other.catalogItemId,
          )
          const otherConfig = medicationConfigSchema.parse(JSON.parse(otherRow!.config_json))
          if (
            other.catalogItemId === item.id
            || (config.safety && otherConfig.safety
              ? medicationCombinationConflict(config.safety.pharmacologyClasses, otherConfig.safety.pharmacologyClasses)
              : !config.allowedCombinationIds.includes(other.catalogItemId)
                || !otherConfig.allowedCombinationIds.includes(item.id))
          ) {
            throw createPharmacyInpatientError(
              this.#context,
              'CATALOG_CONFLICT',
              '现有有效药品医嘱不允许此药品组合',
              409,
              'MEDICATION_COMBINATION_NOT_ALLOWED',
              redLineCheck(),
            )
          }
        }
        const medicationCheck = this.#cds.evaluateInpatientOrderQuality(context, {
          admissionId: admission.id,
          patientId: admission.patientId,
          medication: candidate,
          active: activeQuality,
        })
        const indicationCheck = this.#cds.checkOrderIndication({
          asOf: this.#context.virtualTime(context),
          candidateCodes: [item.id, catalogRow.code],
          catalogItemId: item.id,
          context,
          gate: 'inpatient-order',
          itemCode: catalogRow.code,
          orderDisplay: item.display,
          orderKind: 'medication',
          subject: { id: admission.id, kind: 'inpatient', patientId: admission.patientId },
        })
        quality = this.#cds.enforceClinicalQuality(context, {
          check: this.#cds.mergeChecks(medicationCheck, indicationCheck),
          operation: 'inpatient.order.issue',
          override: input.clinicalOverride,
          patientId: admission.patientId,
          subjectReference: `Encounter/${admission.id}`,
        })
        itemId = item.id
        display = item.display
        catalogVersion = item.version
        unit = item.unit
        price = item.priceFen
        doseText = selection.doseText
        frequency = selection.frequencyCode
        routeCode = selection.routeCode
        quantity = selection.doseQuantity
        coverageJson = freezeCatalogCoverageJson(
          `synthetic-inpatient-medication:${item.id}`,
          `item-v${item.version}`,
          readConfigInsuranceCoverage(catalogRow.config_json),
        )
      } else {
        const item = catalog.services.find(candidate => candidate.id === selection.serviceId)
        if (item === undefined || item.version !== selection.serviceVersion) {
          throw createPharmacyInpatientError(this.#context, 'CATALOG_CONFLICT', '住院服务目录或版本无效')
        }
        const serviceRow = this.#catalog.findHospitalServiceCodeAndConfig(
          context.workspaceId,
          context.epoch,
          item.id,
        )
        if (serviceRow === undefined) {
          throw createPharmacyInpatientError(this.#context, 'CATALOG_CONFLICT', '住院服务目录或版本无效')
        }
        const parsedCategory = z.object({ category: z.object({ code: z.string() }).optional() }).safeParse(
          JSON.parse(serviceRow.config_json) as unknown,
        )
        const categoryCode = parsedCategory.success ? parsedCategory.data.category?.code : undefined
        const orderKind = ({
          EXAMINATION: 'examination',
          IMAGING: 'imaging',
          LABORATORY: 'laboratory',
        } as const)[categoryCode as 'EXAMINATION' | 'IMAGING' | 'LABORATORY'] ?? 'procedure'
        quality = this.#cds.enforceOrderIndication(context, {
          asOf: this.#context.virtualTime(context),
          candidateCodes: [serviceRow.code, item.id],
          catalogItemId: item.id,
          clinicalOverride: input.clinicalOverride,
          gate: 'inpatient-order',
          itemCode: serviceRow.code,
          operation: 'inpatient.order.issue',
          orderDisplay: item.display,
          orderKind,
          subject: { id: admission.id, kind: 'inpatient', patientId: admission.patientId },
          subjectReference: `Encounter/${admission.id}`,
        })
        itemId = item.id
        display = item.display
        catalogVersion = item.version
        unit = item.unit
        price = item.priceFen
        quantity = selection.quantity
        coverageJson = freezeCatalogCoverageJson(
          `synthetic-inpatient-service:${item.id}`,
          `item-v${item.version}`,
          readConfigInsuranceCoverage(serviceRow.config_json),
        )
      }
      const id = uuidv7()
      const now = this.#context.virtualTime(context)
      this.#repository.insertInpatientOrder(context, {
        orderId: id,
        admissionId: admission.id,
        kind: selection.kind,
        duration: input.duration,
        catalogItemId: itemId,
        catalogVersion,
        display,
        doseText,
        doseQuantity: quantity,
        unit,
        frequencyCode: frequency,
        routeCode,
        priceFen: price,
        organizationId: admission.organizationId,
        signedAt: now,
        signedBy: context.actorId,
        coverageJson,
        surgeryExecutionId: input.surgeryExecutionId,
      })
      const request = this.#fhir.create(context, {
        resourceType: selection.kind === 'medication' ? 'MedicationRequest' : 'ServiceRequest',
        id,
        status: 'active',
        intent: 'order',
        ...(selection.kind === 'medication'
          ? {
              medication: { reference: { reference: `Medication/${itemId}`, display } },
              dosageInstruction: [{
                route: medicationRouteConcept(selection.routeCode),
                text: `${doseText} ${frequency}；每次${quantity}${unit}`,
                ...(selection.instructions === undefined ? {} : { patientInstruction: selection.instructions }),
              }],
            }
          : { code: { concept: { text: display } }, quantityQuantity: { value: quantity, unit } }),
        ...(input.surgeryExecutionId === undefined
          ? {}
          : selection.kind === 'medication'
            ? { supportingInformation: [{ reference: `Procedure/${input.surgeryExecutionId}` }] }
            : { supportingInfo: [{ reference: { reference: `Procedure/${input.surgeryExecutionId}` } }] }),
        subject: { reference: `Patient/${admission.patientId}` },
        encounter: { reference: `Encounter/${admission.id}` },
        authoredOn: now,
        requester: { reference: `PractitionerRole/${context.practitionerRoleId}` },
      })
      const effects: CommandEffect[] = [
        { kind: 'created' as const, reference: `${request.resourceType}/${id}`, versionId: '1' },
        ...quality.effects,
      ]
      if (options?.draftingAgentActorIds !== undefined) {
        const provenanceId = uuidv7()
        const provenance = transaction.fhir.createImmutable(context, {
          resourceType: 'Provenance',
          id: provenanceId,
          target: [{ reference: `${request.resourceType}/${id}` }],
          recorded: now,
          activity: { text: 'Inpatient order signing' },
          agent: provenanceAgents(context, 'Inpatient order signer', {
            draftingAgentActorIds: options.draftingAgentActorIds,
          }),
        })
        effects.push({
          kind: 'created' as const,
          reference: `Provenance/${provenance.id}`,
          versionId: provenance.meta?.versionId ?? '1',
        })
      }
      return {
        data: this.read(context, admission.id),
        effects,
        ...(quality.receipt === undefined ? {} : { clinicalQuality: quality.receipt }),
      }
    })
  }

  returnOrder(context: ActorContext, raw: unknown, idempotencyKey: string, action: 'return' | 'dispense-return') {
    const input = (action === 'return' ? inpatientOrderReturnInputSchema : inpatientDispenseReturnInputSchema).parse(raw)
    return this.#commands.execute({ context, input, idempotencyKey, expectedVersions: {},
      operation: action === 'return' ? 'inpatient.order.return' : 'inpatient.dispense.return',
      dataSchema: inpatientOrderReturnResponseSchema.shape.data,
      authorize: () => {
        this.#inpatient.assertRole(context, action === 'return' ? ['ward-nurse'] : ['pharmacist'])
        if (resolveActorKind(context) !== 'human' || context.practitionerRoleId === undefined) {
          throw createPharmacyInpatientError(this.#context, 'ROLE_NOT_ALLOWED', '仅对应岗位本人可以退回医嘱', 403)
        }
        this.#inpatient.admissionBinding(context, input.admissionId)
      },
    }, transaction => {
      this.#inpatient.assertNotArchived(context, input.admissionId)
      this.assertAdmitted(context, input.admissionId)
      const order = this.order(context, input.admissionId, input.orderId)
      if (order.version !== input.expectedOrderVersion || order.state !== (action === 'return' ? 'signed' : 'verified')) {
        throw createPharmacyInpatientError(this.#context, 'INPATIENT_ORDER_CONFLICT', '医嘱状态或版本已变化，不能退回')
      }
      const executions = this.#repository.listInpatientExecutions(context, input.admissionId).filter(item => item.order_id === order.order_id)
      const dispenses = this.#repository.listInpatientDispenses(context, input.admissionId)
      if (executions.some(item => item.status === 'dispensed' || item.status === 'completed'
        || dispenses.some(dispense => dispense.execution_id === item.execution_id))) {
        throw createPharmacyInpatientError(this.#context, 'INPATIENT_EXECUTION_CONFLICT', '已发药或已执行的医嘱不能退回')
      }
      if (action === 'dispense-return') {
        const executionInput = inpatientDispenseReturnInputSchema.parse(input)
        const execution = this.execution(context, input.admissionId, executionInput.executionId)
        if (order.kind !== 'medication' || execution.order_id !== order.order_id || execution.status !== 'pending'
          || execution.version !== executionInput.expectedExecutionVersion) {
          throw createPharmacyInpatientError(this.#context, 'INPATIENT_EXECUTION_CONFLICT', '发药任务状态、归属或版本已变化')
        }
      } else if (executions.length > 0) {
        throw createPharmacyInpatientError(this.#context, 'INPATIENT_EXECUTION_CONFLICT', '已生成执行任务的医嘱不能在校对时退回')
      }
      const now = this.#context.virtualTime(context)
      this.#repository.markInpatientOrderReturned(context, { orderId: order.order_id, expectedVersion: order.version,
        kind: action, actorId: context.actorId, practitionerRoleId: context.practitionerRoleId!, returnedAt: now, reason: input.reason })
      const effects: CommandEffect[] = []
      for (const execution of executions) if (execution.status === 'pending') this.updateExecution(context, execution, 'cancelled', effects)
      const request = transaction.fhir.read(context, order.kind === 'medication' ? 'MedicationRequest' : 'ServiceRequest', order.order_id)
      const updated = transaction.fhir.update(context, { ...request, status: order.kind === 'medication' ? 'cancelled' : 'revoked',
        extension: [{ url: 'https://caizongyuan.github.io/clinmesh/fhir/StructureDefinition/inpatient-order-state', valueCode: 'returned' }] }, request.meta!.versionId!)
      effects.push({ kind: 'updated', reference: `${updated.resourceType}/${updated.id}`, versionId: updated.meta!.versionId! })
      this.#downstreamReturnExtension?.onReturned({ context, subjectKind: 'inpatient', subjectId: input.admissionId, resourceId: order.order_id,
        source: action === 'return' ? 'internal-ward-nurse-verification' : 'internal-pharmacist-dispensing', reason: input.reason, returnedAt: now })
      return { data: { admissionId: input.admissionId, orderId: order.order_id, orderVersion: order.version + 1, state: 'returned' as const,
        cancelledExecutionIds: executions.filter(item => item.status === 'pending').map(item => item.execution_id) }, effects }
    })
  }

  action(
    context: ActorContext,
    raw: unknown,
    idempotencyKey: string,
    action: 'verify' | 'request-stop' | 'verify-stop',
    options?: { readonly draftingAgentActorIds?: readonly string[] | undefined },
  ) {
    const input = (action === 'request-stop' ? inpatientOrderReasonInputSchema : inpatientOrderActionInputSchema).parse(raw)
    return this.#commands.execute({
      context,
      input,
      idempotencyKey,
      operation: `inpatient.order.${action}`,
      expectedVersions: {},
      dataSchema: inpatientFullClinicalResponseSchema.shape.data,
      authorize: () => {
        this.#inpatient.assertRole(context, action === 'request-stop' ? ['inpatient-doctor'] : ['ward-nurse'])
        this.#inpatient.admissionBinding(context, input.admissionId)
      },
    }, transaction => {
      this.#inpatient.assertNotArchived(context, input.admissionId)
      if (action === 'verify') {
        this.assertAdmitted(context, input.admissionId)
      } else {
        const admission = this.#inpatient.admissionBinding(context, input.admissionId)
        if (!['admitted', 'discharge-pending'].includes(admission.status) || admission.financialStatus !== 'open') {
          throw createPharmacyInpatientError(this.#context, 'INPATIENT_STATE_CONFLICT', '当前状态不能办理停嘱')
        }
      }
      const row = this.order(context, input.admissionId, input.orderId)
      const stateAllowsAction = action === 'verify'
        ? row.state === 'signed'
        : action === 'request-stop'
          ? ['signed', 'verified'].includes(row.state)
          : row.state === 'stop-requested'
      if (row.version !== input.expectedOrderVersion || !stateAllowsAction) {
        throw createPharmacyInpatientError(this.#context, 'INPATIENT_ORDER_CONFLICT', '医嘱状态或版本已变化')
      }
      const now = this.#context.virtualTime(context)
      const effects: CommandEffect[] = []
      if (action === 'request-stop') {
        const reason = 'reason' in input && typeof input.reason === 'string' ? input.reason : ''
        this.#markOrderStopRequested(context, row, now, reason, effects)
        if (options?.draftingAgentActorIds !== undefined) {
          const provenanceId = uuidv7()
          const targetResourceType = row.kind === 'medication' ? 'MedicationRequest' : 'ServiceRequest'
          const provenance = transaction.fhir.createImmutable(context, {
            resourceType: 'Provenance',
            id: provenanceId,
            target: [{ reference: `${targetResourceType}/${row.order_id}` }],
            recorded: now,
            activity: { text: 'Inpatient order stop request signing' },
            agent: provenanceAgents(context, 'Inpatient order stop requester', {
              draftingAgentActorIds: options.draftingAgentActorIds,
            }),
          })
          effects.push({
            kind: 'created' as const,
            reference: `Provenance/${provenance.id}`,
            versionId: provenance.meta?.versionId ?? '1',
          })
        }
      } else {
        const state = action === 'verify' ? 'verified' : 'stopped'
        this.#repository.applyInpatientOrderVerification(context, {
          orderId: row.order_id,
          action,
          nextState: state,
          expectedVersion: row.version,
          actorId: context.actorId,
          practitionerRoleId: context.practitionerRoleId,
          verifiedAt: now,
        })
        const request = this.#fhir.read(
          context,
          row.kind === 'medication' ? 'MedicationRequest' : 'ServiceRequest',
          row.order_id,
        )
        const updated = this.#fhir.update(
          context,
          {
            ...request,
            status: action === 'verify-stop' ? (row.kind === 'medication' ? 'stopped' : 'revoked') : 'active',
            extension: [{
              url: 'https://caizongyuan.github.io/clinmesh/fhir/StructureDefinition/inpatient-order-state',
              valueCode: state,
            }],
          },
          request.meta!.versionId!,
        )
        effects.push({ kind: 'updated', reference: `${request.resourceType}/${row.order_id}`, versionId: updated.meta!.versionId! })
      }
      if (action === 'verify') {
        const fresh = this.order(context, input.admissionId, row.order_id)
        if (row.duration === 'temporary' && row.frequency_code !== 'PRN') {
          this.createExecution(context, fresh, now, undefined, effects)
        } else {
          this.expandOrder(context, fresh, now, now, effects)
        }
      }
      if (action === 'verify-stop') {
        const pending = this.#repository.listPendingOrDispensedExecutionsForOrder(context, row.order_id)
        for (const execution of pending) {
          this.updateExecution(context, execution, 'cancelled', effects)
        }
      }
      return { data: this.read(context, input.admissionId), effects }
    })
  }

  executeChangesetOrderIssueGroup(input: {
    readonly context: ActorContext
    readonly admissionId: string
    readonly payload: Record<string, unknown>
    readonly expectedVersions: Readonly<Record<string, string>>
    readonly idempotencyKey: string
    readonly clinicalOverride?: ClinicalOverrideInput | undefined
    readonly draftingAgentActorIds?: readonly string[] | undefined
  }): PharmacyChangesetExecutionResult {
    const encounterRef = `Encounter/${input.admissionId}`
    const encounterVersion = input.expectedVersions[encounterRef]
    if (encounterVersion === undefined) {
      throw createPharmacyInpatientError(
        this.#context,
        'INPATIENT_STATE_CONFLICT',
        `期望版本必须包含 ${encounterRef}`,
      )
    }
    const parsed = inpatientOrderIssueGroupPayloadSchema.parse(input.payload)
    if (parsed.kind === undefined) {
      throw createPharmacyInpatientError(this.#context, 'CATALOG_CONFLICT', '住院医嘱开立草稿缺少医嘱类别（kind）')
    }
    if (parsed.catalogItemId === undefined) {
      throw createPharmacyInpatientError(this.#context, 'CATALOG_CONFLICT', '住院医嘱开立草稿缺少目录项目编号（catalogItemId）')
    }
    if (parsed.duration === undefined) {
      throw createPharmacyInpatientError(this.#context, 'CATALOG_CONFLICT', '住院医嘱开立草稿缺少医嘱时效（duration）')
    }
    const mappedDuration = parsed.duration === 'long' ? 'long' as const : 'temporary' as const

    let rawCommandInput: Record<string, unknown>
    if (parsed.kind === 'medication') {
      const effectiveFrequency = parsed.frequencyCode ?? (parsed.duration === 'prn' ? 'PRN' : undefined)
      if (
        effectiveFrequency === undefined
        || !['QD', 'BID', 'TID', 'QN', 'PRN', 'ONCE'].includes(effectiveFrequency)
      ) {
        throw createPharmacyInpatientError(
          this.#context,
          'CATALOG_CONFLICT',
          '住院药品医嘱缺少合法频次（frequencyCode）',
          409,
          'MEDICATION_DOSAGE_NOT_ALLOWED',
        )
      }
      if (parsed.doseText === undefined || parsed.doseText.trim().length === 0) {
        throw createPharmacyInpatientError(
          this.#context,
          'CATALOG_CONFLICT',
          '住院药品医嘱缺少剂量文本（doseText）',
          409,
          'MEDICATION_DOSAGE_NOT_ALLOWED',
        )
      }
      if (parsed.doseQuantity === undefined || !Number.isInteger(parsed.doseQuantity) || parsed.doseQuantity <= 0) {
        throw createPharmacyInpatientError(
          this.#context,
          'CATALOG_CONFLICT',
          '住院药品医嘱缺少合法每次数量（doseQuantity）',
          409,
          'MEDICATION_DOSAGE_NOT_ALLOWED',
        )
      }
      if (parsed.routeCode === undefined) {
        throw createPharmacyInpatientError(
          this.#context,
          'CATALOG_CONFLICT',
          '住院药品医嘱缺少给药途径（routeCode）',
          409,
          'MEDICATION_ROUTE_NOT_ALLOWED',
        )
      }
      const resolvedCatalogVersion = parsed.catalogVersion
        ?? this.catalog(input.context).medications.find(item => item.id === parsed.catalogItemId)?.version
      if (resolvedCatalogVersion === undefined) {
        throw createPharmacyInpatientError(this.#context, 'CATALOG_CONFLICT', '住院药品目录或版本无效')
      }
      const instructions = parsed.reason !== undefined && parsed.reason.trim().length > 0
        ? parsed.reason.trim()
        : undefined
      rawCommandInput = {
        admissionId: input.admissionId,
        encounterVersion,
        duration: mappedDuration,
        ...(parsed.surgeryExecutionId === undefined ? {} : { surgeryExecutionId: parsed.surgeryExecutionId }),
        ...(input.clinicalOverride === undefined ? {} : { clinicalOverride: input.clinicalOverride }),
        selection: {
          kind: 'medication',
          catalogItemId: parsed.catalogItemId,
          catalogVersion: resolvedCatalogVersion,
          doseText: parsed.doseText,
          doseQuantity: parsed.doseQuantity,
          frequencyCode: effectiveFrequency,
          routeCode: parsed.routeCode,
          ...(instructions === undefined ? {} : { instructions }),
        },
      }
    } else {
      const resolvedServiceVersion = parsed.catalogVersion
        ?? this.catalog(input.context).services.find(item => item.id === parsed.catalogItemId)?.version
      if (resolvedServiceVersion === undefined) {
        throw createPharmacyInpatientError(this.#context, 'CATALOG_CONFLICT', '住院服务目录或版本无效')
      }
      const quantity = parsed.doseQuantity ?? 1
      if (!Number.isInteger(quantity) || quantity <= 0) {
        throw createPharmacyInpatientError(this.#context, 'CATALOG_CONFLICT', '住院服务医嘱数量必须为正整数')
      }
      rawCommandInput = {
        admissionId: input.admissionId,
        encounterVersion,
        duration: mappedDuration,
        ...(parsed.surgeryExecutionId === undefined ? {} : { surgeryExecutionId: parsed.surgeryExecutionId }),
        ...(input.clinicalOverride === undefined ? {} : { clinicalOverride: input.clinicalOverride }),
        selection: {
          kind: 'service',
          serviceId: parsed.catalogItemId,
          serviceVersion: resolvedServiceVersion,
          quantity,
        },
      }
    }

    const issueResult = this.issue(input.context, rawCommandInput, input.idempotencyKey, {
      draftingAgentActorIds: input.draftingAgentActorIds ?? [],
    })
    const createdOrderEffect = issueResult.effects.find(
      effect => effect.kind === 'created'
        && (effect.reference.startsWith('MedicationRequest/') || effect.reference.startsWith('ServiceRequest/')),
    )
    const orderId = createdOrderEffect === undefined
      ? undefined
      : createdOrderEffect.reference.slice(createdOrderEffect.reference.indexOf('/') + 1)
    const order = orderId === undefined
      ? undefined
      : issueResult.data.orders.find(item => item.id === orderId)
    const provenanceRef = issueResult.effects.find(effect => effect.reference.startsWith('Provenance/'))?.reference
    return {
      catalogOperationId: 'inpatient.order.issue',
      commandOperation: 'inpatient.order.issue',
      data: {
        admissionId: input.admissionId,
        ...(orderId === undefined ? {} : { orderId }),
        ...(order === undefined ? {} : { order }),
        ...(provenanceRef === undefined ? {} : { provenanceId: provenanceRef.slice('Provenance/'.length) }),
      },
      effects: issueResult.effects,
      warnings: issueResult.warnings,
      updatedVersions: {},
    }
  }

  executeChangesetOrderRequestStopGroup(input: {
    readonly context: ActorContext
    readonly admissionId: string
    readonly payload: Record<string, unknown>
    readonly expectedVersions: Readonly<Record<string, string>>
    readonly idempotencyKey: string
    readonly draftingAgentActorIds?: readonly string[] | undefined
  }): PharmacyChangesetExecutionResult {
    const parsed = inpatientOrderStopGroupPayloadSchema.parse(input.payload)
    if (parsed.orderId === undefined) {
      throw createPharmacyInpatientError(this.#context, 'INPATIENT_ORDER_CONFLICT', '住院停嘱草稿缺少医嘱编号（orderId）')
    }
    if (parsed.expectedOrderVersion === undefined) {
      throw createPharmacyInpatientError(this.#context, 'INPATIENT_ORDER_CONFLICT', '住院停嘱草稿缺少期望医嘱版本（expectedOrderVersion）')
    }
    if (parsed.reason === undefined || parsed.reason.trim().length === 0) {
      throw createPharmacyInpatientError(this.#context, 'INPATIENT_ORDER_CONFLICT', '住院停嘱草稿缺少停嘱理由（reason）')
    }
    const stopResult = this.action(
      input.context,
      {
        admissionId: input.admissionId,
        orderId: parsed.orderId,
        expectedOrderVersion: parsed.expectedOrderVersion,
        reason: parsed.reason.trim(),
      },
      input.idempotencyKey,
      'request-stop',
      { draftingAgentActorIds: input.draftingAgentActorIds ?? [] },
    )
    const order = stopResult.data.orders.find(item => item.id === parsed.orderId)
    const provenanceRef = stopResult.effects.find(effect => effect.reference.startsWith('Provenance/'))?.reference
    return {
      catalogOperationId: 'inpatient.order.request-stop',
      commandOperation: 'inpatient.order.request-stop',
      data: {
        admissionId: input.admissionId,
        orderId: parsed.orderId,
        ...(order === undefined ? {} : { order }),
        ...(provenanceRef === undefined ? {} : { provenanceId: provenanceRef.slice('Provenance/'.length) }),
      },
      effects: stopResult.effects,
      warnings: stopResult.warnings,
      updatedVersions: {},
    }
  }

  #listAutoStoppableLongTermOrders(context: ActorContext, admissionId: string, requestId: string): InpatientOrderRow[] {
    const excludedSurgeryExecutionIds = this.#inpatient.listSurgeryExecutionIdsForRequest(
      context,
      admissionId,
      requestId,
    )
    return this.#repository.listAutoStoppableLongTermOrders(context, admissionId, excludedSurgeryExecutionIds)
  }

  #markOrderStopRequested(
    context: ActorContext,
    row: InpatientOrderRow,
    now: string,
    stopReason: string,
    effects: CommandEffect[],
  ) {
    const updatedRow = this.#repository.markInpatientOrderStopRequestedOptimistic(
      context,
      row.order_id,
      row.version,
      now,
    )
    if (!updatedRow) {
      throw createPharmacyInpatientError(this.#context, 'INPATIENT_ORDER_CONFLICT', '医嘱状态或版本已变化')
    }
    const resourceType = row.kind === 'medication' ? 'MedicationRequest' : 'ServiceRequest'
    const request = this.#fhir.read(context, resourceType, row.order_id)
    const updated = this.#fhir.update(
      context,
      {
        ...request,
        status: 'active',
        extension: [{
          url: 'https://caizongyuan.github.io/clinmesh/fhir/StructureDefinition/inpatient-order-state',
          valueCode: 'stop-requested',
        }],
        note: [...(Array.isArray(request.note) ? request.note : []), { id: 'clinmesh-stop-reason', text: stopReason }],
      },
      request.meta!.versionId!,
    )
    effects.push({ kind: 'updated', reference: `${resourceType}/${row.order_id}`, versionId: updated.meta!.versionId! })
  }

  /** 仅预览术前仍有效的长期医嘱（signed/verified），供手术完成核实弹窗展示，不修改医嘱状态。 */
  previewAutoStopPreopOrders(
    context: ActorContext,
    admissionId: string,
    requestId: string,
  ): InpatientSurgeryAutoStopOrderPreview[] {
    return this.#listAutoStoppableLongTermOrders(context, admissionId, requestId).map(row => ({
      orderId: row.order_id,
      orderVersion: row.version,
      kind: row.kind,
      display: row.display,
      state: row.state === 'verified' ? 'verified' : 'signed',
      ...(row.kind === 'medication'
        ? {
            doseText: row.dose_text,
            frequencyCode: row.frequency_code,
            routeCode: medicationRouteSchema.parse(row.route_code),
          }
        : {}),
    }))
  }

  /** 手术完成事务内按 stop-on-completion 策略将术前有效长期医嘱统一转为 stop-requested，交由病区护士核对停嘱。 */
  requestStopForSurgeryCompletion(
    context: ActorContext,
    admissionId: string,
    requestId: string,
    executionId: string,
    procedureDisplay: string,
    effects: CommandEffect[],
  ) {
    const rows = this.#listAutoStoppableLongTermOrders(context, admissionId, requestId)
    if (rows.length === 0) return
    const now = this.#context.virtualTime(context)
    const stopReason = `术后医嘱重整自动停嘱：${procedureDisplay}完成（Procedure/${executionId}）`
    for (const row of rows) {
      this.#markOrderStopRequested(context, row, now, stopReason, effects)
    }
  }

  createExecution(
    context: ActorContext,
    order: InpatientOrderRow,
    time: string,
    reason: string | undefined,
    effects: CommandEffect[],
  ) {
    this.#inpatient.assertNotArchived(context, order.admission_id)
    if (this.#repository.hasInpatientExecutionAtExactTime(context, order.order_id, time)) return
    const id = uuidv7()
    this.#repository.insertInpatientExecution(context, {
      executionId: id,
      orderId: order.order_id,
      scheduledFor: time,
      reason: reason ?? null,
    })
    this.#fhir.create(context, {
      resourceType: 'Task',
      id,
      status: 'ready',
      intent: 'order',
      focus: { reference: `${order.kind === 'medication' ? 'MedicationRequest' : 'ServiceRequest'}/${order.order_id}` },
      for: z.object({ reference: z.string() }).parse(this.#fhir.read(context, 'Encounter', order.admission_id).subject),
      restriction: { period: { start: time } },
      ...(reason === undefined ? {} : { description: reason }),
    })
    effects.push({ kind: 'created', reference: `Task/${id}`, versionId: '1' })
  }

  updateExecution(
    context: ActorContext,
    row: InpatientExecutionRow,
    status: 'dispensed' | 'completed' | 'cancelled',
    effects: CommandEffect[],
    administrationId?: string,
  ) {
    const updated = this.#repository.updateInpatientExecutionStatusOptimistic(context, {
      executionId: row.execution_id,
      expectedVersion: row.version,
      status,
      administrationId: administrationId ?? null,
    })
    if (!updated) {
      throw createPharmacyInpatientError(this.#context, 'INPATIENT_EXECUTION_CONFLICT', '执行单版本已变化')
    }
    const task = this.#fhir.read(context, 'Task', row.execution_id)
    const resource = this.#fhir.update(
      context,
      { ...task, status: status === 'dispensed' ? 'in-progress' : status },
      String(row.version),
    )
    effects.push({ kind: 'updated', reference: `Task/${row.execution_id}`, versionId: resource.meta!.versionId! })
  }

  expandOrder(
    context: ActorContext,
    order: InpatientOrderRow,
    from: string,
    through: string,
    effects: CommandEffect[],
  ) {
    if (order.duration !== 'long' || order.frequency_code === 'PRN' || order.state !== 'verified' || order.verified_at === null) {
      return
    }
    const first = Math.floor((Date.parse(from) + SHANGHAI_OFFSET_MS) / 86400000)
    const last = Math.floor((Date.parse(through) + SHANGHAI_OFFSET_MS) / 86400000)
    for (let day = first; day <= last; day += 1) {
      for (const hour of medicationScheduledHours(order.frequency_code)) {
        const time = day * 86400000 + hour * 3600000 - SHANGHAI_OFFSET_MS
        if (time >= Date.parse(order.verified_at)) {
          this.createExecution(context, order, new Date(time).toISOString(), undefined, effects)
        }
      }
    }
  }

  execution(context: ActorContext, admissionId: string, executionId: string): InpatientExecutionRow {
    const row = this.#repository.findInpatientExecution(context, admissionId, executionId)
    if (row === undefined) {
      throw createPharmacyInpatientError(this.#context, 'INPATIENT_EXECUTION_NOT_FOUND', '未找到本次住院的执行单', 404)
    }
    return row
  }

  dispense(context: ActorContext, raw: unknown, idempotencyKey: string) {
    const input = inpatientDispenseInputSchema.parse(raw)
    return this.#commands.execute({
      context,
      input,
      idempotencyKey,
      operation: 'inpatient.execution.dispense',
      expectedVersions: {},
      dataSchema: inpatientPharmacyResponseSchema.shape.data,
      authorize: () => {
        this.#inpatient.assertRole(context, ['pharmacist'])
        this.#inpatient.admissionBinding(context, input.admissionId)
      },
    }, transaction => {
      this.#inpatient.assertNotArchived(context, input.admissionId)
      const admission = this.assertAdmitted(context, input.admissionId)
      const execution = this.execution(context, admission.id, input.executionId)
      const order = this.order(context, admission.id, execution.order_id)
      if (
        order.kind !== 'medication'
        || order.state !== 'verified'
        || execution.status !== 'pending'
        || execution.version !== input.expectedExecutionVersion
      ) {
        throw createPharmacyInpatientError(
          this.#context,
          'INPATIENT_EXECUTION_CONFLICT',
          '医嘱未校对、已停嘱或执行单版本已变化',
        )
      }
      if (
        !context.locationId
        || new Set(input.lotSelections.map(lot => lot.lotId)).size !== input.lotSelections.length
        || input.lotSelections.reduce((sum, lot) => sum + lot.quantity, 0) !== order.dose_quantity
      ) {
        throw createPharmacyInpatientError(
          this.#context,
          'INPATIENT_DISPENSE_CONFLICT',
          '发药批次不能重复，合计必须等于本次所需片数',
        )
      }
      const now = this.#context.virtualTime(context)
      const today = businessDate(now)
      const effects: CommandEffect[] = []
      const dispenseIds: string[] = []
      for (const selection of input.lotSelections) {
        const lot = this.#repository.findInventoryLot(context, selection.lotId)
        if (
          !lot
          || lot.medication_id !== order.catalog_item_id
          || lot.location_id !== context.locationId
          || lot.version !== selection.expectedVersion
          || lot.quantity_on_hand < selection.quantity
          || lot.expires_on < today
        ) {
          throw createPharmacyInpatientError(
            this.#context,
            'INPATIENT_STOCK_CONFLICT',
            '批次药品、库位、效期、数量或版本不可用',
          )
        }
        const decremented = this.#repository.decrementInventoryLotOptimistic(context, {
          lotId: selection.lotId,
          medicationId: order.catalog_item_id,
          locationId: context.locationId,
          expectedVersion: selection.expectedVersion,
          quantity: selection.quantity,
          minExpiresOn: today,
        })
        if (!decremented) {
          throw createPharmacyInpatientError(this.#context, 'INPATIENT_STOCK_CONFLICT', '库存已被其他操作修改')
        }
        const inventory = transaction.fhir.read(context, 'InventoryItem', selection.lotId)
        transaction.fhir.updateProjection(
          context,
          {
            ...inventory,
            netContent: {
              ...z.object({}).passthrough().parse(inventory.netContent),
              value: lot.quantity_on_hand - selection.quantity,
            },
          },
          String(selection.expectedVersion),
        )
        const id = uuidv7()
        dispenseIds.push(id)
        transaction.fhir.create(context, {
          resourceType: 'MedicationDispense',
          id,
          status: 'completed',
          medication: { reference: { reference: `Medication/${order.catalog_item_id}` } },
          subject: { reference: `Patient/${admission.patientId}` },
          encounter: { reference: `Encounter/${admission.id}` },
          authorizingPrescription: [{ reference: `MedicationRequest/${order.order_id}` }],
          performer: [{ actor: { reference: `PractitionerRole/${context.practitionerRoleId}` } }],
          location: { reference: `Location/${context.locationId}` },
          quantity: { value: selection.quantity, unit: order.unit },
          whenPrepared: now,
          whenHandedOver: now,
        })
        this.#repository.insertInpatientDispense(context, {
          dispenseId: id,
          executionId: execution.execution_id,
          lotId: selection.lotId,
          quantity: selection.quantity,
          dispensedAt: now,
          dispensedBy: context.actorId,
        })
        const movementId = uuidv7()
        this.#repository.insertInpatientInventoryMovement(context, {
          movementId,
          inpatientDispenseId: id,
          lotId: selection.lotId,
          quantity: selection.quantity,
          occurredAt: now,
        })
        effects.push(
          { kind: 'created', reference: `MedicationDispense/${id}`, versionId: '1' },
          { kind: 'created', reference: `InventoryMovement/${movementId}`, versionId: '1' },
          { kind: 'updated', reference: `InventoryItem/${selection.lotId}`, versionId: String(selection.expectedVersion + 1) },
        )
        this.#billing.recordInpatientOrderCharge(
          context,
          {
            admissionId: admission.id,
            organizationId: admission.organizationId,
            kind: 'medication',
            sourceId: id,
            serviceDate: today,
            amountFen: order.price_fen * selection.quantity,
            virtualTime: now,
            label: `${order.display} ${selection.quantity}${order.unit}`,
            coverageJson: order.coverage_json,
          },
          effects,
        )
      }
      this.updateExecution(context, execution, 'dispensed', effects)
      return { data: this.pharmacy(context, admission.id), effects }
    })
  }

  administer(context: ActorContext, raw: unknown, idempotencyKey: string) {
    const input = inpatientExecutionActionInputSchema.parse(raw)
    return this.#commands.execute({
      context,
      input,
      idempotencyKey,
      operation: 'inpatient.execution.administer',
      expectedVersions: {},
      dataSchema: inpatientFullClinicalResponseSchema.shape.data,
      authorize: () => {
        this.#inpatient.assertRole(context, ['ward-nurse'])
        this.#inpatient.admissionBinding(context, input.admissionId)
      },
    }, () => {
      this.#inpatient.assertNotArchived(context, input.admissionId)
      const admission = this.assertAdmitted(context, input.admissionId)
      const execution = this.execution(context, admission.id, input.executionId)
      const order = this.order(context, admission.id, execution.order_id)
      const now = this.#context.virtualTime(context)
      if (
        order.kind !== 'medication'
        || order.state !== 'verified'
        || execution.status !== 'dispensed'
        || execution.version !== input.expectedExecutionVersion
        || Date.parse(execution.scheduled_for) > Date.parse(now)
      ) {
        throw createPharmacyInpatientError(
          this.#context,
          'INPATIENT_EXECUTION_CONFLICT',
          '给药须引用已校对、已发药且到期的有效执行单',
        )
      }
      const supplies = this.orderFacts(context, admission.id, true).dispenses
        .filter(item => item.executionId === execution.execution_id)
      if (supplies.reduce((sum, item) => sum + item.quantity, 0) !== order.dose_quantity) {
        throw createPharmacyInpatientError(this.#context, 'INPATIENT_DISPENSE_CONFLICT', '实际发药量不足本次给药')
      }
      const id = uuidv7()
      const effects: CommandEffect[] = []
      this.#fhir.create(context, {
        resourceType: 'MedicationAdministration',
        id,
        status: 'completed',
        medication: { reference: { reference: `Medication/${order.catalog_item_id}` } },
        subject: { reference: `Patient/${admission.patientId}` },
        encounter: { reference: `Encounter/${admission.id}` },
        request: { reference: `MedicationRequest/${order.order_id}` },
        partOf: supplies.map(supply => ({ reference: `MedicationDispense/${supply.id}` })),
        occurenceDateTime: now,
        recorded: now,
        performer: [{ actor: { reference: { reference: `PractitionerRole/${context.practitionerRoleId}` } } }],
        dosage: {
          route: medicationRouteConcept(medicationRouteSchema.parse(order.route_code)),
          text: order.dose_text,
          dose: { value: order.dose_quantity, unit: order.unit },
        },
      })
      effects.push({ kind: 'created', reference: `MedicationAdministration/${id}`, versionId: '1' })
      this.updateExecution(context, execution, 'completed', effects, id)
      this.completeTemporaryOrder(context, order, effects)
      return { data: this.read(context, admission.id), effects }
    })
  }

  completeService(context: ActorContext, raw: unknown, idempotencyKey: string) {
    const input = inpatientExecutionActionInputSchema.parse(raw)
    return this.#commands.execute({
      context,
      input,
      idempotencyKey,
      operation: 'inpatient.execution.complete',
      expectedVersions: {},
      dataSchema: inpatientFullClinicalResponseSchema.shape.data,
      authorize: () => {
        this.#inpatient.assertRole(context, ['ward-nurse'])
        this.#inpatient.admissionBinding(context, input.admissionId)
      },
    }, () => {
      this.#inpatient.assertNotArchived(context, input.admissionId)
      const admission = this.assertAdmitted(context, input.admissionId)
      const execution = this.execution(context, admission.id, input.executionId)
      const order = this.order(context, admission.id, execution.order_id)
      const now = this.#context.virtualTime(context)
      if (
        order.kind !== 'service'
        || order.state !== 'verified'
        || execution.status !== 'pending'
        || execution.version !== input.expectedExecutionVersion
        || Date.parse(execution.scheduled_for) > Date.parse(now)
      ) {
        throw createPharmacyInpatientError(
          this.#context,
          'INPATIENT_EXECUTION_CONFLICT',
          '服务须引用已校对且到期的有效执行单',
        )
      }
      const effects: CommandEffect[] = []
      this.updateExecution(context, execution, 'completed', effects)
      this.#billing.recordInpatientOrderCharge(
        context,
        {
          admissionId: admission.id,
          organizationId: admission.organizationId,
          kind: 'service',
          sourceId: execution.execution_id,
          serviceDate: businessDate(now),
          amountFen: order.price_fen * order.dose_quantity,
          virtualTime: now,
          label: order.display,
          coverageJson: order.coverage_json,
        },
        effects,
      )
      this.completeTemporaryOrder(context, order, effects)
      return { data: this.read(context, admission.id), effects }
    })
  }

  reverseCharge(context: ActorContext, raw: unknown, idempotencyKey: string) {
    const input = inpatientChargeReverseInputSchema.parse(raw)
    return this.#commands.execute({
      context,
      input,
      idempotencyKey,
      operation: 'inpatient.charge.reverse',
      expectedVersions: {},
      dataSchema: inpatientChargesResponseSchema.shape.data,
      authorize: () => {
        this.#inpatient.assertRole(context, ['cashier'])
        this.#inpatient.admissionBinding(context, input.admissionId)
      },
    }, () => {
      this.#inpatient.assertNotArchived(context, input.admissionId)
      const effects: CommandEffect[] = []
      const now = this.#context.virtualTime(context)
      this.#billing.reverseInpatientCharge(
        context,
        { ...input, serviceDate: businessDate(now), virtualTime: now },
        effects,
      )
      return { data: this.charges(context, input.admissionId), effects }
    })
  }

  requestPrn(context: ActorContext, raw: unknown, idempotencyKey: string) {
    const input = inpatientOrderReasonInputSchema.parse(raw)
    return this.#commands.execute({
      context,
      input,
      idempotencyKey,
      operation: 'inpatient.execution.request-prn',
      expectedVersions: {},
      dataSchema: inpatientFullClinicalResponseSchema.shape.data,
      authorize: () => {
        this.#inpatient.assertRole(context, ['ward-nurse'])
        this.#inpatient.admissionBinding(context, input.admissionId)
      },
    }, () => {
      this.#inpatient.assertNotArchived(context, input.admissionId)
      this.assertAdmitted(context, input.admissionId)
      const order = this.order(context, input.admissionId, input.orderId)
      const now = this.#context.virtualTime(context)
      if (order.state !== 'verified' || order.frequency_code !== 'PRN' || order.version !== input.expectedOrderVersion) {
        throw createPharmacyInpatientError(this.#context, 'INPATIENT_ORDER_CONFLICT', 'PRN任务须引用已校对的有效医嘱')
      }
      if (order.duration === 'temporary' && this.#repository.hasInpatientExecutionForOrder(context, order.order_id)) {
        throw createPharmacyInpatientError(this.#context, 'INPATIENT_ORDER_CONFLICT', '临时PRN医嘱只能形成一次执行任务')
      }
      if (this.#repository.hasInpatientExecutionAtJulianTime(context, order.order_id, now)) {
        throw createPharmacyInpatientError(this.#context, 'INPATIENT_ORDER_CONFLICT', '该虚拟时点已有PRN执行任务')
      }
      if (order.kind === 'medication') {
        const catalogRow = this.#catalog.findOutpatientCatalogItemById(
          context.workspaceId,
          context.epoch,
          order.catalog_item_id,
        )
        const config = medicationConfigSchema.parse(JSON.parse(catalogRow!.config_json))
        const sameCodeItemIds = this.#catalog.listOutpatientCatalogItemIdsByCode(
          context.workspaceId,
          context.epoch,
          catalogRow!.code,
        )
        const dailyUsage = this.#repository.readDailyInpatientMedicationUsage(
          context,
          order.admission_id,
          sameCodeItemIds,
          now,
        )
        if (config.safety && (dailyUsage.prnTasks >= 4 || dailyUsage.dailyQuantity + order.dose_quantity > config.safety.maximumDailyQuantity)) {
          throw createPharmacyInpatientError(
            this.#context,
            'CATALOG_CONFLICT',
            'PRN 当日任务已达每日极量或四次上限',
            409,
            'MEDICATION_DOSAGE_NOT_ALLOWED',
          )
        }
      }
      const effects: CommandEffect[] = []
      this.createExecution(context, order, now, input.reason, effects)
      return { data: this.read(context, input.admissionId), effects }
    })
  }

  completeTemporaryOrder(context: ActorContext, order: InpatientOrderRow, effects: CommandEffect[]) {
    if (order.duration !== 'temporary') return
    this.#repository.markInpatientOrderCompleted(context, order.order_id)
    const request = this.#fhir.read(
      context,
      order.kind === 'medication' ? 'MedicationRequest' : 'ServiceRequest',
      order.order_id,
    )
    const updated = this.#fhir.update(context, { ...request, status: 'completed' }, request.meta!.versionId!)
    effects.push({ kind: 'updated', reference: `${request.resourceType}/${order.order_id}`, versionId: updated.meta!.versionId! })
  }

  applyDueExecutions(context: ActorContext, from: string, through: string, effects: CommandEffect[]) {
    const activeAdmissions = this.#inpatient.listActiveAdmittedUnarchivedAdmissionIds(context)
    const orders = this.#repository.listVerifiedInpatientOrders(context)
      .filter(order => activeAdmissions.has(order.admission_id))
    for (const order of orders) {
      this.expandOrder(context, order, from, through, effects)
    }
  }

  hasPendingOrders(context: RepositoryContext, admissionId: string): boolean {
    return this.#repository.hasPendingInpatientOrders(context, admissionId)
  }

  hasPendingExecutions(context: RepositoryContext, admissionId: string): boolean {
    return this.#repository.hasPendingInpatientExecutions(context, admissionId)
  }

  listSurgeryMedications(context: RepositoryContext, executionId: string) {
    return this.#repository.listSurgeryMedicationsForExecution(context, executionId)
  }

  insertSurgeryMedication(
    context: RepositoryContext,
    input: Parameters<PharmacyRepository['insertSurgeryMedication']>[1],
  ): void {
    this.#repository.insertSurgeryMedication(context, input)
  }

  listInventoryLotsByMedication(context: RepositoryContext, medicationId: string) {
    return this.#repository.listInventoryLotsByMedication(context, medicationId)
  }

  hasInventoryLotForMedication(context: RepositoryContext, medicationId: string): boolean {
    return this.#repository.hasInventoryLotForMedication(context, medicationId)
  }

  insertInventoryLot(
    context: RepositoryContext,
    input: Parameters<PharmacyRepository['insertInventoryLot']>[1],
  ): void {
    this.#repository.insertInventoryLot(context, input)
  }

  listMedicationsForHistory(context: RepositoryContext, admissionId: string) {
    return this.#repository.listInpatientMedicationsForHistory(context, admissionId)
  }

  diagnosis(context: ActorContext, admissionId: string) {
    return this.#inpatient.readDiagnosis(context, admissionId)
  }

  read(context: ActorContext, admissionId: string) {
    this.#inpatient.assertReadRole(context, ['inpatient-doctor', 'ward-nurse', 'medical-records'])
    const admission = this.#inpatient.readAdmissionDetail(context, admissionId)
    const latestVitalSigns = this.#cds.latestInpatientVitalSigns(context, admissionId)
    const riskAssessment = this.#cds.latestRiskAssessment(context, admissionId)
    return inpatientFullClinicalSchema.parse({
      admissionId,
      encounterVersion: admission.versionId,
      diagnosis: this.diagnosis(context, admissionId),
      ...this.facts(context, admissionId),
      ...(latestVitalSigns === undefined ? {} : { latestVitalSigns }),
      riskAssessment,
    })
  }

  confirmDiagnosis(context: ActorContext, raw: unknown, idempotencyKey: string) {
    const input = inpatientDiagnosisConfirmInputSchema.parse(raw)
    return this.#commands.execute({
      context,
      input,
      idempotencyKey,
      operation: 'inpatient.diagnosis.confirm',
      expectedVersions: { [`Encounter/${input.admissionId}`]: input.encounterVersion },
      dataSchema: inpatientFullClinicalResponseSchema.shape.data,
      authorize: () => {
        this.#inpatient.assertRole(context, ['inpatient-doctor'])
        this.#inpatient.admissionBinding(context, input.admissionId)
      },
    }, transaction => {
      this.#inpatient.assertNotArchived(context, input.admissionId)
      const admission = this.#inpatient.readAdmissionDetail(context, input.admissionId)
      if (!['admitted', 'discharge-pending', 'departed', 'cleared'].includes(admission.status)) {
        throw createPharmacyInpatientError(this.#context, 'INPATIENT_STATE_CONFLICT', '尚未入科，不能确认诊断')
      }
      const previous = this.diagnosis(context, input.admissionId)
      if (previous.revision !== input.expectedRevision) {
        throw createPharmacyInpatientError(this.#context, 'INPATIENT_DIAGNOSIS_CONFLICT', '诊断确认版本已变化')
      }
      const catalog = this.catalog(context).diagnoses
      const selected = input.entries.map(entry => {
        const reference = this.#inpatient.resolveReferenceDiagnosis(context, entry.catalogItemId)
        const coding = reference ?? catalog.find(item => item.id === entry.catalogItemId)
        if (coding === undefined) {
          throw createPharmacyInpatientError(this.#context, 'CATALOG_CONFLICT', '诊断目录不存在或已停用')
        }
        return { ...entry, coding }
      })
      const now = this.#context.virtualTime(context)
      const effects: CommandEffect[] = []
      for (const entry of previous.entries) {
        const existing = transaction.fhir.read(context, 'Condition', entry.conditionId)
        const { clinicalStatus: _status, ...rest } = existing
        const updated = transaction.fhir.update(
          context,
          {
            ...rest,
            verificationStatus: {
              coding: [{ system: 'http://terminology.hl7.org/CodeSystem/condition-ver-status', code: 'entered-in-error' }],
            },
          },
          existing.meta!.versionId!,
        )
        effects.push({ kind: 'updated', reference: `Condition/${updated.id}`, versionId: updated.meta!.versionId! })
      }
      const recordedEntries: Array<{
        readonly conditionId: string
        readonly role: 'primary' | 'secondary'
        readonly codingJson: string
        readonly note: string | null
        readonly admissionCondition: '1' | '2' | '3' | '4'
        readonly ordinal: number
      }> = []
      const encounterDiagnoses = selected.map((entry, index) => {
        const condition = transaction.fhir.create(context, {
          resourceType: 'Condition',
          id: uuidv7(),
          category: [{ coding: [{ system: 'http://terminology.hl7.org/CodeSystem/condition-category', code: 'encounter-diagnosis' }] }],
          clinicalStatus: { coding: [{ system: 'http://terminology.hl7.org/CodeSystem/condition-clinical', code: 'active' }] },
          verificationStatus: { coding: [{ system: 'http://terminology.hl7.org/CodeSystem/condition-ver-status', code: 'confirmed' }] },
          code: {
            coding: [{
              system: entry.coding.system,
              version: entry.coding.version,
              code: entry.coding.code,
              display: entry.coding.display,
            }],
            text: entry.coding.display,
          },
          subject: { reference: `Patient/${admission.patientId}` },
          encounter: { reference: `Encounter/${admission.id}` },
          recordedDate: now,
          extension: [{
            url: 'https://caizongyuan.github.io/clinmesh/fhir/StructureDefinition/inpatient-admission-condition',
            valueCode: entry.admissionCondition,
          }],
          participant: [{ actor: { reference: `PractitionerRole/${context.practitionerRoleId}` } }],
          ...(entry.note === undefined ? {} : { note: [{ text: entry.note }] }),
        })
        recordedEntries.push({
          conditionId: condition.id,
          role: entry.role,
          codingJson: JSON.stringify(entry.coding),
          note: entry.note ?? null,
          admissionCondition: entry.admissionCondition,
          ordinal: index + 1,
        })
        effects.push({ kind: 'created', reference: `Condition/${condition.id}`, versionId: '1' })
        return {
          condition: [{ reference: { reference: `Condition/${condition.id}` } }],
          use: [{
            coding: [{
              system: 'https://caizongyuan.github.io/clinmesh/fhir/CodeSystem/encounter-diagnosis-role',
              code: entry.role,
            }],
          }],
        }
      })
      effects.push(...this.#inpatient.recordDiagnosisConfirmation(context, {
        admissionId: admission.id,
        revision: previous.revision + 1,
        recordedAt: now,
        entries: recordedEntries,
      }))
      const encounter = transaction.fhir.read(context, 'Encounter', admission.id)
      const updated = transaction.fhir.update(context, { ...encounter, diagnosis: encounterDiagnoses }, input.encounterVersion)
      effects.push({ kind: 'updated', reference: `Encounter/${admission.id}`, versionId: updated.meta!.versionId! })
      return { data: this.read(context, admission.id), effects }
    })
  }

  listPendingOrders(context: RepositoryContext, admissionId: string) {
    return this.#repository.listPendingInpatientOrdersWithExecCount(context, admissionId)
  }

  readOrderDependencyFacts(context: ActorContext, admissionId: string) {
    const { orders, executions } = this.#repository.listInpatientOrderDependencyFacts(context, admissionId)
    return {
      orders,
      executions,
      catalogPrices: this.catalogPrices(context),
    }
  }
}

export { businessDate }
