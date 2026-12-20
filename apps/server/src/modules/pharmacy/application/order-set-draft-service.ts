import type { PharmacyActiveRuntimeSummary } from '../ports.ts'
import { combinePackItems } from '../domain/order-set-template-registry.ts'
import type { ClinicalScoreBundle } from '@clinmesh/contracts/clinical-scores'
import type { PackSourceSummary } from '@clinmesh/contracts/guideline-topics'
import { laboratoryServiceSnapshotSchema } from '@clinmesh/contracts/his'
import type {
  OrderSetDraft,
  OrderSetDraftBundle,
  OrderSetDraftItem,
  OrderSetPatientFacts,
  OrderSetReason,
  OrderSetScope,
  OrderSetTemplateId,
  OrderSetTemplateList,
  OrderSetTemplateOption,
} from '@clinmesh/contracts/order-set-templates'
import { resolveInpatientDose } from '@clinmesh/core/inpatient-dose'
import {
  medicationDailyFrequency,
  medicationQuantityAllowed,
  medicationRegimenDoseAllowed,
  medicationRouteAllowed,
} from '@clinmesh/core/medication-safety'
import {
  orderSetOutpatientQuantity,
  type OrderSetActiveOrderFact,
  type OrderSetInFlightInvestigationFact,
  type OrderSetScreeningFacts,
} from '@clinmesh/core/order-set-screening'
import { z } from 'zod'
import type { ActorContext, CommandExecutor, FhirRepository } from '../../../kernel/index.ts'
import { laboratoryOutpatientPrice } from '../../billing/ports.ts'
import type { CdsPort } from '../../cds/ports.ts'
import type { DiagnosticsPort } from '../../diagnostics/ports.ts'
import {
  resolveCatalogMedicationRoutes,
  type HospitalCatalogRepository,
} from '../../hospital-catalog/index.ts'
import {
  getOrderSetTemplateEntry,
  listOrderSetTemplates,
  listRegisteredOrderSetEntries,
  type RegisteredOrderSetTemplateEntry,
} from '../infra/order-set-template-loader.ts'
import {
  allergyIntoleranceResourceSchema,
  canonicalJsonHash,
  evaluateOrderSetItem,
  orderSetMedicationConfigSchema,
  orderSetUnavailable,
  type OrderSetActiveDeduplicationContext,
  type OrderSetCatalogResolver,
} from '../domain/pharmacy-helpers.ts'
import type {
  PharmacyContextPort,
  PharmacyDiseasePackRuntimePort,
  PharmacyInpatientContextPort,
  PharmacyInpatientSurgeryContext,
  PharmacyOutpatientContextPort,
} from '../ports.ts'
import type { InpatientOrders } from './inpatient-orders.ts'
import {
  createPharmacyInpatientError,
  createPharmacyWorkflowError,
} from './pharmacy-events.ts'

export type OrderSetCdsPort = Pick<
  CdsPort,
  | 'inpatientClinicalScoreSnapshot'
  | 'latestInpatientVitalSignsWithWeight'
  | 'medicationClasses'
  | 'outpatientClinicalScoreSnapshot'
>

export type OrderSetDiagnosticsPort = Pick<
  DiagnosticsPort,
  | 'examinationServiceCatalog'
  | 'examinationState'
  | 'inpatientInvestigationCatalogSync'
  | 'readInpatientInvestigationSnapshot'
>

export interface OrderSetInpatientDependencies {
  readonly commands: CommandExecutor
  readonly inpatientContext: PharmacyInpatientContextPort
  readonly orders: InpatientOrders
}

export interface OrderSetDraftServiceOptions {
  readonly catalogRepository: HospitalCatalogRepository
  readonly cds: OrderSetCdsPort
  readonly commands: CommandExecutor
  readonly contextPort: PharmacyContextPort
  readonly diagnostics: OrderSetDiagnosticsPort
  readonly diseasePacks?: PharmacyDiseasePackRuntimePort | undefined
  readonly fhir: FhirRepository
  readonly inpatient?: OrderSetInpatientDependencies | undefined
  readonly outpatientContext: PharmacyOutpatientContextPort
}

/** 门诊与住院共用的组套草稿预装配：只读取正式事实与院内目录，不写入任何业务表。 */
export class OrderSetDraftService {
  readonly #catalog: HospitalCatalogRepository
  #cds: OrderSetCdsPort
  readonly #commands: CommandExecutor
  readonly #context: PharmacyContextPort
  #diagnostics: OrderSetDiagnosticsPort
  #diseasePacks: PharmacyDiseasePackRuntimePort | undefined
  readonly #fhir: FhirRepository
  #inpatient: OrderSetInpatientDependencies | undefined
  readonly #outpatient: PharmacyOutpatientContextPort

  constructor(options: OrderSetDraftServiceOptions) {
    this.#catalog = options.catalogRepository
    this.#cds = options.cds
    this.#commands = options.commands
    this.#context = options.contextPort
    this.#diagnostics = options.diagnostics
    this.#diseasePacks = options.diseasePacks
    this.#fhir = options.fhir
    this.#inpatient = options.inpatient
    this.#outpatient = options.outpatientContext
  }

