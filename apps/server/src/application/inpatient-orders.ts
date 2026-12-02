import { medicationRouteSchema, type MedicationRoute } from '@clinmesh/contracts/medication-safety'
import { medicationCombinationConflict, medicationDoseConflict, medicationIndicationMatches, medicationRouteAllowed, medicationRouteConcept, medicationScheduledHours } from '@clinmesh/core/medication-safety'
import { inpatientPharmacyListSchema, inpatientPharmacySchema, inpatientPharmacyResponseSchema, inpatientChargesSchema, inpatientChargesResponseSchema, inpatientChargeReverseInputSchema, inpatientExecutionActionInputSchema, inpatientDispenseInputSchema, inpatientDiagnosisConfirmInputSchema, inpatientDiagnosisSchema, inpatientFullCatalogSchema, inpatientFullClinicalSchema, inpatientFullClinicalResponseSchema, inpatientOrderIssueInputSchema, inpatientOrderActionInputSchema, inpatientOrderReasonInputSchema, inpatientMedicationOrderSchema, inpatientOrderSchema, inpatientExecutionSchema, inpatientDispenseSchema, inpatientChargeSchema, type InpatientOrder } from '@clinmesh/contracts/inpatient-clinical'
import type { InpatientSurgeryAutoStopOrderPreview } from '@clinmesh/contracts/inpatient-surgery'
import { z } from 'zod'
import { v7 as uuidv7 } from 'uuid'
import type { ActorContext } from './command-executor.ts'
import { SHANGHAI_OFFSET_MS, formatShanghaiDateBucket } from '@clinmesh/core/as-of-cutoff'
import { resolveInpatientDose } from '@clinmesh/core/inpatient-dose'
import { inpatientMedicationConfigSchema as medicationConfigSchema, inpatientMedicationMissingFields, resolveCatalogMedicationRoutes } from './inpatient-medication-config.ts'
import { InpatientError, type InpatientService } from './inpatient-service.ts'
import { freezeCatalogCoverageJson, readConfigInsuranceCoverage } from './catalog-insurance-coverage.ts'
import type { RepositoryContext } from '../infrastructure/sqlite/fhir-repository.ts'

