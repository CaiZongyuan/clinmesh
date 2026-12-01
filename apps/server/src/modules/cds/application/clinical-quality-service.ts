import type {
  ClinicalOverrideInput,
  ClinicalQualityAlert,
  ClinicalQualityCheck,
  ClinicalQualityGate,
  ClinicalQualityReceipt,
  ClinicalQualityRedLine,
} from '@clinmesh/contracts/clinical-quality'
import type { ClinicalScoreBundle } from '@clinmesh/contracts/clinical-scores'
import { medicationSafetyRuleSchema, type MedicationSafetyRule } from '@clinmesh/contracts/medication-safety'
import {
  antibioticIndicationFindings,
  chestPainWorkupFindings,
  classDuplicationFindings,
  clinicalOverrideCovers,
  dischargeSecondaryPreventionFindings,
  doseLimitFindings,
  nonIschemicPciFindings,
  renalMedicationFindings,
  renalMonitoredClasses,
  secondaryPreventionClasses,
  type QualityEvidence,
  type QualityMedication,
  type RenalFunctionFact,
} from '@clinmesh/core/clinical-quality'
import { resolveInpatientDose } from '@clinmesh/core/inpatient-dose'
import { v7 as uuidv7 } from 'uuid'
import { z } from 'zod'
import type { ActorContext, CommandEffect, CommandExecutor, FhirRepository } from '../../../kernel/index.ts'
import { inpatientMedicationConfigSchema } from '../../hospital-catalog/index.ts'
import type { CdsRepository } from '../infra/cds-repository.ts'
import {
  ClinicalQualityError,
  ClinicalQualityReadError,
  type CdsClinicalDataPort,
  type CdsInpatientDataPort,
  type CdsMedicationCatalogPort,
  type CdsOutpatientDataPort,
  type QualityMedicationCandidate,
} from '../ports.ts'
import type { ClinicalScoreService } from './clinical-score-service.ts'
import { extractSupplementaryIndicators } from './guideline-topic-service.ts'

export { ClinicalQualityError, ClinicalQualityReadError, type QualityMedicationCandidate }

const catalogConfigSchema = z.object({ safety: medicationSafetyRuleSchema.optional() }).loose()

interface Facts {
  allergyCodes?: ReadonlySet<string> | undefined
  activeMedications?: readonly QualityMedication[] | undefined
  diagnosisCodes?: readonly string[] | undefined
  medications?: readonly QualityMedicationCandidate[] | undefined
  renal?: (() => RenalFunctionFact) | undefined
}

export interface ClinicalQualityServiceOptions {
  readonly clinicalData: CdsClinicalDataPort
  readonly commands: CommandExecutor
  readonly fhir: FhirRepository
  readonly medicationCatalog: CdsMedicationCatalogPort
  readonly outpatientData: CdsOutpatientDataPort
  readonly repository: CdsRepository
  readonly scores: ClinicalScoreService
}

/** 基于正式临床事实的双层事中质控；由各业务 Command 在同一写事务内调用，HTTP、CLI、Agent 与页面不复制规则。 */
export class ClinicalQualityService {
  readonly #clinicalData: CdsClinicalDataPort
  readonly #commands: CommandExecutor
  readonly #fhir: FhirRepository
  readonly #medicationCatalog: CdsMedicationCatalogPort
  readonly #outpatientData: CdsOutpatientDataPort
  readonly #repository: CdsRepository
  readonly #scores: ClinicalScoreService

  constructor(options: ClinicalQualityServiceOptions) {
    this.#clinicalData = options.clinicalData
    this.#commands = options.commands
    this.#fhir = options.fhir
    this.#medicationCatalog = options.medicationCatalog
    this.#outpatientData = options.outpatientData
    this.#repository = options.repository
    this.#scores = options.scores
  }