  setDiseasePacks(diseasePacks: PharmacyDiseasePackRuntimePort): void {
    this.#diseasePacks = diseasePacks
  }

  attachDependencies(options: {
    readonly cds?: OrderSetCdsPort | undefined
    readonly diagnostics?: OrderSetDiagnosticsPort | undefined
    readonly diseasePacks?: PharmacyDiseasePackRuntimePort | undefined
    readonly inpatient?: OrderSetInpatientDependencies | undefined
  }): void {
    if (options.cds !== undefined) this.#cds = options.cds
    if (options.diagnostics !== undefined) this.#diagnostics = options.diagnostics
    if (options.diseasePacks !== undefined) this.#diseasePacks = options.diseasePacks
    if (options.inpatient !== undefined) this.#inpatient = options.inpatient
  }

  listTemplates(context: ActorContext, scope?: OrderSetScope): OrderSetTemplateList {
    const auditInput = scope === undefined ? {} : { scope }
    try {
      if (!['administrator', 'outpatient-doctor', 'inpatient-doctor'].includes(context.roleCode)) {
        throw createPharmacyWorkflowError(this.#context, 'ROLE_NOT_ALLOWED', '当前岗位无权读取专病组套模板定义')
      }
      const all = listOrderSetTemplates(this.#diseasePacks?.registryForContext?.(context) ?? this.#diseasePacks?.registry)
      const items = scope === undefined
        ? [...all]
        : all.filter(template => template.scopes.includes(scope))
      this.#commands.auditRead(context, 'catalog.order-set-templates.list', auditInput, 'success')
      return { items }
    } catch (error) {
      try {
        this.#commands.auditRead(context, 'catalog.order-set-templates.list', auditInput, 'failed')
      } catch {
        /* preserve original error */
      }
      throw error
    }
  }

  #subjectRuntime(context: ActorContext, subject: { id: string; kind: 'outpatient' | 'inpatient'; patientId: string }, evaluatedAt: string) {
    const activeRuntime = this.#diseasePacks?.activeRuntimeSummaryForSubject(context, subject, evaluatedAt)
    const registry = activeRuntime?.registry ?? this.#diseasePacks?.registryForSubject?.(context, subject) ?? this.#diseasePacks?.registry
    return { activeRuntime, registry }
  }

  readOutpatient(context: ActorContext, caseId: string, templateId?: OrderSetTemplateId): OrderSetDraftBundle {
    const auditInput = templateId === undefined ? { caseId } : { caseId, templateId }
    try {
      this.#outpatient.requireDoctorCase(context, caseId)
      if (this.#outpatient.assertCaseReadable !== undefined) {
        this.#outpatient.assertCaseReadable(context, caseId)
      } else {
        this.#outpatient.assertCaseResponsibility(context, caseId)
      }
      const row = this.#outpatient.readCaseById(context, caseId)
      if (row === undefined) {
        throw createPharmacyWorkflowError(this.#context, 'WORKFLOW_CONFLICT', '未找到门诊病例')
      }
      const evaluatedAt = this.#context.virtualTime(context)
      const { activeRuntime, registry } = this.#subjectRuntime(
        context,
        { id: caseId, kind: 'outpatient', patientId: row.patient_id },
        evaluatedAt,
      )
      const entries = this.#templates(
        'outpatient',
        templateId,
        reason => createPharmacyWorkflowError(
          this.#context,
          'WORKFLOW_CONFLICT',
          reason,
          undefined,
          'ORDER_SET_SCOPE_NOT_APPLICABLE',
        ),
        activeRuntime,
        registry,
      )
      const scores = this.#cds.outpatientClinicalScoreSnapshot(context, caseId)
      const vitals = scores.vitalSigns
      const facts = this.#facts(
        context,
        row.patient_id,
        scores,
        'triage',
        vitals?.weightKg === undefined ? undefined : { ...vitals, weightKg: vitals.weightKg },
      )
      const bundle = this.#bundle(
        entries,
        'outpatient',
        facts,
        this.#outpatientCatalog(context),
        {
          caseId,
          encounterId: row.encounter_id,
          encounterVersion: scores.encounterVersion,
          scope: 'outpatient',
        },
        evaluatedAt,
        undefined,
        undefined,
        activeRuntime,
        templateId,
      )
      this.#commands.auditRead(context, 'doctor.case.order-set-drafts.read', auditInput, 'success')
      return bundle
    } catch (error) {
      try {
        this.#commands.auditRead(context, 'doctor.case.order-set-drafts.read', auditInput, 'failed')
      } catch {
        /* preserve original error */
      }
      throw error
    }
  }

  readInpatient(
    context: ActorContext,
    admissionId: string,
    templateIdOrOptions?: OrderSetTemplateId | {
      readonly surgeryExecutionId?: string | undefined
      readonly templateId?: OrderSetTemplateId | undefined
    },
  ): OrderSetDraftBundle {
    const inpatient = this.#requireInpatient()
    const options = typeof templateIdOrOptions === 'string'
      ? { templateId: templateIdOrOptions }
      : (templateIdOrOptions ?? {})
    const { surgeryExecutionId, templateId } = options
    const auditInput = {
      admissionId,
      ...(templateId === undefined ? {} : { templateId }),
      ...(surgeryExecutionId === undefined ? {} : { surgeryExecutionId }),
    }
    try {
      inpatient.inpatientContext.assertReadRole(context, ['inpatient-doctor'])
      const binding = inpatient.inpatientContext.readAdmissionBinding(context, admissionId)
      let surgeryContext: PharmacyInpatientSurgeryContext | undefined
      if (surgeryExecutionId !== undefined) {
        inpatient.inpatientContext.assertSurgeryExecution(context, admissionId, surgeryExecutionId)
        surgeryContext = inpatient.inpatientContext.readSurgeryExecutionContext(
          context,
          admissionId,
          surgeryExecutionId,
        )
        if (surgeryContext === undefined) {
          throw createPharmacyInpatientError(
            this.#context,
            'INPATIENT_SURGERY_EXECUTION_REQUIRED',
            '术后医嘱组套须引用本次住院已完成的手术',
          )
        }
      }
      const evaluatedAt = this.#context.virtualTime(context)
      const { activeRuntime, registry } = this.#subjectRuntime(
        context,
        { id: admissionId, kind: 'inpatient', patientId: binding.patientId },
        evaluatedAt,
      )
      const entries = this.#inpatientTemplates(templateId, surgeryContext, activeRuntime, registry)
      const scores = this.#cds.inpatientClinicalScoreSnapshot(context, admissionId)
      const weighted = this.#cds.latestInpatientVitalSignsWithWeight(context, admissionId)
      const facts = this.#facts(
        context,
        binding.patientId,
        scores,
        'inpatient-nursing',
        weighted?.weightKg === undefined ? undefined : { ...weighted, weightKg: weighted.weightKg },
      )
      const deduplication = this.#inpatientDeduplicationContext(
        inpatient,
        context,
        admissionId,
        surgeryContext !== undefined,
      )
      const target: OrderSetDraftBundle['target'] = {
        admissionId,
        encounterVersion: scores.encounterVersion,
        scope: 'inpatient',
        ...(surgeryContext === undefined
          ? {}
          : {
              preopOrderPolicy: surgeryContext.preopOrderPolicy,
              surgeryExecutionId: surgeryContext.executionId,
              surgeryProcedureCode: surgeryContext.procedureCode,
              surgeryProcedureDisplay: surgeryContext.procedureDisplay,
            }),
      }
      const bundle = this.#bundle(
        entries,
        'inpatient',
        facts,
        this.#inpatientCatalog(inpatient, context),
        target,
        evaluatedAt,
        this.#hydrationCautions(inpatient, context, admissionId, scores),
        deduplication,
        activeRuntime,
        templateId,
      )
      inpatient.commands.auditRead(context, 'inpatient.order-set-drafts.read', auditInput, 'success')
      return bundle
    } catch (error) {
      try {
        inpatient.commands.auditRead(context, 'inpatient.order-set-drafts.read', auditInput, 'failed')
      } catch {
        /* preserve original error */
      }
      throw error
    }
  }

  #requireInpatient(): OrderSetInpatientDependencies {
    if (this.#inpatient === undefined) {
      throw createPharmacyInpatientError(
        this.#context,
        'MODULE_NOT_READY',
        '住院医嘱组套依赖尚未挂载，无法读取住院组套草稿',
        503,
      )
    }
    return this.#inpatient
  }

  #inpatientDeduplicationContext(
    inpatient: OrderSetInpatientDependencies,
    context: ActorContext,
    admissionId: string,
    alwaysApply: boolean,
  ): OrderSetActiveDeduplicationContext {
    const activeOrders: OrderSetActiveOrderFact[] = inpatient.orders.orderFacts(context, admissionId).orders
      .filter(order => ['signed', 'verified'].includes(order.state))
      .map(order => {
        if (order.kind === 'medication') {
          const row = this.#catalog.findOutpatientMedicationItem(
            context.workspaceId,
            context.epoch,
            order.catalogItemId,
          )
          const parsedConfig = row === undefined
            ? undefined
            : orderSetMedicationConfigSchema.safeParse(JSON.parse(row.config_json))
          const config = parsedConfig?.success ? parsedConfig.data : undefined
          return {
            catalogItemId: order.catalogItemId,
            code: row?.code,
            display: order.display,
            drugConceptCode: config?.drugConcept?.code,
            duration: order.duration,
            genericName: config?.product?.genericName ?? config?.drugConcept?.display,
            kind: 'medication' as const,
            orderId: order.id,
            pharmacologyClasses: this.#cds.medicationClasses(context, order.catalogItemId),
            reference: `MedicationRequest/${order.id}`,
          }
        }
        return {
          catalogItemId: order.catalogItemId,
          display: order.display,
          duration: order.duration,
          kind: 'service' as const,
          orderId: order.id,
          reference: `ServiceRequest/${order.id}`,
        }
      })
    const investigations = this.#diagnostics.readInpatientInvestigationSnapshot(context, admissionId)
    const inFlightStatuses = new Set(['issued', 'accepted', 'in-progress', 'generation-failed'])
    const inFlightInvestigations: OrderSetInFlightInvestigationFact[] = [
      ...investigations.laboratoryRequests
        .filter(request => inFlightStatuses.has(request.status))
        .map(request => ({
          catalogItemId: request.catalogItemId,
          display: request.laboratoryService?.nameZh ?? request.referenceConcept?.display ?? request.catalogItemId,
          kind: 'laboratory' as const,
          reference: `ServiceRequest/${request.serviceRequestId}`,
          referenceCode: request.laboratoryService?.referenceConcept.code ?? request.referenceConcept?.code,
          status: request.status,
        })),
      ...investigations.examinationRequests
        .filter(request => inFlightStatuses.has(request.status))
        .map(request => ({
          catalogItemId: request.service.id,
          display: request.service.name,
          examCode: request.service.examCode,
          kind: 'examination' as const,
          reference: `ServiceRequest/${request.serviceRequestId}`,
          status: request.status,
        })),
    ]
    return { activeOrders, alwaysApply, inFlightInvestigations }
  }

  #inpatientTemplates(
    templateId: OrderSetTemplateId | undefined,
    surgeryContext: { readonly procedureCode: string; readonly procedureDisplay: string } | undefined,
    activeRuntime?: PharmacyActiveRuntimeSummary,
    registry = this.#diseasePacks?.registry,
  ): RegisteredOrderSetTemplateEntry[] {
    if (templateId === undefined) {
      const allowedPackIds = activeRuntime?.hasStageScopeRestriction === true
        ? new Set(activeRuntime.allowedPackOrderSetIds)
        : undefined
      return listRegisteredOrderSetEntries(registry).filter(entry =>
        entry.template.scopes.includes('inpatient')
        && (!entry.ownerPack || !activeRuntime?.blockedPackIds?.includes(entry.ownerPack.packId))
        && (entry.ownerPack === undefined || allowedPackIds === undefined || allowedPackIds.has(entry.template.id))
        && (surgeryContext === undefined
          ? entry.template.applicableProcedureCodes === undefined
          : entry.template.applicableProcedureCodes?.includes(surgeryContext.procedureCode) === true),
      )
    }
    const [entry] = this.#templates(
      'inpatient',
      templateId,
      reason => createPharmacyInpatientError(this.#context, 'ORDER_SET_SCOPE_NOT_APPLICABLE', reason),
      activeRuntime,
      registry,
    )
    const template = entry!.template
    if (template.applicableProcedureCodes !== undefined) {
      if (surgeryContext === undefined) {
        throw createPharmacyInpatientError(
          this.#context,
          'ORDER_SET_SCOPE_NOT_APPLICABLE',
          `术后组套 ${template.titleZh} 须绑定适用术式的已完成手术`,
        )
      }
      if (!template.applicableProcedureCodes.includes(surgeryContext.procedureCode)) {
        throw createPharmacyInpatientError(
          this.#context,
          'ORDER_SET_SCOPE_NOT_APPLICABLE',
          `术后组套 ${template.titleZh} 不适用于已完成术式 ${surgeryContext.procedureDisplay}（${surgeryContext.procedureCode}）`,
        )
      }
    }
    const applicable = this.#inpatientTemplates(undefined, surgeryContext, activeRuntime, registry)
    return applicable.some(item => item.template.id === templateId) ? applicable : [...applicable, entry!]
  }

  #templates(
    scope: OrderSetScope,
    templateId: OrderSetTemplateId | undefined,
    conflict: (reason: string) => Error,
    activeRuntime?: PharmacyActiveRuntimeSummary,
    registry = this.#diseasePacks?.registry,
  ): RegisteredOrderSetTemplateEntry[] {
    if (templateId === undefined) {
      const allowedPackIds = activeRuntime?.hasStageScopeRestriction === true
        ? new Set(activeRuntime.allowedPackOrderSetIds)
        : undefined
      return listRegisteredOrderSetEntries(registry).filter(entry => (
        entry.template.scopes.includes(scope)
        && (!entry.ownerPack || !activeRuntime?.blockedPackIds?.includes(entry.ownerPack.packId))
        && (entry.ownerPack === undefined || allowedPackIds === undefined || allowedPackIds.has(entry.template.id))
      ))
    }
    const entry = getOrderSetTemplateEntry(templateId, registry)
    if (entry.ownerPack && activeRuntime?.blockedPackIds?.includes(entry.ownerPack.packId)) {
      throw conflict('本次就诊未采用对应专病包，无法生成组套')
    }
    if (!entry.template.scopes.includes(scope)) {
      throw conflict(`组套 ${entry.template.titleZh} 不适用于${scope === 'outpatient' ? '门诊' : '住院'}`)
    }
    if (scope === 'inpatient') return [entry]
    const applicable = this.#templates(scope, undefined, conflict, activeRuntime, registry)
    return applicable.some(item => item.template.id === templateId) ? applicable : [...applicable, entry]
  }

  #facts(
    context: ActorContext,
    patientId: string,
    scores: ClinicalScoreBundle,
    vitalSource: 'triage' | 'inpatient-nursing',
    weighted: { observationId: string; observationVersion: string; recordedAt: string; weightKg: number } | undefined,
  ): OrderSetPatientFacts {
    const egfr = scores.scores.find(score => score.id === 'ckd-epi-2021-egfr')!
    const vitals = scores.vitalSigns
    const allergies = this.#fhir.search(
      context,
      'AllergyIntolerance',
      new URLSearchParams({ _count: '100', patient: `Patient/${patientId}` }),
    ).resources.flatMap(resource => {
      const allergy = allergyIntoleranceResourceSchema.parse(resource)
      if (
        !allergy.category?.includes('medication')
        || !allergy.clinicalStatus?.coding?.some(item => item.code === 'active')
        || !allergy.verificationStatus?.coding?.some(item => item.code === 'confirmed')
      ) {
        return []
      }
      return (allergy.code?.coding ?? []).map(coding => ({
        code: coding.code,
        display: coding.display ?? allergy.code?.text ?? coding.code,
        reference: `AllergyIntolerance/${allergy.id ?? resource.id}`,
      }))
    })
    return {
      allergies: allergies.slice(0, 100),
      egfr: egfr.status === 'complete'
        ? { sourceReferences: egfr.sourceReferences.slice(0, 8), status: 'present', valueMlMin173: egfr.value }
        : { missingInputs: egfr.missingInputs, status: 'missing' },
      vitalSigns: vitals === null
        ? { source: vitalSource, status: 'missing' }
        : {
            diastolicMmHg: vitals.bloodPressure.diastolicMmHg,
            pulseBpm: vitals.pulseBpm,
            recordedAt: vitals.recordedAt,
            reference: `Observation/${vitals.observationId}`,
            source: vitalSource,
            status: 'present',
            systolicMmHg: vitals.bloodPressure.systolicMmHg,
            versionId: vitals.observationVersion,
          },
      weight: weighted === undefined
        ? { status: 'missing' }
        : {
            recordedAt: weighted.recordedAt,
            reference: `Observation/${weighted.observationId}`,
            status: 'present',
            versionId: weighted.observationVersion,
            weightKg: weighted.weightKg,
          },
    }
  }

  #hydrationCautions(
    inpatient: OrderSetInpatientDependencies,
    context: ActorContext,
    admissionId: string,
    scores: ClinicalScoreBundle,
  ): OrderSetReason[] {
    const reasons: OrderSetReason[] = []
    const hfDx = inpatient.orders.diagnosis(context, admissionId).entries.find(entry => entry.coding.code.startsWith('I50'))
    if (hfDx !== undefined) {
      reasons.push({
        code: 'heart-failure-or-reduced-lvef',
        messageZh: `已确认心力衰竭诊断（${hfDx.coding.display} ${hfDx.coding.code}）：围术期水化滴速须减至 0.5 mL/kg/h 并严密监测心功能与容量负荷。`,
        observedValue: null,
        severity: 'caution',
        sourceReference: `Condition/${hfDx.conditionId}`,
        threshold: null,
      })
    }
    const killip = scores.riskAssessment?.values.killipClass ?? null
    if (killip !== null && killip !== 'I') {
      reasons.push({
        code: 'heart-failure-or-reduced-lvef',
        messageZh: `住院风险评估提示 Killip ${killip} 级心功能不全：围术期水化滴速须减至 0.5 mL/kg/h 并核对容量状态后再开立。`,
        observedValue: null,
        severity: 'caution',
        sourceReference: `Observation/${scores.riskAssessment!.observationId}`,
        threshold: null,
      })
    }
    const latestTte = this.#diagnostics.examinationState(context, admissionId).requests
      .filter(req => req.service.examCode === 'tte' && (req.status === 'reported' || req.status === 'acknowledged') && req.report !== undefined)
      .toSorted((left, right) => Date.parse(right.report!.issuedAt) - Date.parse(left.report!.issuedAt))[0]?.report
    const lvef = latestTte?.results.find(item => item.code === 'lvef' && typeof item.value === 'number')
    if (latestTte !== undefined && lvef !== undefined && typeof lvef.value === 'number' && lvef.value <= 35) {
      const value = Math.round(lvef.value * 10) / 10
      reasons.push({
        code: 'heart-failure-or-reduced-lvef',
        messageZh: `经胸超声心动图 LVEF ${value}% ≤ 35%：围术期水化滴速须减至 0.5 mL/kg/h 并严密监测容量负荷。`,
        observedValue: value,
        severity: 'caution',
        sourceReference: `DiagnosticReport/${latestTte.diagnosticReportId}`,
        threshold: 35,
      })
    }
    return reasons
  }

  #bundle(
    entries: readonly RegisteredOrderSetTemplateEntry[],
    scope: OrderSetScope,
    facts: OrderSetPatientFacts,
    catalog: OrderSetCatalogResolver,
    target: OrderSetDraftBundle['target'],
    evaluatedAt: string,
    hydrationCautions: readonly OrderSetReason[] = [],
    deduplication?: OrderSetActiveDeduplicationContext,
    activeRuntime?: {
      readonly primaryPack?: PackSourceSummary | undefined
      readonly sourcePacks: readonly PackSourceSummary[]
    },
    templateId?: OrderSetTemplateId,
  ): OrderSetDraftBundle {
    const vitals = facts.vitalSigns.status === 'present' ? facts.vitalSigns : undefined
    const screening: OrderSetScreeningFacts = {
      egfr: facts.egfr.status === 'present'
        ? { reference: facts.egfr.sourceReferences[0]?.reference ?? null, value: facts.egfr.valueMlMin173 }
        : null,
      pulseBpm: vitals === undefined ? null : { reference: vitals.reference, value: vitals.pulseBpm },
      systolicMmHg: vitals === undefined ? null : { reference: vitals.reference, value: vitals.systolicMmHg },
      weightKg: facts.weight.status === 'present'
        ? { reference: facts.weight.reference, value: facts.weight.weightKg }
        : null,
    }
    const screened = entries.map(entry => {
      const template = entry.template
      const applyDedupe = deduplication !== undefined
        && (deduplication.alwaysApply || template.applicableProcedureCodes !== undefined)
      const items = template.items
        .filter(item => item.scopes.includes(scope))
        .map(item => evaluateOrderSetItem(
          item,
          screening,
          facts,
          catalog,
          item.key === 'isotonic-saline-hydration' || item.key === 'postop-saline-hydration' ? hydrationCautions : [],
          applyDedupe ? deduplication : undefined,
        ))
      return { packId: entry.ownerPack?.packId, items }
    })
    const combined = combinePackItems(screened, templateId === undefined ? 'all' : 'single')
    const drafts = entries.map((entry, index): OrderSetDraft => {
      const template = entry.template
      const items = combined[index]!
      const count = (disposition: OrderSetDraftItem['disposition']) =>
        items.filter(item => item.disposition === disposition).length
      const { items: _templateItems, ...templateSummary } = template
      return {
        counts: {
          excluded: count('excluded'),
          needsReview: count('needs-review'),
          ready: count('ready'),
          skipped: count('skipped'),
          unavailable: count('unavailable'),
        },
        fingerprint: canonicalJsonHash({
          facts,
          items,
          target,
          template: { fingerprint: template.fingerprint, id: template.id, version: template.version },
        }),
        items,
        ...(entry.ownerPack === undefined
          ? {}
          : {
              packId: entry.ownerPack.packId,
              packVersion: entry.ownerPack.packVersion,
            }),
        template: templateSummary,
      }
    })
    const derivedSourcePacks = new Map<string, PackSourceSummary>()
    for (const sp of activeRuntime?.sourcePacks ?? []) {
      derivedSourcePacks.set(sp.packId, sp)
    }
    if (derivedSourcePacks.size === 0 && templateId !== undefined) {
      for (const entry of entries) {
        if (entry.template.id === templateId && entry.ownerPack !== undefined) {
          derivedSourcePacks.set(entry.ownerPack.packId, entry.ownerPack)
        }
      }
    }
    const sourcePacks = [...derivedSourcePacks.values()]
    const primaryPack = activeRuntime?.primaryPack ?? sourcePacks[0]
    return {
      drafts: templateId === undefined ? drafts : drafts.filter(draft => draft.template.id === templateId),
      evaluatedAt,
      ...(primaryPack === undefined
        ? {}
        : {
            packId: primaryPack.packId,
            packVersion: primaryPack.packVersion,
          }),
      patientFacts: facts,
      ...(sourcePacks.length === 0 ? {} : { sourcePacks }),
      target,
    }
  }

  #outpatientCatalog(context: ActorContext): OrderSetCatalogResolver {
    const examinations = this.#diagnostics.examinationServiceCatalog(context).items
    return {
      examination: option => {
        const match = examinations.find(item => item.service.examCode === option.examCode)
        if (match === undefined || !match.available) return orderSetUnavailable('catalog-unavailable', '本院尚未开展该功能检查')
        if (match.service.outpatientBilling === undefined) {
          return orderSetUnavailable('catalog-unpriced', '该功能检查未配置本院门诊价格')
        }
        return {
          candidate: {
            catalogVersion: match.service.version,
            display: match.service.name,
            examCode: option.examCode,
            indication: option.indication,
            kind: 'examination',
            outpatientBilling: match.service.outpatientBilling,
            priceFen: match.service.outpatientBilling.priceFen,
            serviceId: match.service.id,
          },
        }
      },
      laboratory: option => {
        const entry = this.#laboratoryServices(context, option)[0]
        if (entry === undefined) return orderSetUnavailable('catalog-unavailable', '本院目录未发布该检验项目')
        if (entry.snapshot === undefined) return orderSetUnavailable('catalog-unavailable', `${entry.nameZh} 本院门诊暂未开展`)
        const service = entry.snapshot
        const price = laboratoryOutpatientPrice(service)
        if (price === undefined) return orderSetUnavailable('catalog-unpriced', `${service.nameZh} 未配置本院门诊价格`)
        const indicationCodes = service.allowedIndicationCodes.length > 0
          ? service.allowedIndicationCodes
          : ['clinical-evaluation']
        return {
          candidate: {
            catalogItemId: service.id,
            catalogVersion: service.version,
            display: service.nameZh,
            indicationCode: indicationCodes[0]!,
            indicationCodes,
            kind: 'laboratory',
            outpatientBilling: price,
            priceFen: price.priceFen,
          },
        }
      },
      medication: option => {
        const resolved = this.#medicationEntry(context, option.medicationKey)
        if (resolved === undefined) return orderSetUnavailable('catalog-unavailable', '本院药房未启用该药品')
        const { codes, config, row } = resolved
        const routes = resolveCatalogMedicationRoutes(config, row.name_zh)
        const strength = config.inpatientDoseBasis === undefined
          ? config.product?.strength
          : `${config.inpatientDoseBasis.amount} ${config.inpatientDoseBasis.unit}`
        const quantity = strength === undefined
          ? undefined
          : orderSetOutpatientQuantity({
              courseDays: option.courseDays,
              doseText: option.doseText,
              frequencyCode: option.frequencyCode,
              prnQuantity: option.prnQuantity,
              strength,
            })
        if (
          (config.availableScopes !== undefined && !config.availableScopes.includes('outpatient'))
          || (config.allowedCourseDays !== undefined && !config.allowedCourseDays.includes(option.courseDays))
          || !medicationRouteAllowed(routes.allowedRouteCodes, option.routeCode)
          || !medicationRegimenDoseAllowed(config, option.doseText, option.frequencyCode)
          || quantity === undefined
          || !medicationQuantityAllowed(config, quantity, option.courseDays, option.frequencyCode)
        ) {
          return orderSetUnavailable('catalog-rule-mismatch', `${row.name_zh} 的组套剂量、途径、频次或数量不符合本院门诊药事规则`)
        }
        return {
          candidate: {
            catalogItemId: row.item_id,
            catalogVersion: row.version,
            display: row.name_zh,
            doseText: option.doseText,
            frequencyCode: option.frequencyCode,
            inpatient: null,
            instructionsZh: option.instructionsZh ?? null,
            kind: 'medication',
            outpatient: { courseDays: option.frequencyCode === 'ONCE' ? 1 : option.courseDays, quantity },
            routeCode: option.routeCode,
          },
          codes,
        }
      },
      service: () => orderSetUnavailable('catalog-unavailable', '病房护理服务仅适用于住院医嘱'),
    }
  }

  #inpatientCatalog(inpatient: OrderSetInpatientDependencies, context: ActorContext): OrderSetCatalogResolver {
    const investigations = this.#diagnostics.inpatientInvestigationCatalogSync(context).items
    const { medications, services } = inpatient.orders.medicationsAndServices(context)
    return {
      examination: option => {
        const serviceId = this.#catalog.findActiveExaminationServiceIdByExamCode(
          context.workspaceId,
          context.epoch,
          option.examCode,
        )
        if (serviceId === undefined) return orderSetUnavailable('catalog-unavailable', '本院尚未开展该功能检查')
        const item = investigations.find(candidate => candidate.id === serviceId && candidate.kind === 'examination')
        if (item === undefined || item.unavailableReason === 'unpriced' || item.priceFen === undefined) {
          return orderSetUnavailable('catalog-unpriced', '该功能检查未声明住院价目')
        }
        if (!item.available) return orderSetUnavailable('catalog-unavailable', '本院住院暂未开展该功能检查')
        return {
          candidate: {
            catalogVersion: item.version,
            display: item.display,
            examCode: option.examCode,
            indication: option.indication,
            kind: 'examination',
            outpatientBilling: null,
            priceFen: item.priceFen,
            serviceId: item.id,
          },
        }
      },
      laboratory: option => {
        const labServices = this.#laboratoryServices(context, option)
        if (labServices.length === 0) return orderSetUnavailable('catalog-unavailable', '本院目录未发布该检验项目')
        const entries = labServices.flatMap(service => {
          const matched = investigations.find(candidate => candidate.id === service.id && candidate.kind === 'laboratory')
          return matched === undefined ? [] : [matched]
        })
        const ready = entries.find(entry => entry.available && entry.priceFen !== undefined)
        if (ready === undefined) {
          return entries.some(entry => entry.unavailableReason === 'unpriced' || entry.priceFen === undefined)
            ? orderSetUnavailable('catalog-unpriced', `${labServices[0]!.nameZh} 未声明住院价目`)
            : orderSetUnavailable('catalog-unavailable', `${labServices[0]!.nameZh} 本院住院暂未开展`)
        }
        const indicationCodes = ready.indicationCodes.length > 0 ? ready.indicationCodes : ['clinical-evaluation']
        return {
          candidate: {
            catalogItemId: ready.id,
            catalogVersion: ready.version,
            display: ready.display,
            indicationCode: indicationCodes[0]!,
            indicationCodes,
            kind: 'laboratory',
            outpatientBilling: null,
            priceFen: ready.priceFen!,
          },
          referenceCode: option.referenceCode,
        }
      },
      medication: option => {
        const resolved = this.#medicationEntry(context, option.medicationKey)
        const item = resolved === undefined
          ? undefined
          : medications.find(candidate => candidate.id === resolved.row.item_id)
        if (resolved === undefined || item === undefined) {
          return orderSetUnavailable('catalog-unavailable', '本院住院药品目录未启用该药品')
        }
        const dose = resolveInpatientDose(
          {
            doses: item.doses,
            unit: item.unit,
            ...(item.doseBasis ? { doseBasis: item.doseBasis } : {}),
            ...(item.maxDoseQuantity === undefined ? {} : { maxDoseQuantity: item.maxDoseQuantity }),
          },
          option.doseText,
        )
        if (
          !('quantity' in dose)
          || !item.frequencyCodes.includes(option.frequencyCode)
          || !medicationRouteAllowed(item.allowedRouteCodes, option.routeCode)
          || (item.safety !== undefined
            && dose.quantity * medicationDailyFrequency(option.frequencyCode) > item.safety.maximumDailyQuantity)
        ) {
          return orderSetUnavailable('catalog-rule-mismatch', `${item.display} 的组套剂量、途径或频次不符合本院住院药事规则`)
        }
        return {
          candidate: {
            catalogItemId: item.id,
            catalogVersion: item.version,
            display: item.display,
            doseText: option.doseText,
            frequencyCode: option.frequencyCode,
            inpatient: { doseQuantity: dose.quantity, duration: option.inpatientDuration },
            instructionsZh: option.instructionsZh ?? null,
            kind: 'medication',
            outpatient: null,
            routeCode: option.routeCode,
          },
          codes: resolved.codes,
          drugConceptCode: resolved.config.drugConcept?.code,
          genericName: resolved.config.product?.genericName ?? resolved.config.drugConcept?.display,
          pharmacologyClasses: resolved.config.safety?.pharmacologyClasses
            ?? this.#cds.medicationClasses(context, item.id),
        }
      },
      service: option => {
        const item = services.find(candidate => candidate.id === option.serviceId)
        if (item === undefined) return orderSetUnavailable('catalog-unavailable', '本院住院服务目录未启用该护理服务')
        if (item.priceFen <= 0) return orderSetUnavailable('catalog-unpriced', `${item.display} 未声明有效住院服务价格`)
        return {
          candidate: {
            display: item.display,
            duration: option.inpatientDuration,
            kind: 'service',
            priceFen: item.priceFen,
            quantity: option.quantity,
            serviceId: item.id,
            serviceVersion: item.version,
            unit: item.unit,
          },
        }
      },
    }
  }

  #laboratoryServices(context: ActorContext, option: Extract<OrderSetTemplateOption, { kind: 'laboratory' }>) {
    return this.#catalog
      .listDoctorOrderableLaboratoryServicesByReferenceCode(
        context.workspaceId,
        context.epoch,
        option.referenceSystem,
        option.referenceCode,
      )
      .map(row => {
        const parsed = z.object({ laboratoryService: laboratoryServiceSnapshotSchema }).safeParse(JSON.parse(row.config_json))
        return {
          id: row.service_id,
          nameZh: row.name_zh,
          snapshot: parsed.success ? parsed.data.laboratoryService : undefined,
        }
      })
  }

  #medicationEntry(context: ActorContext, key: string) {
    // 常备药品沿用 PCI 固定数据包身份时为 medication-pci-*，其余为 medication-*。
    const primary = `medication-pci-${key}`
    const fallback = `medication-${key}`
    const row = this.#catalog.findPreferredOutpatientMedication(
      context.workspaceId,
      context.epoch,
      primary,
      fallback,
    )
    if (row === undefined) return undefined
    const config = orderSetMedicationConfigSchema.parse(JSON.parse(row.config_json))
    const codes = [row.code, config.product?.code, config.drugConcept?.code].filter(
      (code): code is string => code !== undefined,
    )
    return { codes, config, row }
  }
}