export class InpatientOrders {
  #medicationConfigs = new Map<string, ReturnType<typeof medicationConfigSchema.parse> | null>()
  constructor(readonly owner: InpatientService) {}
  #parseMedicationConfig(priceFen: number, configJson: string) {
    const key = `${priceFen}:${configJson}`
    if (this.#medicationConfigs.has(key)) return this.#medicationConfigs.get(key)!
    if (this.#medicationConfigs.size >= 512) this.#medicationConfigs.clear()
    const raw: unknown = JSON.parse(configJson)
    const parsed = inpatientMedicationMissingFields(raw, priceFen).length > 0 ? null : Object.freeze(medicationConfigSchema.parse(raw))
    this.#medicationConfigs.set(key, parsed)
    return parsed
  }
  catalog(context: ActorContext) {
    this.owner.assertRole(context, ['inpatient-doctor', 'ward-nurse'])
    const rows = z.array(z.object({ item_id: z.string(), code_system: z.string(), code: z.string(), name_zh: z.string(), version: z.number() })).parse(
      this.owner.database.driver.prepare('SELECT * FROM diagnosis_catalog WHERE workspace_id=? AND epoch=? AND active=1 ORDER BY item_id').all(context.workspaceId, context.epoch))
    return inpatientFullCatalogSchema.parse({ ...this.medicationsAndServices(context), diagnoses: rows.map(row => ({ id: row.item_id, system: row.code_system, code: row.code, display: row.name_zh, version: String(row.version), sourceLocator: 'operational:diagnosis_catalog' })) })
  }
  medications(context: ActorContext, ids?: string[]) {
    const medications = z.array(z.object({ item_id: z.string(), name_zh: z.string(), version: z.number(), price_fen: z.number(), config_json: z.string() })).parse(this.owner.database.driver.prepare(
      `SELECT * FROM outpatient_catalog WHERE workspace_id=? AND epoch=? AND kind='medication' AND active=1 ${ids === undefined ? '' : `AND item_id IN (${ids.map(() => '?').join(',') || 'NULL'})`}`).all(context.workspaceId, context.epoch, ...(ids ?? [])))
    if (medications.length === 0) return []
    const locationId = context.roleCode === 'pharmacist' ? context.locationId ?? '' : 'location-pharmacist'
    const today = businessDate(this.owner.virtualTime(context))
    const lotQuery = this.owner.database.driver.prepare('SELECT * FROM inventory_lot WHERE workspace_id=? AND epoch=? AND medication_id=? AND location_id=? AND expires_on>=? AND quantity_on_hand>0 ORDER BY expires_on,lot_id')
    return medications.flatMap(row => {
      const config = this.#parseMedicationConfig(row.price_fen, row.config_json)
      if (config === null) return []
      const routes = resolveCatalogMedicationRoutes(config, row.name_zh)
      return [{ id: row.item_id, display: row.name_zh, version: row.version, priceFen: row.price_fen, unit: config.unit, strength: config.product.strength, packageDescription: config.product.packageDescription, ...(config.packageInsert ? { packageInsert: config.packageInsert } : {}), ...routes, ...(config.safety ? { safety: config.safety } : {}), doses: [...config.inpatientDoses],
        ...(config.inpatientDoseBasis ? { doseBasis: { ...config.inpatientDoseBasis } } : {}),
        maxDoseQuantity: Math.min(config.inpatientMaxDoseQuantity ?? Math.max(...config.inpatientDoses.map(dose => dose.quantity)), config.safety && config.inpatientDoseBasis?.unit === config.safety.doseLimits.unit ? Math.floor(config.safety.doseLimits.maximumSingleDose / config.inpatientDoseBasis.amount) : 100),
        frequencyCodes: config.allowedFrequencyCodes.filter((code): code is 'QD' | 'BID' | 'TID' | 'QN' | 'PRN' | 'ONCE' => ['QD','BID','TID','QN','PRN','ONCE'].includes(code)),
        lots: z.array(z.object({ lot_id: z.string(), version: z.number(), quantity_on_hand: z.number(), expires_on: z.string() })).parse(lotQuery
          .all(context.workspaceId, context.epoch, row.item_id, locationId, today))
          .map(lot => ({ id: lot.lot_id, version: lot.version, quantityOnHand: lot.quantity_on_hand, expiresOn: lot.expires_on })) }]
    })
  }
  catalogPrices(context: ActorContext) {
    const medications = z.array(z.object({ item_id: z.string(), version: z.number(), price_fen: z.number(), config_json: z.string() })).parse(this.owner.database.driver.prepare(
      "SELECT item_id,version,price_fen,config_json FROM outpatient_catalog WHERE workspace_id=? AND epoch=? AND kind='medication' AND active=1").all(context.workspaceId, context.epoch))
    const services = z.array(z.object({ service_id: z.string(), version: z.number(), config_json: z.string() })).parse(this.owner.database.driver.prepare(
      "SELECT service_id,version,config_json FROM hospital_service_catalog WHERE workspace_id=? AND epoch=? AND active=1 AND json_extract(config_json,'$.inpatientBillingTrigger')='execution'").all(context.workspaceId, context.epoch))
    return {
      medications: medications.flatMap(row => this.#parseMedicationConfig(row.price_fen, row.config_json) === null ? [] : [[row.item_id, row.version, row.price_fen] as [string, number, number]]),
      services: services.map(row => [row.service_id, row.version, serviceConfigSchema.parse(JSON.parse(row.config_json)).chargeDefinition.priceFen] as [string, number, number]),
    }
  }
  medicationsAndServices(context: ActorContext) {
    const services = z.array(z.object({ service_id: z.string(), name_zh: z.string(), version: z.number(), config_json: z.string() })).parse(this.owner.database.driver.prepare(
      "SELECT * FROM hospital_service_catalog WHERE workspace_id=? AND epoch=? AND active=1 AND json_extract(config_json,'$.inpatientBillingTrigger')='execution'").all(context.workspaceId, context.epoch))
    return { medications: this.medications(context), services: services.map(row => { const config = serviceConfigSchema.parse(JSON.parse(row.config_json));
      return { id: row.service_id, display: row.name_zh, version: row.version, priceFen: config.chargeDefinition.priceFen, unit: config.billingUnit.display } }) }
  }
  orderFacts(context: ActorContext, admissionId: string, medicationOnly = false) {
    const rows = z.array(orderRowSchema).parse(this.owner.database.driver.prepare(`SELECT * FROM inpatient_order WHERE workspace_id=? AND epoch=? AND admission_id=? ${medicationOnly ? "AND kind='medication'" : ''} ORDER BY julianday(signed_at),order_id`)
      .all(context.workspaceId, context.epoch, admissionId))
    const orders = rows.map(row => this.orderDto(context, row))
    const executions = z.array(executionRowSchema).parse(this.owner.database.driver.prepare(`SELECT e.* FROM inpatient_execution e JOIN inpatient_order o
      ON o.workspace_id=e.workspace_id AND o.epoch=e.epoch AND o.order_id=e.order_id WHERE o.workspace_id=? AND o.epoch=? AND o.admission_id=? ${medicationOnly ? "AND o.kind='medication'" : ''} ORDER BY julianday(e.scheduled_for),e.execution_id`)
      .all(context.workspaceId, context.epoch, admissionId)).map(row => inpatientExecutionSchema.parse({ id: row.execution_id, orderId: row.order_id,
        scheduledFor: row.scheduled_for, status: row.status, version: row.version, ...(row.administration_id === null ? {} : { administrationId: row.administration_id }), ...(row.reason === null ? {} : { reason: row.reason }) }))
    const dispenses = z.array(z.object({ dispense_id: z.string(), execution_id: z.string(), lot_id: z.string(), quantity: z.number(), dispensed_at: z.string(), dispensed_by: z.string() })).parse(this.owner.database.driver.prepare(`SELECT d.* FROM inpatient_dispense d JOIN inpatient_execution e ON e.workspace_id=d.workspace_id AND e.epoch=d.epoch AND e.execution_id=d.execution_id
      JOIN inpatient_order o ON o.workspace_id=e.workspace_id AND o.epoch=e.epoch AND o.order_id=e.order_id WHERE o.workspace_id=? AND o.epoch=? AND o.admission_id=? ${medicationOnly ? "AND o.kind='medication'" : ''} ORDER BY julianday(d.dispensed_at),d.dispense_id`)
      .all(context.workspaceId, context.epoch, admissionId)).map(row => inpatientDispenseSchema.parse({ id: row.dispense_id, executionId: row.execution_id, lotId: row.lot_id, quantity: row.quantity, dispensedAt: row.dispensed_at, dispensedBy: row.dispensed_by }))
    return { orders, executions, dispenses }
  }
  chargeFacts(context: RepositoryContext, admissionId: string) {
    const charges = z.array(z.object({ charge_id: z.string(), kind: z.string(), source_id: z.string(), organization_id: z.string(), service_date: z.string(), amount_fen: z.number(), virtual_time: z.string(), version: z.number(), reversal_of: z.string().nullable(), reason: z.string().nullable() })).parse(this.owner.database.driver.prepare(
      'SELECT * FROM inpatient_charge WHERE workspace_id=? AND epoch=? AND admission_id=? ORDER BY julianday(virtual_time),charge_id').all(context.workspaceId, context.epoch, admissionId))
      .map(row => inpatientChargeSchema.parse({ id: row.charge_id, label: z.object({ text: z.string().min(1) }).parse(this.owner.fhir.read(context, 'ChargeItem', row.charge_id).code).text, kind: row.kind, sourceId: row.source_id, organizationId: row.organization_id, serviceDate: row.service_date, amountFen: row.amount_fen,
        virtualTime: row.virtual_time, version: row.version, ...(row.reversal_of === null ? {} : { reversalOf: row.reversal_of }), ...(row.reason === null ? {} : { reason: row.reason }) }))
    return { charges, chargesFen: charges.reduce((sum, charge) => sum + charge.amountFen, 0) }
  }
  facts(context: ActorContext, admissionId: string) {
    return { ...this.orderFacts(context, admissionId), ...this.chargeFacts(context, admissionId) }
  }
  pharmacyAdmission(context: ActorContext, admissionId: string) {
    const { row } = this.owner.readAdmissionBinding(context, admissionId)
    const patient = this.owner.fhir.read(context, 'Patient', row.patient_id)
    const names = z.array(z.object({ text: z.string().optional() })).optional().parse(patient.name)
    return { admissionId, patientId: row.patient_id, patientName: names?.[0]?.text ?? row.patient_id,
      inpatientNumber: row.inpatient_number, wardId: row.ward_id, status: row.status }
  }
  pharmacyList(context: ActorContext) {
    this.owner.assertReadRole(context, ['pharmacist'])
    const rows = z.array(z.object({ admission_id: z.string() })).parse(this.owner.database.driver.prepare(`SELECT a.admission_id FROM inpatient_admission a
      WHERE a.workspace_id=? AND a.epoch=? AND EXISTS (SELECT 1 FROM inpatient_order o WHERE o.workspace_id=a.workspace_id AND o.epoch=a.epoch AND o.admission_id=a.admission_id AND o.kind='medication')
      ORDER BY julianday(a.registered_at),a.admission_id`).all(context.workspaceId, context.epoch))
    return inpatientPharmacyListSchema.parse({ items: rows.map(row => this.pharmacyAdmission(context, row.admission_id)) })
  }
  pharmacy(context: ActorContext, admissionId: string) {
    this.owner.assertReadRole(context, ['pharmacist'])
    const admission = this.pharmacyAdmission(context, admissionId), facts = this.orderFacts(context, admissionId, true)
    const allergies = this.owner.fhir.search(context, 'AllergyIntolerance', new URLSearchParams({ patient: `Patient/${admission.patientId}`, _count: '100' })).resources
    const medicationAllergies = allergies.filter(resource => { const allergy = allergySchema.parse(resource)
      return allergy.category?.includes('medication') && allergy.clinicalStatus?.coding?.some(item => item.code === 'active') && allergy.verificationStatus?.coding?.some(item => item.code === 'confirmed')
    }).map(resource => {
      const code = z.object({ text: z.string().optional(), coding: z.array(z.object({ code: z.string(), display: z.string().optional() })).optional() }).parse(resource.code)
      return { id: resource.id, display: code.text ?? code.coding?.[0]?.display ?? code.coding?.[0]?.code ?? '药物过敏' }
    })
    return inpatientPharmacySchema.parse({ admission, ...facts,
      executions: facts.executions.map(({ administrationId: _administration, ...execution }) => execution),
      medications: this.medications(context, [...new Set(facts.orders.map(order => order.catalogItemId))]).map(({ id, display, unit, lots }) => ({ id, display, unit, lots })), medicationAllergies })
  }
  charges(context: ActorContext, admissionId: string) {
    this.owner.assertReadRole(context, ['cashier'])
    const admission = this.owner.readAdmissionBinding(context, admissionId)
    return inpatientChargesSchema.parse({ admissionId, financialStatus: admission.financialStatus, ...this.chargeFacts(context, admissionId) })
  }
  orderDto(context: ActorContext, row: OrderRow): InpatientOrder {
    const postoperative = z.object({ surgery_execution_id: z.string() }).optional().parse(this.owner.database.driver.prepare(
      'SELECT surgery_execution_id FROM inpatient_postoperative_order WHERE workspace_id=? AND epoch=? AND order_id=?').get(context.workspaceId, context.epoch, row.order_id))
    const request = this.owner.fhir.read(context, row.kind === 'medication' ? 'MedicationRequest' : 'ServiceRequest', row.order_id)
    const stopReason = z.array(z.object({ id: z.string().optional(), text: z.string() })).parse(request.note ?? [])
      .find(note => note.id === 'clinmesh-stop-reason')?.text
    const instructions = row.kind === 'medication'
      ? z.array(z.object({ patientInstruction: z.string().trim().min(1).max(500).optional() }).loose()).parse(request.dosageInstruction ?? [])[0]?.patientInstruction
      : undefined
    return inpatientOrderSchema.parse({ id: row.order_id, admissionId: row.admission_id, kind: row.kind, duration: row.duration, catalogItemId: row.catalog_item_id,
      catalogVersion: row.catalog_version, display: row.display, doseText: row.dose_text, doseQuantity: row.dose_quantity, unit: row.unit, frequencyCode: row.frequency_code,
      ...(row.kind === 'medication' ? { routeCode: medicationRouteSchema.parse(row.route_code) } : {}),
      ...(instructions === undefined ? {} : { instructions }),
      state: row.state, version: row.version, requestVersion: request.meta!.versionId,
      ...(postoperative === undefined ? {} : { surgeryExecutionId: postoperative.surgery_execution_id }),
      ...(stopReason === undefined ? {} : { stopReason }),
      signedAt: row.signed_at, signedBy: row.signed_by, organizationId: row.organization_id,
      ...(row.verified_at === null ? {} : { verifiedAt: row.verified_at }), ...(row.stopped_at === null ? {} : { stoppedAt: row.stopped_at }) })
  }
  order(context: ActorContext, admissionId: string, orderId: string) {
    const row = orderRowSchema.optional().parse(this.owner.database.driver.prepare('SELECT * FROM inpatient_order WHERE workspace_id=? AND epoch=? AND admission_id=? AND order_id=?')
      .get(context.workspaceId, context.epoch, admissionId, orderId))
    if (row === undefined) throw new InpatientError('INPATIENT_ORDER_NOT_FOUND', '未找到本次住院的医嘱', 404)
    return row
  }
  assertAdmitted(context: ActorContext, admissionId: string) {
    const admission = this.owner.admissionBinding(context, admissionId)
    if (admission.status !== 'admitted') throw new InpatientError('INPATIENT_STATE_CONFLICT', '仅在院且未办理出院的住院可以操作医嘱')
    return admission
  }
  issue(context: ActorContext, raw: unknown, idempotencyKey: string) {
    const input = inpatientOrderIssueInputSchema.parse(raw)
    return this.owner.commands.execute({ context, input, idempotencyKey, operation: 'inpatient.order.issue',
      expectedVersions: { [`Encounter/${input.admissionId}`]: input.encounterVersion }, dataSchema: inpatientFullClinicalResponseSchema.shape.data,
      authorize: () => { this.owner.assertRole(context, ['inpatient-doctor']); this.owner.admissionBinding(context,input.admissionId) } }, () => {
      this.owner.assertNotArchived(context,input.admissionId)
      const admission = this.assertAdmitted(context, input.admissionId)
      if (input.surgeryExecutionId !== undefined) this.owner.surgery.assertExecution(context, admission.id, input.surgeryExecutionId)
      if (input.expectedDrgFingerprint !== undefined)
        this.owner.drg.assertOrderReview(context, input.admissionId, input.selection, input.expectedDrgFingerprint)
      const selection = input.selection, catalog = this.catalog(context)
      if (selection.kind === 'medication' && selection.frequencyCode === 'ONCE' && input.duration !== 'temporary') throw new InpatientError('CATALOG_CONFLICT', 'ONCE 仅允许用于临时医嘱', 409, 'MEDICATION_ONCE_REQUIRES_TEMPORARY')
      let itemId: string, display: string, catalogVersion: number, unit: string, price: number, doseText = '', frequency: 'QD' | 'BID' | 'TID' | 'QN' | 'PRN' | 'ONCE' = 'QD', routeCode: MedicationRoute | null = null, quantity: number, coverageJson: string
      let quality: ReturnType<InpatientService['workflow']['clinicalQuality']['enforce']> = { effects: [] }
      if (selection.kind === 'medication') {
        const item = catalog.medications.find(item => item.id === selection.catalogItemId)
        if (item === undefined || item.version !== selection.catalogVersion) throw new InpatientError('CATALOG_CONFLICT', '住院药品目录或版本无效')
        const catalogRow = z.object({ code: z.string(), config_json: z.string() }).parse(this.owner.database.driver.prepare(
          'SELECT code, config_json FROM outpatient_catalog WHERE workspace_id=? AND epoch=? AND item_id=?').get(context.workspaceId, context.epoch, item.id))
        const config = medicationConfigSchema.parse(JSON.parse(catalogRow.config_json))
        const routes = resolveCatalogMedicationRoutes(config, item.display)
        const dose = resolveInpatientDose({ unit: config.unit, doses: config.inpatientDoses,
          ...(config.inpatientDoseBasis ? { doseBasis: config.inpatientDoseBasis } : {}),
          ...(config.inpatientMaxDoseQuantity ? { maxDoseQuantity: config.inpatientMaxDoseQuantity } : {}) }, selection.doseText)
        const safetyDose = this.owner.workflow.clinicalQuality.inpatientSafetyDose(catalogRow.config_json, selection.doseText, selection.doseQuantity) ?? selection.doseText
        const active = this.facts(context, admission.id).orders.filter(order => order.kind === 'medication' && ['signed', 'verified'].includes(order.state))
        const activeQuality = active.map(other => ({ catalogItemId: other.catalogItemId, display: other.display, pharmacologyClasses: this.owner.workflow.clinicalQuality.medicationClasses(context, other.catalogItemId) }))
        const candidate = {
          catalogItemId: item.id,
          code: catalogRow.code,
          display: item.display,
          pharmacologyClasses: config.safety?.pharmacologyClasses ?? this.owner.workflow.clinicalQuality.medicationClasses(context, item.id),
          doseLimits: config.safety?.doseLimits,
          doseText: safetyDose,
          frequencyCode: selection.frequencyCode,
        }
        const redLineCheck = () => {
          const check = this.owner.workflow.clinicalQuality.inpatientOrder(this.owner, context, admission.id, admission.patientId, candidate, activeQuality, { skipRenal: true })
          return check.redLines.length > 0 ? check : undefined
        }
        if (!medicationRouteAllowed(routes.allowedRouteCodes, selection.routeCode)) {
          throw new InpatientError('CATALOG_CONFLICT', '给药途径不符合住院药品目录允许范围', 409, 'MEDICATION_ROUTE_NOT_ALLOWED', redLineCheck())
        }
        if (!config.availableScopes.includes('inpatient') || !config.allowedFrequencyCodes.includes(selection.frequencyCode)
          || !('quantity' in dose) || dose.quantity !== selection.doseQuantity || (config.safety && medicationDoseConflict(config.safety.doseLimits, safetyDose, selection.frequencyCode) !== undefined)) {
          throw new InpatientError('CATALOG_CONFLICT', '剂量、单位、频次或每次数量不符合住院目录', 409, 'MEDICATION_DOSAGE_NOT_ALLOWED', redLineCheck())
        }
        const diagnoses = this.diagnosis(context, admission.id).entries
        if (!(config.safety ? medicationIndicationMatches(config.safety.indicationPrefixes, diagnoses.map(entry => entry.coding.code)) : diagnoses.some(entry => entry.coding.sourceLocator === 'operational:diagnosis_catalog'
          ? config.allowedDiagnosisCatalogItemIds.includes(entry.coding.id)
          : config.inpatientIndications.some(indication => indication.id === entry.coding.id && indication.system === entry.coding.system && indication.version === entry.coding.version && indication.code === entry.coding.code && indication.sourceLocator === entry.coding.sourceLocator)))) throw new InpatientError('CATALOG_CONFLICT', '本次住院确诊不符合药品适应症', 409, 'MEDICATION_DIAGNOSIS_NOT_ALLOWED')
        const allergies = this.owner.fhir.search(context, 'AllergyIntolerance', new URLSearchParams({ patient: `Patient/${admission.patientId}`, _count: '100' })).resources
        if (allergies.some(allergy => { const value = allergySchema.parse(allergy); return value.category?.includes('medication') && value.clinicalStatus?.coding?.some(c => c.code === 'active')
          && value.verificationStatus?.coding?.some(c => c.code === 'confirmed') && value.code?.coding?.some(c => c.code === catalogRow.code) })) {
          throw new InpatientError('CATALOG_CONFLICT', '药品与已确认的有效药物过敏冲突', 409, 'MEDICATION_ALLERGY_CONFLICT', redLineCheck())
        }
        for (const other of active) {
          const otherConfig = medicationConfigSchema.parse(JSON.parse(z.object({ config_json: z.string() }).parse(this.owner.database.driver.prepare('SELECT config_json FROM outpatient_catalog WHERE workspace_id=? AND epoch=? AND item_id=?').get(context.workspaceId, context.epoch, other.catalogItemId)).config_json))
          if (other.catalogItemId === item.id || (config.safety && otherConfig.safety ? medicationCombinationConflict(config.safety.pharmacologyClasses, otherConfig.safety.pharmacologyClasses) : !config.allowedCombinationIds.includes(other.catalogItemId) || !otherConfig.allowedCombinationIds.includes(item.id))) {
            throw new InpatientError('CATALOG_CONFLICT', '现有有效药品医嘱不允许此药品组合', 409, 'MEDICATION_COMBINATION_NOT_ALLOWED', redLineCheck())
          }
        }
        const medicationCheck = this.owner.workflow.clinicalQuality.inpatientOrder(this.owner, context, admission.id, admission.patientId, candidate, activeQuality)
        const indicationCheck = this.owner.workflow.clinicalQuality.checkOrderIndication({
          asOf: this.owner.virtualTime(context),
          candidateCodes: [item.id, catalogRow.code],
          catalogItemId: item.id,
          context,
          gate: 'inpatient-order',
          itemCode: catalogRow.code,
          orderDisplay: item.display,
          orderKind: 'medication',
          subject: { id: admission.id, kind: 'inpatient', patientId: admission.patientId },
        })
        quality = this.owner.workflow.clinicalQuality.enforce(context, {
          check: this.owner.workflow.clinicalQuality.mergeChecks(medicationCheck, indicationCheck),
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
        const item = catalog.services.find(item => item.id === selection.serviceId)
        if (item === undefined || item.version !== selection.serviceVersion) throw new InpatientError('CATALOG_CONFLICT', '住院服务目录或版本无效')
        const serviceRow = z.object({ code: z.string(), config_json: z.string() }).parse(this.owner.database.driver.prepare(
          'SELECT code, config_json FROM hospital_service_catalog WHERE workspace_id=? AND epoch=? AND service_id=?').get(context.workspaceId, context.epoch, item.id))
        const parsedCategory = z.object({ category: z.object({ code: z.string() }).optional() }).safeParse(JSON.parse(serviceRow.config_json) as unknown)
        const categoryCode = parsedCategory.success ? parsedCategory.data.category?.code : undefined
        const orderKind = ({
          EXAMINATION: 'examination',
          IMAGING: 'imaging',
          LABORATORY: 'laboratory',
        } as const)[categoryCode as 'EXAMINATION' | 'IMAGING' | 'LABORATORY'] ?? 'procedure'
        quality = this.owner.workflow.clinicalQuality.enforceOrderIndication(context, {
          asOf: this.owner.virtualTime(context),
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
      const id = uuidv7(), now = this.owner.virtualTime(context)
      this.owner.database.driver.prepare(`INSERT INTO inpatient_order(workspace_id,epoch,order_id,admission_id,kind,duration,catalog_item_id,catalog_version,display,dose_text,dose_quantity,unit,frequency_code,route_code,price_fen,state,organization_id,signed_at,signed_by,coverage_json)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,'signed',?,?,?,?)`).run(context.workspaceId, context.epoch, id, admission.id, selection.kind, input.duration, itemId, catalogVersion, display, doseText, quantity, unit, frequency, routeCode, price, admission.organizationId, now, context.actorId, coverageJson)
      if (input.surgeryExecutionId !== undefined) this.owner.database.driver.prepare('INSERT INTO inpatient_postoperative_order VALUES(?,?,?,?,?)')
        .run(context.workspaceId, context.epoch, admission.id, id, input.surgeryExecutionId)
      const request = this.owner.fhir.create(context, { resourceType: selection.kind === 'medication' ? 'MedicationRequest' : 'ServiceRequest', id, status: 'active', intent: 'order',
        ...(selection.kind === 'medication' ? { medication: { reference: { reference: `Medication/${itemId}`, display } }, dosageInstruction: [{ route: medicationRouteConcept(selection.routeCode), text: `${doseText} ${frequency}；每次${quantity}${unit}`, ...(selection.instructions === undefined ? {} : { patientInstruction: selection.instructions }) }] }
          : { code: { concept: { text: display } }, quantityQuantity: { value: quantity, unit } }),
        ...(input.surgeryExecutionId === undefined ? {} : selection.kind === 'medication'
          ? { supportingInformation: [{ reference: `Procedure/${input.surgeryExecutionId}` }] }
          : { supportingInfo: [{ reference: { reference: `Procedure/${input.surgeryExecutionId}` } }] }),
        subject: { reference: `Patient/${admission.patientId}` }, encounter: { reference: `Encounter/${admission.id}` }, authoredOn: now, requester: { reference: `PractitionerRole/${context.practitionerRoleId}` } })
      return {
        data: this.read(context, admission.id),
        effects: [{ kind: 'created' as const, reference: `${request.resourceType}/${id}`, versionId: '1' }, ...quality.effects],
        ...(quality.receipt === undefined ? {} : { clinicalQuality: quality.receipt }),
      }
    })
  }
  action(context: ActorContext, raw: unknown, idempotencyKey: string, action: 'verify' | 'request-stop' | 'verify-stop') {
    const input = (action === 'request-stop' ? inpatientOrderReasonInputSchema : inpatientOrderActionInputSchema).parse(raw)
    return this.owner.commands.execute({ context, input, idempotencyKey, operation: `inpatient.order.${action}`, expectedVersions: {},
      dataSchema: inpatientFullClinicalResponseSchema.shape.data, authorize: () => { this.owner.assertRole(context, action === 'request-stop' ? ['inpatient-doctor'] : ['ward-nurse']); this.owner.admissionBinding(context,input.admissionId) } }, () => {
      this.owner.assertNotArchived(context,input.admissionId)
      if (action === 'verify') this.assertAdmitted(context, input.admissionId)
      else {
        const admission = this.owner.admissionBinding(context, input.admissionId)
        if (!['admitted','discharge-pending'].includes(admission.status) || admission.financialStatus !== 'open') throw new InpatientError('INPATIENT_STATE_CONFLICT', '当前状态不能办理停嘱')
      }
      const row = this.order(context, input.admissionId, input.orderId)
      const stateAllowsAction = action === 'verify' ? row.state === 'signed'
        : action === 'request-stop' ? ['signed','verified'].includes(row.state) : row.state === 'stop-requested'
      if (row.version !== input.expectedOrderVersion || !stateAllowsAction) {
        throw new InpatientError('INPATIENT_ORDER_CONFLICT', '医嘱状态或版本已变化')
      }
      const now = this.owner.virtualTime(context)
      const effects: Effects = []
      if (action === 'request-stop') {
        const reason = 'reason' in input && typeof input.reason === 'string' ? input.reason : ''
        this.#markOrderStopRequested(context, row, now, reason, effects)
      } else {
        const state = action === 'verify' ? 'verified' : 'stopped'
        this.owner.database.driver.prepare(`UPDATE inpatient_order SET state=?,version=version+1,
          verified_at=CASE WHEN ?='verify' THEN ? ELSE verified_at END WHERE workspace_id=? AND epoch=? AND order_id=? AND version=?`)
          .run(state, action, now, context.workspaceId, context.epoch, row.order_id, row.version)
        this.owner.database.driver.prepare('INSERT INTO inpatient_order_verification VALUES(?,?,?,?,?,?,?,?)').run(context.workspaceId, context.epoch, row.order_id, action, row.version, context.actorId, context.practitionerRoleId, now)
        const request = this.owner.fhir.read(context, row.kind === 'medication' ? 'MedicationRequest' : 'ServiceRequest', row.order_id)
        const updated = this.owner.fhir.update(context, { ...request, status: action === 'verify-stop' ? (row.kind === 'medication' ? 'stopped' : 'revoked') : 'active',
          extension: [{ url: 'https://caizongyuan.github.io/clinmesh/fhir/StructureDefinition/inpatient-order-state', valueCode: state }] }, request.meta!.versionId!)
        effects.push({ kind: 'updated', reference: `${request.resourceType}/${row.order_id}`, versionId: updated.meta!.versionId! })
      }
      if (action === 'verify') {
        const fresh = this.order(context, input.admissionId, row.order_id)
        if (row.duration === 'temporary' && row.frequency_code !== 'PRN') this.createExecution(context, fresh, now, undefined, effects)
        else this.expandOrder(context, fresh, now, now, effects)
      }
      if (action === 'verify-stop') {
        const pending = z.array(executionRowSchema).parse(this.owner.database.driver.prepare("SELECT * FROM inpatient_execution WHERE workspace_id=? AND epoch=? AND order_id=? AND status IN ('pending','dispensed')").all(context.workspaceId, context.epoch, row.order_id))
        for (const execution of pending) this.updateExecution(context, execution, 'cancelled', effects)
      }
      return { data: this.read(context, input.admissionId), effects }
    })
  }
  #listAutoStoppableLongTermOrders(context: ActorContext, admissionId: string, requestId: string): OrderRow[] {
    return z.array(orderRowSchema).parse(this.owner.database.driver.prepare(`
      SELECT o.* FROM inpatient_order o
      WHERE o.workspace_id=? AND o.epoch=? AND o.admission_id=? AND o.duration='long' AND o.state IN ('signed','verified')
        AND NOT EXISTS (
          SELECT 1
          FROM inpatient_postoperative_order po
          JOIN inpatient_surgery_execution se
            ON se.workspace_id = po.workspace_id
           AND se.epoch = po.epoch
           AND se.execution_id = po.surgery_execution_id
          WHERE po.workspace_id = o.workspace_id
            AND po.epoch = o.epoch
            AND po.order_id = o.order_id
            AND se.request_id = ?
        )
      ORDER BY julianday(o.signed_at), o.order_id
    `).all(context.workspaceId, context.epoch, admissionId, requestId))
  }
  #markOrderStopRequested(context: ActorContext, row: OrderRow, now: string, stopReason: string, effects: Effects) {
    const changed = this.owner.database.driver.prepare(`
      UPDATE inpatient_order
      SET state='stop-requested', version=version+1, stopped_at=?
      WHERE workspace_id=? AND epoch=? AND order_id=? AND version=? AND state IN ('signed','verified')
    `).run(now, context.workspaceId, context.epoch, row.order_id, row.version)
    if (changed.changes !== 1) throw new InpatientError('INPATIENT_ORDER_CONFLICT', '医嘱状态或版本已变化')
    const resourceType = row.kind === 'medication' ? 'MedicationRequest' : 'ServiceRequest'
    const request = this.owner.fhir.read(context, resourceType, row.order_id)
    const updated = this.owner.fhir.update(context, {
      ...request,
      status: 'active',
      extension: [{ url: 'https://caizongyuan.github.io/clinmesh/fhir/StructureDefinition/inpatient-order-state', valueCode: 'stop-requested' }],
      note: [...(Array.isArray(request.note) ? request.note : []), { id: 'clinmesh-stop-reason', text: stopReason }],
    }, request.meta!.versionId!)
    effects.push({ kind: 'updated', reference: `${resourceType}/${row.order_id}`, versionId: updated.meta!.versionId! })
  }
  /** 仅预览术前仍有效的长期医嘱（signed/verified），供手术完成核实弹窗展示，不修改医嘱状态。 */
  previewAutoStopPreopOrders(context: ActorContext, admissionId: string, requestId: string): InpatientSurgeryAutoStopOrderPreview[] {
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
    effects: Effects,
  ) {
    const rows = this.#listAutoStoppableLongTermOrders(context, admissionId, requestId)
    if (rows.length === 0) return
    const now = this.owner.virtualTime(context)
    const stopReason = `术后医嘱重整自动停嘱：${procedureDisplay}完成（Procedure/${executionId}）`
    for (const row of rows) this.#markOrderStopRequested(context, row, now, stopReason, effects)
  }
  createExecution(context: ActorContext, order: OrderRow, time: string, reason: string | undefined, effects: Effects) {
    this.owner.assertNotArchived(context,order.admission_id)
    if (this.owner.database.driver.prepare('SELECT 1 FROM inpatient_execution WHERE workspace_id=? AND epoch=? AND order_id=? AND scheduled_for=?').get(context.workspaceId, context.epoch, order.order_id, time)) return
    const id = uuidv7()
    this.owner.database.driver.prepare("INSERT INTO inpatient_execution(workspace_id,epoch,execution_id,order_id,scheduled_for,status,reason) VALUES(?,?,?,?,?,'pending',?)").run(context.workspaceId, context.epoch, id, order.order_id, time, reason ?? null)
    this.owner.fhir.create(context, { resourceType: 'Task', id, status: 'ready', intent: 'order',
      focus: { reference: `${order.kind === 'medication' ? 'MedicationRequest' : 'ServiceRequest'}/${order.order_id}` }, for: z.object({ reference: z.string() }).parse(this.owner.fhir.read(context, 'Encounter', order.admission_id).subject),
      restriction: { period: { start: time } }, ...(reason === undefined ? {} : { description: reason }) })
    effects.push({ kind: 'created', reference: `Task/${id}`, versionId: '1' })
  }
  updateExecution(context: ActorContext, row: ExecutionRow, status: 'dispensed' | 'completed' | 'cancelled', effects: Effects, administrationId?: string) {
    const updated = this.owner.database.driver.prepare('UPDATE inpatient_execution SET status=?,version=version+1,administration_id=? WHERE workspace_id=? AND epoch=? AND execution_id=? AND version=?')
      .run(status, administrationId ?? null, context.workspaceId, context.epoch, row.execution_id, row.version)
    if (updated.changes !== 1) throw new InpatientError('INPATIENT_EXECUTION_CONFLICT', '执行单版本已变化')
    const task = this.owner.fhir.read(context, 'Task', row.execution_id)
    const resource = this.owner.fhir.update(context, { ...task, status: status === 'dispensed' ? 'in-progress' : status }, String(row.version))
    effects.push({ kind: 'updated', reference: `Task/${row.execution_id}`, versionId: resource.meta!.versionId! })
  }
  expandOrder(context: ActorContext, order: OrderRow, from: string, through: string, effects: Effects) {
    if (order.duration !== 'long' || order.frequency_code === 'PRN' || order.state !== 'verified' || order.verified_at === null) return
    const first = Math.floor((Date.parse(from) + SHANGHAI_OFFSET_MS) / 86400000), last = Math.floor((Date.parse(through) + SHANGHAI_OFFSET_MS) / 86400000)
    for (let day = first; day <= last; day += 1) for (const hour of medicationScheduledHours(order.frequency_code)) {
      const time = day * 86400000 + hour * 3600000 - SHANGHAI_OFFSET_MS
      if (time >= Date.parse(order.verified_at)) this.createExecution(context, order, new Date(time).toISOString(), undefined, effects)
    }
  }
  execution(context: ActorContext, admissionId: string, executionId: string) {
    const row = executionRowSchema.optional().parse(this.owner.database.driver.prepare(`SELECT e.* FROM inpatient_execution e JOIN inpatient_order o
      ON o.workspace_id=e.workspace_id AND o.epoch=e.epoch AND o.order_id=e.order_id WHERE e.workspace_id=? AND e.epoch=? AND e.execution_id=? AND o.admission_id=?`)
      .get(context.workspaceId, context.epoch, executionId, admissionId))
    if (row === undefined) throw new InpatientError('INPATIENT_EXECUTION_NOT_FOUND', '未找到本次住院的执行单', 404)
    return row
  }
  dispense(context: ActorContext, raw: unknown, idempotencyKey: string) {
    const input = inpatientDispenseInputSchema.parse(raw)
    return this.owner.commands.execute({ context, input, idempotencyKey, operation: 'inpatient.execution.dispense', expectedVersions: {}, dataSchema: inpatientPharmacyResponseSchema.shape.data,
      authorize: () => { this.owner.assertRole(context, ['pharmacist']); this.owner.admissionBinding(context,input.admissionId) } }, transaction => {
      this.owner.assertNotArchived(context,input.admissionId)
      const admission = this.assertAdmitted(context, input.admissionId), execution = this.execution(context, admission.id, input.executionId), order = this.order(context, admission.id, execution.order_id)
      if (order.kind !== 'medication' || order.state !== 'verified' || execution.status !== 'pending' || execution.version !== input.expectedExecutionVersion) throw new InpatientError('INPATIENT_EXECUTION_CONFLICT', '医嘱未校对、已停嘱或执行单版本已变化')
      if (!context.locationId || new Set(input.lotSelections.map(lot => lot.lotId)).size !== input.lotSelections.length || input.lotSelections.reduce((sum,lot) => sum + lot.quantity, 0) !== order.dose_quantity) throw new InpatientError('INPATIENT_DISPENSE_CONFLICT', '发药批次不能重复，合计必须等于本次所需片数')
      const now = this.owner.virtualTime(context), effects: Effects = []
      for (const selection of input.lotSelections) {
        const lot = z.object({ medication_id: z.string(), location_id: z.string(), expires_on: z.string(), quantity_on_hand: z.number(), version: z.number() }).optional().parse(this.owner.database.driver.prepare('SELECT * FROM inventory_lot WHERE workspace_id=? AND epoch=? AND lot_id=?').get(context.workspaceId, context.epoch, selection.lotId))
        if (!lot || lot.medication_id !== order.catalog_item_id || lot.location_id !== context.locationId || lot.version !== selection.expectedVersion || lot.quantity_on_hand < selection.quantity || lot.expires_on < businessDate(now)) throw new InpatientError('INPATIENT_STOCK_CONFLICT', '批次药品、库位、效期、数量或版本不可用')
        const changed = this.owner.database.driver.prepare(`UPDATE inventory_lot SET quantity_on_hand=quantity_on_hand-?,version=version+1 WHERE workspace_id=? AND epoch=? AND lot_id=? AND medication_id=? AND location_id=? AND version=? AND quantity_on_hand>=? AND expires_on>=?`)
          .run(selection.quantity, context.workspaceId, context.epoch, selection.lotId, order.catalog_item_id, context.locationId, selection.expectedVersion, selection.quantity, businessDate(now))
        if (changed.changes !== 1) throw new InpatientError('INPATIENT_STOCK_CONFLICT', '库存已被其他操作修改')
        const inventory = transaction.fhir.read(context, 'InventoryItem', selection.lotId)
        transaction.fhir.updateProjection(context, { ...inventory, netContent: { ...z.object({}).passthrough().parse(inventory.netContent), value: lot.quantity_on_hand - selection.quantity } }, String(selection.expectedVersion))
        const id = uuidv7()
        transaction.fhir.create(context, { resourceType: 'MedicationDispense', id, status: 'completed', medication: { reference: { reference: `Medication/${order.catalog_item_id}` } },
          subject: { reference: `Patient/${admission.patientId}` }, encounter: { reference: `Encounter/${admission.id}` }, authorizingPrescription: [{ reference: `MedicationRequest/${order.order_id}` }],
          performer: [{ actor: { reference: `PractitionerRole/${context.practitionerRoleId}` } }], location: { reference: `Location/${context.locationId}` }, quantity: { value: selection.quantity, unit: order.unit }, whenPrepared: now, whenHandedOver: now })
        this.owner.database.driver.prepare('INSERT INTO inpatient_dispense VALUES(?,?,?,?,?,?,?,?)').run(context.workspaceId, context.epoch, id, execution.execution_id, selection.lotId, selection.quantity, now, context.actorId)
        const movementId = uuidv7()
        this.owner.database.driver.prepare('INSERT INTO inventory_movement(workspace_id,epoch,movement_id,inpatient_dispense_id,lot_id,quantity,occurred_at) VALUES(?,?,?,?,?,?,?)')
          .run(context.workspaceId, context.epoch, movementId, id, selection.lotId, selection.quantity, now)
        effects.push({ kind: 'created', reference: `MedicationDispense/${id}`, versionId: '1' }, { kind: 'created', reference: `InventoryMovement/${movementId}`, versionId: '1' }, { kind: 'updated', reference: `InventoryItem/${selection.lotId}`, versionId: String(selection.expectedVersion + 1) })
        this.owner.billing.record(context, { admissionId: admission.id, organizationId: admission.organizationId, kind: 'medication', sourceId: id, serviceDate: businessDate(now), amountFen: order.price_fen * selection.quantity, virtualTime: now, label: `${order.display} ${selection.quantity}${order.unit}`, coverageJson: order.coverage_json }, effects)
      }
      this.updateExecution(context, execution, 'dispensed', effects)
      return { data: this.pharmacy(context, admission.id), effects }
    })
  }
  administer(context: ActorContext, raw: unknown, idempotencyKey: string) {
    const input = inpatientExecutionActionInputSchema.parse(raw)
    return this.owner.commands.execute({ context, input, idempotencyKey, operation: 'inpatient.execution.administer', expectedVersions: {}, dataSchema: inpatientFullClinicalResponseSchema.shape.data,
      authorize: () => { this.owner.assertRole(context, ['ward-nurse']); this.owner.admissionBinding(context,input.admissionId) } }, () => {
      this.owner.assertNotArchived(context,input.admissionId)
      const admission = this.assertAdmitted(context, input.admissionId), execution = this.execution(context, admission.id, input.executionId), order = this.order(context, admission.id, execution.order_id), now = this.owner.virtualTime(context)
      if (order.kind !== 'medication' || order.state !== 'verified' || execution.status !== 'dispensed' || execution.version !== input.expectedExecutionVersion || Date.parse(execution.scheduled_for) > Date.parse(now)) throw new InpatientError('INPATIENT_EXECUTION_CONFLICT', '给药须引用已校对、已发药且到期的有效执行单')
      const supplies = this.facts(context, admission.id).dispenses.filter(item => item.executionId === execution.execution_id)
      if (supplies.reduce((sum,item) => sum + item.quantity, 0) !== order.dose_quantity) throw new InpatientError('INPATIENT_DISPENSE_CONFLICT', '实际发药量不足本次给药')
      const id = uuidv7(), effects: Effects = []
      this.owner.fhir.create(context, { resourceType: 'MedicationAdministration', id, status: 'completed', medication: { reference: { reference: `Medication/${order.catalog_item_id}` } },
        subject: { reference: `Patient/${admission.patientId}` }, encounter: { reference: `Encounter/${admission.id}` }, request: { reference: `MedicationRequest/${order.order_id}` },
        partOf: supplies.map(supply => ({ reference: `MedicationDispense/${supply.id}` })), occurenceDateTime: now, recorded: now,
        performer: [{ actor: { reference: { reference: `PractitionerRole/${context.practitionerRoleId}` } } }], dosage: { route: medicationRouteConcept(medicationRouteSchema.parse(order.route_code)), text: order.dose_text, dose: { value: order.dose_quantity, unit: order.unit } } })
      effects.push({ kind: 'created', reference: `MedicationAdministration/${id}`, versionId: '1' })
      this.updateExecution(context, execution, 'completed', effects, id)
      this.completeTemporaryOrder(context, order, effects)
      return { data: this.read(context, admission.id), effects }
    })
  }
  completeService(context: ActorContext, raw: unknown, idempotencyKey: string) {
    const input = inpatientExecutionActionInputSchema.parse(raw)
    return this.owner.commands.execute({ context, input, idempotencyKey, operation: 'inpatient.execution.complete', expectedVersions: {}, dataSchema: inpatientFullClinicalResponseSchema.shape.data,
      authorize: () => { this.owner.assertRole(context, ['ward-nurse']); this.owner.admissionBinding(context,input.admissionId) } }, () => {
      this.owner.assertNotArchived(context,input.admissionId)
      const admission = this.assertAdmitted(context, input.admissionId), execution = this.execution(context, admission.id, input.executionId), order = this.order(context, admission.id, execution.order_id), now = this.owner.virtualTime(context)
      if (order.kind !== 'service' || order.state !== 'verified' || execution.status !== 'pending' || execution.version !== input.expectedExecutionVersion || Date.parse(execution.scheduled_for) > Date.parse(now)) throw new InpatientError('INPATIENT_EXECUTION_CONFLICT', '服务须引用已校对且到期的有效执行单')
      const effects: Effects = []
      this.updateExecution(context, execution, 'completed', effects)
      this.owner.billing.record(context, { admissionId: admission.id, organizationId: admission.organizationId, kind: 'service', sourceId: execution.execution_id, serviceDate: businessDate(now), amountFen: order.price_fen * order.dose_quantity, virtualTime: now, label: order.display, coverageJson: order.coverage_json }, effects)
      this.completeTemporaryOrder(context, order, effects)
      return { data: this.read(context, admission.id), effects }
    })
  }
  reverseCharge(context: ActorContext, raw: unknown, idempotencyKey: string) {
    const input = inpatientChargeReverseInputSchema.parse(raw)
    return this.owner.commands.execute({ context, input, idempotencyKey, operation: 'inpatient.charge.reverse', expectedVersions: {}, dataSchema: inpatientChargesResponseSchema.shape.data,
      authorize: () => { this.owner.assertRole(context, ['cashier']); this.owner.admissionBinding(context,input.admissionId) } }, () => {
      this.owner.assertNotArchived(context,input.admissionId)
      const effects: Effects = [], now = this.owner.virtualTime(context)
      this.owner.billing.reverse(context, { ...input, serviceDate: businessDate(now), virtualTime: now }, effects)
      return { data: this.charges(context, input.admissionId), effects }
    })
  }
  requestPrn(context: ActorContext, raw: unknown, idempotencyKey: string) {
    const input = inpatientOrderReasonInputSchema.parse(raw)
    return this.owner.commands.execute({ context, input, idempotencyKey, operation: 'inpatient.execution.request-prn', expectedVersions: {}, dataSchema: inpatientFullClinicalResponseSchema.shape.data,
      authorize: () => { this.owner.assertRole(context, ['ward-nurse']); this.owner.admissionBinding(context,input.admissionId) } }, () => {
      this.owner.assertNotArchived(context,input.admissionId)
      this.assertAdmitted(context, input.admissionId)
      const order = this.order(context, input.admissionId, input.orderId), now = this.owner.virtualTime(context)
      if (order.state !== 'verified' || order.frequency_code !== 'PRN' || order.version !== input.expectedOrderVersion) throw new InpatientError('INPATIENT_ORDER_CONFLICT', 'PRN任务须引用已校对的有效医嘱')
      if (order.duration === 'temporary' && this.owner.database.driver.prepare('SELECT 1 FROM inpatient_execution WHERE workspace_id=? AND epoch=? AND order_id=?').get(context.workspaceId, context.epoch, order.order_id)) throw new InpatientError('INPATIENT_ORDER_CONFLICT', '临时PRN医嘱只能形成一次执行任务')
      if(this.owner.database.driver.prepare('SELECT 1 FROM inpatient_execution WHERE workspace_id=? AND epoch=? AND order_id=? AND julianday(scheduled_for)=julianday(?)').get(context.workspaceId,context.epoch,order.order_id,now)) throw new InpatientError('INPATIENT_ORDER_CONFLICT','该虚拟时点已有PRN执行任务')
      if (order.kind === 'medication') {
        const catalogRow = z.object({ code: z.string(), config_json: z.string() }).parse(this.owner.database.driver.prepare(
          'SELECT code,config_json FROM outpatient_catalog WHERE workspace_id=? AND epoch=? AND item_id=?').get(context.workspaceId, context.epoch, order.catalog_item_id))
        const config = medicationConfigSchema.parse(JSON.parse(catalogRow.config_json))
        const dailyUsage = z.object({ prn_tasks: z.number(), daily_quantity: z.number() }).parse(this.owner.database.driver.prepare(`SELECT
          COALESCE(SUM(CASE WHEN o.frequency_code='PRN' THEN 1 ELSE 0 END),0) prn_tasks,
          COALESCE(SUM(o.dose_quantity),0) daily_quantity
          FROM inpatient_execution e
          JOIN inpatient_order o ON o.workspace_id=e.workspace_id AND o.epoch=e.epoch AND o.order_id=e.order_id
          JOIN outpatient_catalog c ON c.workspace_id=o.workspace_id AND c.epoch=o.epoch AND c.item_id=o.catalog_item_id
          WHERE e.workspace_id=? AND e.epoch=? AND o.admission_id=? AND o.kind='medication' AND c.code=? AND date(e.scheduled_for,'+8 hours')=date(?,'+8 hours') AND e.status<>'cancelled'`)
          .get(context.workspaceId, context.epoch, order.admission_id, catalogRow.code, now))
        if (config.safety && (dailyUsage.prn_tasks >= 4 || dailyUsage.daily_quantity + order.dose_quantity > config.safety.maximumDailyQuantity))
          throw new InpatientError('CATALOG_CONFLICT', 'PRN 当日任务已达每日极量或四次上限', 409, 'MEDICATION_DOSAGE_NOT_ALLOWED')
      }
      const effects: Effects = []
      this.createExecution(context, order, now, input.reason, effects)
      return { data: this.read(context, input.admissionId), effects }
    })
  }
  completeTemporaryOrder(context: ActorContext, order: OrderRow, effects: Effects) {
    if (order.duration !== 'temporary') return
    this.owner.database.driver.prepare("UPDATE inpatient_order SET state='completed',version=version+1 WHERE workspace_id=? AND epoch=? AND order_id=?").run(context.workspaceId, context.epoch, order.order_id)
    const request = this.owner.fhir.read(context, order.kind === 'medication' ? 'MedicationRequest' : 'ServiceRequest', order.order_id)
    const updated = this.owner.fhir.update(context, { ...request, status: 'completed' }, request.meta!.versionId!)
    effects.push({ kind: 'updated', reference: `${request.resourceType}/${order.order_id}`, versionId: updated.meta!.versionId! })
  }
  applyDueExecutions(context: ActorContext, from: string, through: string, effects: Effects) {
    const orders = z.array(orderRowSchema).parse(this.owner.database.driver.prepare(`SELECT o.* FROM inpatient_order o JOIN inpatient_admission a
      ON a.workspace_id=o.workspace_id AND a.epoch=o.epoch AND a.admission_id=o.admission_id WHERE o.workspace_id=? AND o.epoch=? AND o.state='verified' AND a.status='admitted' AND a.record_status<>'archived'`).all(context.workspaceId, context.epoch))
    for (const order of orders) this.expandOrder(context, order, from, through, effects)
  }
  diagnosis(context: ActorContext, admissionId: string) {
    const revision = z.object({ revision: z.number() }).parse(this.owner.database.driver.prepare(
      'SELECT COALESCE(MAX(revision),0) revision FROM inpatient_diagnosis_confirmation WHERE workspace_id=? AND epoch=? AND admission_id=?')
      .get(context.workspaceId, context.epoch, admissionId)).revision
    const rows = z.array(z.object({ condition_id: z.string(), role: z.enum(['primary', 'secondary']), coding_json: z.string(), note: z.string().nullable(), admission_condition: z.enum(['1','2','3','4']), ordinal: z.number().int().positive() })).parse(this.owner.database.driver.prepare(
      'SELECT * FROM inpatient_diagnosis_entry WHERE workspace_id=? AND epoch=? AND admission_id=? AND revision=? ORDER BY ordinal')
      .all(context.workspaceId, context.epoch, admissionId, revision))
    return inpatientDiagnosisSchema.parse({ revision, entries: rows.map(row => ({ conditionId: row.condition_id, role: row.role, admissionCondition: row.admission_condition, ordinal: row.ordinal, coding: JSON.parse(row.coding_json), ...(row.note === null ? {} : { note: row.note }) })) })
  }
  read(context: ActorContext, admissionId: string) {
    this.owner.assertRole(context, ['inpatient-doctor','ward-nurse','medical-records'])
    const admission = this.owner.detail(context, admissionId).admission
    const latestVitalSigns = this.owner.workflow.clinicalScores.latestInpatientVitalSigns(context, admissionId)
    const riskAssessment = this.owner.workflow.clinicalScores.latestRiskAssessment(context, admissionId)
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
    return this.owner.commands.execute({ context, input, idempotencyKey, operation: 'inpatient.diagnosis.confirm',
      expectedVersions: { [`Encounter/${input.admissionId}`]: input.encounterVersion }, dataSchema: inpatientFullClinicalResponseSchema.shape.data,
      authorize: () => { this.owner.assertRole(context, ['inpatient-doctor']); this.owner.admissionBinding(context,input.admissionId) } }, () => {
      this.owner.assertNotArchived(context,input.admissionId)
      const admission = this.owner.detail(context, input.admissionId).admission
      if (!['admitted','discharge-pending','departed','cleared'].includes(admission.status)) throw new InpatientError('INPATIENT_STATE_CONFLICT', '尚未入科，不能确认诊断')
      const previous = this.diagnosis(context, input.admissionId)
      if (previous.revision !== input.expectedRevision) throw new InpatientError('INPATIENT_DIAGNOSIS_CONFLICT', '诊断确认版本已变化')
      const catalog = this.catalog(context).diagnoses
      const selected = input.entries.map(entry => {
        const reference = this.owner.referenceData.diagnosisById(context, entry.catalogItemId)
        const coding = reference === undefined ? catalog.find(item => item.id === entry.catalogItemId) : { id: reference.id, system: reference.system, version: reference.version, code: reference.code, display: reference.display, sourceLocator: reference.sourceLocator, releaseId: this.owner.referenceData.current().releaseId }
        if (coding === undefined) throw new InpatientError('CATALOG_CONFLICT', '诊断目录不存在或已停用')
        return { ...entry, coding }
      })
      const now = this.owner.virtualTime(context)
      const effects: Array<{ kind: 'created' | 'updated'; reference: string; versionId: string }> = []
      for (const entry of previous.entries) {
        const existing = this.owner.fhir.read(context, 'Condition', entry.conditionId)
        const { clinicalStatus: _status, ...rest } = existing
        const updated = this.owner.fhir.update(context, { ...rest, verificationStatus: { coding: [{ system: 'http://terminology.hl7.org/CodeSystem/condition-ver-status', code: 'entered-in-error' }] } }, existing.meta!.versionId!)
        effects.push({ kind: 'updated', reference: `Condition/${updated.id}`, versionId: updated.meta!.versionId! })
      }
      this.owner.database.driver.prepare('INSERT INTO inpatient_diagnosis_confirmation VALUES(?,?,?,?,?,?)').run(context.workspaceId, context.epoch, input.admissionId, previous.revision + 1, context.actorId, now)
      const entries = selected.map((entry,index) => {
        const condition = this.owner.fhir.create(context, { resourceType: 'Condition', id: uuidv7(),
          category: [{ coding: [{ system: 'http://terminology.hl7.org/CodeSystem/condition-category', code: 'encounter-diagnosis' }] }],
          clinicalStatus: { coding: [{ system: 'http://terminology.hl7.org/CodeSystem/condition-clinical', code: 'active' }] },
          verificationStatus: { coding: [{ system: 'http://terminology.hl7.org/CodeSystem/condition-ver-status', code: 'confirmed' }] },
          code: { coding: [{ system: entry.coding.system, version: entry.coding.version, code: entry.coding.code, display: entry.coding.display }], text: entry.coding.display },
          subject: { reference: `Patient/${admission.patientId}` }, encounter: { reference: `Encounter/${admission.id}` }, recordedDate: now,
          extension: [{ url: 'https://caizongyuan.github.io/clinmesh/fhir/StructureDefinition/inpatient-admission-condition', valueCode: entry.admissionCondition }],
          participant: [{ actor: { reference: `PractitionerRole/${context.practitionerRoleId}` } }], ...(entry.note === undefined ? {} : { note: [{ text: entry.note }] }) })
        this.owner.database.driver.prepare('INSERT INTO inpatient_diagnosis_entry VALUES(?,?,?,?,?,?,?,?,?,?)').run(context.workspaceId, context.epoch, admission.id, previous.revision + 1, condition.id, entry.role, JSON.stringify(entry.coding), entry.note ?? null, entry.admissionCondition, index+1)
        effects.push({ kind: 'created', reference: `Condition/${condition.id}`, versionId: '1' })
        return { condition: [{ reference: { reference: `Condition/${condition.id}` } }], use: [{ coding: [{ system: 'https://caizongyuan.github.io/clinmesh/fhir/CodeSystem/encounter-diagnosis-role', code: entry.role }] }] }
      })
      const encounter = this.owner.fhir.read(context, 'Encounter', admission.id)
      const updated = this.owner.fhir.update(context, { ...encounter, diagnosis: entries }, input.encounterVersion)
      effects.push({ kind: 'updated', reference: `Encounter/${admission.id}`, versionId: updated.meta!.versionId! })
      return { data: this.read(context, admission.id), effects }
    })
  }
}

const serviceConfigSchema = z.object({ billingUnit: z.object({ display: z.string() }), chargeDefinition: z.object({ priceFen: z.number().int().nonnegative() }), inpatientBillingTrigger: z.literal('execution') })
const allergySchema = z.object({ category: z.array(z.string()).optional(), clinicalStatus: z.object({ coding: z.array(z.object({ code: z.string() })).optional() }).optional(),
  verificationStatus: z.object({ coding: z.array(z.object({ code: z.string() })).optional() }).optional(), code: z.object({ coding: z.array(z.object({ code: z.string() })).optional() }).optional() })
const orderRowSchema = z.object({ order_id: z.string(), admission_id: z.string(), kind: z.enum(['medication','service']), duration: z.enum(['long','temporary']), catalog_item_id: z.string(), catalog_version: z.number(),
 display: z.string(), dose_text: z.string(), dose_quantity: z.number(), unit: z.string(), frequency_code: z.enum(['QD','BID','TID','QN','PRN','ONCE']), route_code: medicationRouteSchema.nullable(), price_fen: z.number(), state: inpatientMedicationOrderSchema.shape.state,
 version: z.number(), organization_id: z.string(), signed_at: z.string(), signed_by: z.string(), verified_at: z.string().nullable(), stopped_at: z.string().nullable(), coverage_json: z.string().nullable() })
const executionRowSchema = z.object({ execution_id: z.string(), order_id: z.string(), scheduled_for: z.string(), status: inpatientExecutionSchema.shape.status, version: z.number(), administration_id: z.string().nullable(), reason: z.string().nullable() })
type OrderRow = z.infer<typeof orderRowSchema>
type ExecutionRow = z.infer<typeof executionRowSchema>
type Effects = Array<{ kind: 'created' | 'updated'; reference: string; versionId: string }>
export function businessDate(time: string) { return formatShanghaiDateBucket(time) }