  medicationSafety(context: Pick<ActorContext, 'workspaceId' | 'epoch'>, catalogItemId: string): MedicationSafetyRule | undefined {
    const entry = this.#medicationCatalog.readMedication(context, catalogItemId, { medicationKindOnly: true })
    const parsed = entry === undefined ? undefined : catalogConfigSchema.safeParse(JSON.parse(entry.configJson))
    return (parsed?.success ? parsed.data.safety : undefined) ?? this.#medicationCatalog.standardMedicationSafety(catalogItemId)
  }

  medicationClasses(context: Pick<ActorContext, 'workspaceId' | 'epoch'>, catalogItemId: string): string[] {
    return [...(this.medicationSafety(context, catalogItemId)?.pharmacologyClasses ?? [])]
  }

  /** 将住院制剂单位或效价剂量（如“1 片”、“6250 IU”）换算为药事极量比较所需的有效剂量字符串。 */
  inpatientSafetyDose(configJson: string, doseText: string | undefined, doseQuantity?: number): string | undefined {
    if (doseText === undefined) return undefined
    const parsed = inpatientMedicationConfigSchema.safeParse(JSON.parse(configJson))
    if (!parsed.success) return doseText
    const config = parsed.data
    const resolved = resolveInpatientDose({
      unit: config.unit,
      doses: config.inpatientDoses,
      ...(config.inpatientDoseBasis ? { doseBasis: config.inpatientDoseBasis } : {}),
      ...(config.inpatientMaxDoseQuantity ? { maxDoseQuantity: config.inpatientMaxDoseQuantity } : {}),
    }, doseText.trim())
    const match = /^(\d+(?:\.\d+)?)\s*([^\s\d]+)$/.exec(doseText.trim())
    const qty = 'quantity' in resolved ? resolved.quantity : match && match[2] === config.unit ? doseQuantity ?? Number(match[1]) : undefined
    if (config.safety?.doseLimits.unit === config.unit && qty !== undefined && Number.isFinite(qty)) return `${qty} ${config.unit}`
    if (match && match[2] === config.unit && qty !== undefined && Number.isFinite(qty)) {
      const strength = /^(\d+(?:\.\d+)?)\s*(mg|g|mL|IU)/i.exec(config.product.strength)
      const basis = config.inpatientDoseBasis ?? (strength ? { amount: Number(strength[1]), unit: strength[2]! } : undefined)
      if (basis !== undefined) return `${qty * basis.amount} ${basis.unit}`
    }
    return doseText
  }

  outpatientPrescription(context: ActorContext, input: {
    caseId?: string | undefined
    patientId?: string | undefined
    diagnosisCodes?: readonly string[] | undefined
    medications: readonly QualityMedicationCandidate[]
  }): ClinicalQualityCheck {
    return this.#check(context, 'outpatient-prescription', {
      allergyCodes: input.patientId === undefined ? undefined : this.#outpatientData.patientAllergyCodes(context, input.patientId),
      diagnosisCodes: input.diagnosisCodes,
      medications: input.medications,
      renal: input.caseId === undefined ? undefined : () => renalFact(this.#scores.outpatientSnapshot(context, input.caseId!)),
    })
  }

  outpatientCompletion(context: ActorContext, input: { caseId: string; encounterId: string }): ClinicalQualityCheck {
    const indicators = extractSupplementaryIndicators({
      caseId: input.caseId,
      clinicalData: this.#clinicalData,
      context,
      encounterId: input.encounterId,
      fhir: this.#fhir,
    })
    return this.#result(context, 'outpatient-completion', [], chestPainWorkupFindings({
      presentation: evidence('急性胸痛就诊依据', indicators.acsEligibility),
      ecg: indicators.ecgSummary && { label: '12 导联心电图报告', reference: indicators.ecgSummary.sourceReference, versionId: indicators.ecgSummary.versionId },
      troponin: indicators.troponinSeries && { label: '心肌肌钙蛋白', reference: indicators.troponinSeries.latestReference, versionId: indicators.troponinSeries.versionId },
    }))
  }

  inpatientOrder(
    inpatient: CdsInpatientDataPort,
    context: ActorContext,
    admissionId: string,
    patientId: string,
    medication: QualityMedicationCandidate,
    active: readonly QualityMedication[],
    options?: { skipRenal?: boolean },
  ): ClinicalQualityCheck {
    return this.#check(context, 'inpatient-order', {
      activeMedications: active,
      allergyCodes: this.#outpatientData.patientAllergyCodes(context, patientId),
      diagnosisCodes: inpatient.listDiagnosisCodes(context, admissionId),
      medications: [medication],
      renal: options?.skipRenal ? undefined : () => renalFact(this.#scores.inpatientSnapshot(inpatient, context, admissionId)),
    })
  }

  inpatientPciPlan(
    inpatient: CdsInpatientDataPort,
    context: ActorContext,
    admissionId: string,
    options?: { requestId?: string | undefined; reportReferences?: readonly string[] | undefined },
  ): ClinicalQualityCheck {
    const reports = inpatient.readAngiographyReports(context, admissionId).filter(item => item.status === 'final' || item.status === 'partial')
    const draft = options?.requestId === undefined
      ? undefined
      : inpatient.listPciSelectionDrafts(context, admissionId).find(item => item.requestId === options.requestId)
    const refIds = (options?.reportReferences ?? []).flatMap(ref => ref.startsWith('DiagnosticReport/') ? [ref.slice('DiagnosticReport/'.length)] : [])
    const report = (draft === undefined
      ? undefined
      : reports.find(item => item.id === draft.reportId && item.version === draft.reportVersion)
        ?? reports.find(item => item.id === draft.reportId))
      ?? (refIds.length > 0 ? reports.find(item => refIds.includes(item.id)) : undefined)
      ?? reports[0]
    return this.#result(context, 'inpatient-pci-plan', [], report === undefined ? [] : nonIschemicPciFindings(
      report.vessels,
      { label: '冠脉造影功能学报告', reference: `DiagnosticReport/${report.id}`, versionId: String(report.version) },
    ))
  }

  /** 截止时点为出院医嘱开立时刻：签离前排除已停医嘱；离院后结合 action_trace 序列区分签离前已停与签离后按出区要求停嘱。 */
  inpatientDischarge(
    inpatient: CdsInpatientDataPort,
    context: ActorContext,
    admissionId: string,
    patientId: string,
    cutoff: string,
    issueEventId?: string,
  ): ClinicalQualityCheck {
    const indicators = extractSupplementaryIndicators({
      caseId: admissionId,
      clinicalData: this.#clinicalData,
      context,
      encounterId: admissionId,
      fhir: this.#fhir,
      inpatient: { actor: context, data: inpatient },
      patientId,
    })
    const orders = this.#clinicalData.listActiveLongTermInpatientMedicationsAtDischarge(
      context,
      admissionId,
      cutoff,
      issueEventId,
    )
    const longTermClasses = [...new Set(orders.map(order => order.catalogItemId))]
      .flatMap(catalogItemId => this.medicationClasses(context, catalogItemId))
      .filter(item => (secondaryPreventionClasses as readonly string[]).includes(item))
    return this.#result(
      context,
      'inpatient-discharge',
      [],
      dischargeSecondaryPreventionFindings({ cad: evidence('冠心病/PCI 依据', indicators.cadEligibility), longTermClasses }),
    )
  }

  readOutpatient(context: ActorContext, input: { encounterId: string; gate: 'outpatient-prescription' | 'outpatient-completion' }): ClinicalQualityCheck {
    return this.#auditedRead(context, 'encounter.clinical-quality.read', input, () => {
      this.#outpatientData.assertRole(context, ['outpatient-doctor'])
      const outpatientCase = this.#outpatientData.caseByEncounter(context, input.encounterId)
      this.#outpatientData.assertCaseResponsibility(context, outpatientCase.caseId)
      if (input.gate === 'outpatient-completion') {
        return this.outpatientCompletion(context, { caseId: outpatientCase.caseId, encounterId: input.encounterId })
      }
      const items = this.#clinicalData.readOutpatientPrescriptionDraftItems(context, outpatientCase.caseId)
      const medications: QualityMedicationCandidate[] = items.flatMap(item => {
        const entry = this.#medicationCatalog.readMedication(context, item.catalogItemId, { medicationKindOnly: true })
        if (entry === undefined) return []
        const safety = this.medicationSafety(context, item.catalogItemId)
        return [{
          catalogItemId: item.catalogItemId,
          code: entry.code,
          display: entry.nameZh,
          pharmacologyClasses: [...(safety?.pharmacologyClasses ?? [])],
          doseLimits: safety?.doseLimits,
          doseText: item.doseText,
          frequencyCode: item.frequencyCode,
        }]
      })
      return this.outpatientPrescription(context, {
        caseId: outpatientCase.caseId,
        patientId: outpatientCase.patientId,
        diagnosisCodes: this.#outpatientData.confirmedDiagnosisCodes(context, outpatientCase.caseId),
        medications,
      })
    })
  }

  readInpatient(inpatient: CdsInpatientDataPort, context: ActorContext, input: {
    admissionId: string
    gate: 'inpatient-order' | 'inpatient-pci-plan' | 'inpatient-discharge'
    catalogItemId?: string | undefined
    doseText?: string | undefined
    frequencyCode?: string | undefined
  }): ClinicalQualityCheck {
    return this.#auditedRead(context, 'inpatient.clinical-quality.read', input, () => {
      inpatient.assertReadRole(context, ['inpatient-doctor'])
      const admission = inpatient.readAdmissionBinding(context, input.admissionId)
      if (input.gate === 'inpatient-pci-plan') return this.inpatientPciPlan(inpatient, context, admission.id)
      if (input.gate === 'inpatient-discharge') {
        const latestIssue = admission.status === 'admitted' ? undefined : inpatient.readLatestDischargeIssueEvent(context, admission.id)
        return this.inpatientDischarge(inpatient, context, admission.id, admission.patientId, latestIssue?.virtualTime ?? inpatient.virtualTime(context), latestIssue?.id)
      }
      const item = input.catalogItemId === undefined
        ? undefined
        : this.#medicationCatalog.readMedication(context, input.catalogItemId, { activeOnly: true, medicationKindOnly: true })
      if (item === undefined) throw new ClinicalQualityReadError('住院药品目录项不存在或未启用')
      const safety = this.medicationSafety(context, input.catalogItemId!)
      const medication: QualityMedicationCandidate = {
        catalogItemId: input.catalogItemId!,
        code: item.code,
        display: item.nameZh,
        pharmacologyClasses: [...(safety?.pharmacologyClasses ?? [])],
        doseLimits: safety?.doseLimits,
        doseText: this.inpatientSafetyDose(item.configJson, input.doseText),
        frequencyCode: input.frequencyCode,
      }
      const active = inpatient.listActiveMedicationOrders(context, admission.id)
        .map(order => ({ catalogItemId: order.catalogItemId, display: order.display, pharmacologyClasses: this.medicationClasses(context, order.catalogItemId) }))
      return this.inpatientOrder(inpatient, context, admission.id, admission.patientId, medication, active)
    })
  }

  /** 在调用方的 Command 事务内执行：红线或未覆盖警示时整笔回滚，越权放行时写入正式留痕并返回回执片段。 */
  enforce(context: ActorContext, input: {
    check: ClinicalQualityCheck
    operation: string
    override?: ClinicalOverrideInput | undefined
    patientId: string
    subjectReference: string
  }): { effects: CommandEffect[]; receipt?: ClinicalQualityReceipt } {
    const { check } = input
    if (check.redLines.length > 0) {
      throw new ClinicalQualityError('CLINICAL_QUALITY_RED_LINE', `命中药事安全红线，不可越权提交：${check.redLines.map(item => `${item.code} ${item.message}`).join('；')}`, check)
    }
    if (check.alerts.length === 0) return { effects: [] }
    if (!clinicalOverrideCovers(input.override, check.alerts)) {
      throw new ClinicalQualityError(
        'CLINICAL_QUALITY_ALERT',
        `临床质控警示待处理（${check.alerts.map(item => item.code).join('、')}）：补齐检查或医嘱后重试，或附 clinicalOverride 逐项确认全部警示并说明原因`,
        check,
      )
    }
    const override = input.override!
    const overrideId = uuidv7()
    const recordedAt = check.evaluatedAt
    this.#repository.insertQualityOverride(context, {
      actorId: context.actorId,
      alerts: check.alerts,
      gate: check.gate,
      note: override.note,
      operation: input.operation,
      overrideId,
      patientId: input.patientId,
      practitionerRoleId: context.practitionerRoleId ?? null,
      reasonCode: override.reasonCode,
      recordedAt,
      subjectReference: input.subjectReference,
    })
    return {
      effects: [{ kind: 'created', reference: `ClinicalQualityOverride/${overrideId}`, versionId: '1' }],
      receipt: { alerts: check.alerts, gate: check.gate, override: { note: override.note, reasonCode: override.reasonCode }, overrideId, recordedAt },
    }
  }

  #check(context: ActorContext, gate: ClinicalQualityGate, facts: Facts): ClinicalQualityCheck {
    const medications = facts.medications ?? []
    const redLines: ClinicalQualityRedLine[] = []
    const alerts: ClinicalQualityAlert[] = []
    if (facts.allergyCodes !== undefined) {
      for (const medication of medications) {
        if (medication.code !== undefined && facts.allergyCodes.has(medication.code)) {
          redLines.push({
            code: 'MEDICATION_ALLERGY_CONFLICT',
            tier: 'red-line',
            message: `${medication.display}与已确认的有效药物过敏冲突。`,
            evidence: [],
            catalogItemId: medication.catalogItemId,
          })
        }
      }
    }
    redLines.push(...doseLimitFindings(medications))
    redLines.push(...classDuplicationFindings(medications, facts.activeMedications))
    if (medications.some(medication => medication.pharmacologyClasses.some(item => (renalMonitoredClasses as readonly string[]).includes(item))) && facts.renal !== undefined) {
      const renal = renalMedicationFindings(medications, facts.renal())
      redLines.push(...renal.redLines)
      alerts.push(...renal.alerts)
    }
    alerts.push(...antibioticIndicationFindings(medications, facts.diagnosisCodes ?? []))
    return this.#result(context, gate, redLines, alerts)
  }

  #result(context: ActorContext, gate: ClinicalQualityGate, redLines: ClinicalQualityRedLine[], alerts: ClinicalQualityAlert[]): ClinicalQualityCheck {
    return {
      alerts,
      evaluatedAt: this.#outpatientData.virtualTime(context),
      gate,
      redLines,
      status: redLines.length > 0 ? 'blocked' : alerts.length > 0 ? 'alert' : 'pass',
    }
  }

  #auditedRead(context: ActorContext, operation: string, input: unknown, read: () => ClinicalQualityCheck): ClinicalQualityCheck {
    let result: ClinicalQualityCheck
    try {
      result = read()
    } catch (error) {
      try { this.#commands.auditRead(context, operation, input, 'failed') } catch { /* preserve original error */ }
      throw error
    }
    this.#commands.auditRead(context, operation, input, 'success')
    return result
  }
}

function evidence(label: string, value: { sourceReference: string; valueText: string; versionId: string } | undefined): QualityEvidence | undefined {
  return value === undefined ? undefined : { label: `${label}：${value.valueText}`.slice(0, 240), reference: value.sourceReference, versionId: value.versionId }
}

function renalFact(bundle: ClinicalScoreBundle): RenalFunctionFact {
  const egfr = bundle.scores.find(score => score.id === 'ckd-epi-2021-egfr')
  if (egfr?.status === 'complete') {
    return { status: 'measured', egfr: egfr.value, evidence: egfr.sourceReferences.map(item => ({ label: item.label.slice(0, 240), reference: item.reference, versionId: item.versionId })) }
  }
  return egfr?.missingInputs.includes('serumCreatinine') ? { status: 'creatinine-missing' } : { status: 'not-computable' }
}
