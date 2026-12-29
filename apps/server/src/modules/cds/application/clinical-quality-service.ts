import type {
  ClinicalOverrideInput,
  ClinicalQualityAlert,
  ClinicalQualityCheck,
  ClinicalQualityGate,
  ClinicalQualityPendingIndication,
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
import { resolveEffectiveConceptVocabulary } from '@clinmesh/core/concept-vocabulary'
import { resolveInpatientDose } from '@clinmesh/core/inpatient-dose'
import { evaluateOrderIndicationRules, hasPotentialOrderIndicationRules, type OrderIndicationOrderKind } from '@clinmesh/core/indication-rules'
import { v7 as uuidv7 } from 'uuid'
import { z } from 'zod'
import { canonicalJsonHash, type ActorContext, type CommandEffect, type CommandExecutor, type FhirRepository } from '../../../kernel/index.ts'
import { inpatientMedicationConfigSchema } from '../../hospital-catalog/index.ts'
import type { CdsRepository } from '../infra/cds-repository.ts'
import {
  ClinicalQualityError,
  ClinicalQualityReadError,
  type CdsClinicalDataPort,
  type CdsDiseasePackRuntimePort,
  type CdsFactLedgerPort,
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
  activeMedications?: readonly (QualityMedication | QualityMedicationCandidate)[] | undefined
  diagnosisCodes?: readonly string[] | undefined
  medications?: readonly QualityMedicationCandidate[] | undefined
  renal?: (() => RenalFunctionFact) | undefined
}

export interface ClinicalQualityServiceOptions {
  readonly clinicalData: CdsClinicalDataPort
  readonly commands: CommandExecutor
  readonly diseasePacks?: CdsDiseasePackRuntimePort | undefined
  readonly factLedger?: CdsFactLedgerPort | undefined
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
  #diseasePacks: CdsDiseasePackRuntimePort | undefined
  readonly #factLedger: CdsFactLedgerPort | undefined
  readonly #fhir: FhirRepository
  readonly #medicationCatalog: CdsMedicationCatalogPort
  readonly #outpatientData: CdsOutpatientDataPort
  readonly #repository: CdsRepository
  readonly #scores: ClinicalScoreService

  constructor(options: ClinicalQualityServiceOptions) {
    this.#clinicalData = options.clinicalData
    this.#commands = options.commands
    this.#diseasePacks = options.diseasePacks
    this.#factLedger = options.factLedger
    this.#fhir = options.fhir
    this.#medicationCatalog = options.medicationCatalog
    this.#outpatientData = options.outpatientData
    this.#repository = options.repository
    this.#scores = options.scores
  }

  setDiseasePacks(diseasePacks: CdsDiseasePackRuntimePort): void {
    this.#diseasePacks = diseasePacks
  }

  #withPackProvenance(
    context: ActorContext,
    subject: { id: string; kind: 'outpatient' | 'inpatient'; patientId: string },
    check: ClinicalQualityCheck,
    asOf: string,
  ): ClinicalQualityCheck {
    if (this.#diseasePacks === undefined) return check
    const activeRuntime = this.#diseasePacks.activeRuntimeSummaryForSubject(context, subject, asOf)
    if (activeRuntime.sourcePacks.length === 0) return check
    return {
      ...check,
      ...(activeRuntime.primaryPack === undefined
        ? {}
        : { packId: activeRuntime.primaryPack.packId, packVersion: activeRuntime.primaryPack.packVersion }),
      sourcePacks: [...activeRuntime.sourcePacks],
    }
  }

  #ineligibleObservationIds(
    context: ActorContext,
    subject: { kind: 'outpatient' | 'inpatient'; id: string; patientId: string },
    asOf: string,
  ): ReadonlySet<string> | undefined {
    if (!this.#factLedger) return undefined
    const ledger = this.#factLedger.buildInternalLedger(context, subject, { asOf, includeSuperseded: false })
    return new Set(
      ledger.facts
        .filter(f => (
          f.institutionScope === 'local'
          && f.provenance.recordType === 'Observation'
          && f.ineligibleReasons.some(reason => reason !== 'expired')
        ))
        .map(f => f.provenance.recordId),
    )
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

  #enrichMedicationCandidate(
    context: Pick<ActorContext, 'workspaceId' | 'epoch'>,
    candidate: QualityMedicationCandidate,
  ): QualityMedicationCandidate {
    const needsCatalogEntry = candidate.code === undefined || candidate.display === candidate.catalogItemId
    const needsSafety = candidate.doseLimits === undefined || candidate.pharmacologyClasses.length === 0
    if (!needsCatalogEntry && !needsSafety) return candidate
    const entry = needsCatalogEntry
      ? this.#medicationCatalog.readMedication(context, candidate.catalogItemId, { medicationKindOnly: true })
      : undefined
    const safety = needsSafety ? this.medicationSafety(context, candidate.catalogItemId) : undefined
    const code = candidate.code ?? entry?.code
    const display = candidate.display === candidate.catalogItemId && entry !== undefined
      ? entry.nameZh
      : candidate.display
    const pharmacologyClasses = candidate.pharmacologyClasses.length > 0
      ? candidate.pharmacologyClasses
      : [...(safety?.pharmacologyClasses ?? [])]
    const doseLimits = candidate.doseLimits ?? safety?.doseLimits
    return {
      ...candidate,
      ...(code === undefined ? {} : { code }),
      display,
      pharmacologyClasses,
      ...(doseLimits === undefined ? {} : { doseLimits }),
    }
  }

  outpatientPrescription(context: ActorContext, input: {
    caseId?: string | undefined
    patientId?: string | undefined
    diagnosisCodes?: readonly string[] | undefined
    activeMedications?: readonly QualityMedication[] | undefined
    medications: readonly QualityMedicationCandidate[]
  }): ClinicalQualityCheck {
    const activeMedications: readonly (QualityMedication | QualityMedicationCandidate)[] | undefined = input.activeMedications ?? (
      input.caseId === undefined
        ? undefined
        : (this.#clinicalData.readActiveOutpatientPrescriptionItems?.(context, input.caseId) ?? [])
            .map((item): QualityMedicationCandidate => {
              if (item.external) {
                return {
                  catalogItemId: item.catalogItemId,
                  display: item.catalogItemId,
                  pharmacologyClasses: [],
                }
              }
              const entry = this.#medicationCatalog.readMedication(context, item.catalogItemId, { medicationKindOnly: true })
              const safety = this.medicationSafety(context, item.catalogItemId)
              return {
                catalogItemId: item.catalogItemId,
                ...(entry?.code === undefined ? {} : { code: entry.code }),
                display: entry?.nameZh ?? item.catalogItemId,
                ...(safety?.doseLimits === undefined ? {} : { doseLimits: safety.doseLimits }),
                doseText: item.doseText,
                frequencyCode: item.frequencyCode,
                pharmacologyClasses: [...(safety?.pharmacologyClasses ?? [])],
              }
            })
    )
    return this.#check(context, 'outpatient-prescription', {
      activeMedications,
      allergyCodes: input.patientId === undefined ? undefined : this.#outpatientData.patientAllergyCodes(context, input.patientId),
      diagnosisCodes: input.diagnosisCodes,
      medications: input.medications.map(medication => this.#enrichMedicationCandidate(context, medication)),
      renal: input.caseId === undefined ? undefined : () => renalFact(this.#scores.outpatientSnapshot(context, input.caseId!)),
    })
  }

  outpatientCompletion(context: ActorContext, input: { caseId: string; encounterId: string }): ClinicalQualityCheck {
    const caseFacts = this.#factLedger
      ? this.#outpatientData.readCaseSnapshotFacts(context, input.caseId)
      : undefined
    const asOf = this.#outpatientData.virtualTime(context)
    const ineligibleObservationIds = caseFacts !== undefined
      ? this.#ineligibleObservationIds(
          context,
          { kind: 'outpatient', id: input.caseId, patientId: caseFacts.patientId },
          asOf,
        )
      : undefined
    const indicators = extractSupplementaryIndicators({
      caseId: input.caseId,
      clinicalData: this.#clinicalData,
      context,
      encounterId: input.encounterId,
      fhir: this.#fhir,
      ineligibleObservationIds,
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
      medications: [this.#enrichMedicationCandidate(context, medication)],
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
    const ineligibleObservationIds = this.#ineligibleObservationIds(
      context,
      { kind: 'inpatient', id: admissionId, patientId },
      cutoff,
    )
    const indicators = extractSupplementaryIndicators({
      caseId: admissionId,
      clinicalData: this.#clinicalData,
      context,
      encounterId: admissionId,
      fhir: this.#fhir,
      ineligibleObservationIds,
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

  previewOutpatient(
    context: ActorContext,
    input: { encounterId: string; gate: 'outpatient-prescription' | 'outpatient-completion' },
  ): ClinicalQualityCheck {
    this.#outpatientData.assertRole(context, ['outpatient-doctor'])
    const outpatientCase = this.#outpatientData.caseByEncounter(context, input.encounterId)
    if (this.#outpatientData.assertCaseReadable !== undefined) {
      this.#outpatientData.assertCaseReadable(context, outpatientCase.caseId)
    } else {
      this.#outpatientData.assertCaseResponsibility(context, outpatientCase.caseId)
    }
    const subject = { id: outpatientCase.caseId, kind: 'outpatient' as const, patientId: outpatientCase.patientId }
    const asOf = this.#outpatientData.virtualTime(context)
    if (input.gate === 'outpatient-completion') {
      return this.#withPackProvenance(
        context,
        subject,
        this.outpatientCompletion(context, { caseId: outpatientCase.caseId, encounterId: input.encounterId }),
        asOf,
      )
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
    const check = this.outpatientPrescription(context, {
      caseId: outpatientCase.caseId,
      patientId: outpatientCase.patientId,
      diagnosisCodes: this.#outpatientData.confirmedDiagnosisCodes(context, outpatientCase.caseId),
      medications,
    })
    return this.#withPackProvenance(context, subject, check, asOf)
  }

  /** 按当前已激活专病包的 `indicationRules` 对拟开立检查/检验/药品/术式做确定性适应症检查（不读 DRG）。 */
  checkOrderIndication(input: {
    readonly asOf: string
    readonly candidateCodes?: readonly string[] | undefined
    readonly catalogItemId?: string | undefined
    readonly context: ActorContext
    readonly gate: ClinicalQualityGate
    readonly itemCode: string
    readonly orderDisplay?: string | undefined
    readonly orderKind: OrderIndicationOrderKind
    readonly subject: { readonly id: string; readonly kind: 'outpatient' | 'inpatient'; readonly patientId: string }
  }): ClinicalQualityCheck {
    if (!this.#factLedger || !this.#diseasePacks) {
      return this.#result(input.context, input.gate, [], [])
    }
    if (this.#commands.isInSilentScope() && this.#factLedger.canMemoizePreviewReads?.() === true && !hasPotentialOrderIndicationRules({
      itemCode: input.itemCode, orderKind: input.orderKind,
      ...(input.candidateCodes === undefined ? {} : { candidateCodes: input.candidateCodes }),
      packs: this.#diseasePacks.registry.listEffective().map(effective => effective.pack),
    })) {
      return this.#result(input.context, input.gate, [], [])
    }
    const ledger = this.#factLedger.buildInternalLedger(input.context, input.subject, {
      asOf: input.asOf,
      includeSuperseded: false,
    })
    const encounterMap = this.#diseasePacks.resolvePatientEncounterMap(input.context, input.subject.patientId)
    const runtimeSummary = this.#diseasePacks.activeRuntimeSummaryForSubject(
      input.context,
      input.subject,
      input.asOf,
      ledger,
    )
    const evaluatedPacks = runtimeSummary.entries.flatMap(entry => {
      if (entry.activationStatus !== 'active' || entry.exited === true || entry.activationReason === 'pack-exited') {
        return []
      }
      const effective = runtimeSummary.activePacks.find(p => p.pack.manifest.id === entry.packId)
      if (effective === undefined) return []
      const compile = (item: typeof effective) => ({
        pack: item.pack,
        vocabulary: resolveEffectiveConceptVocabulary({
          ...(item.hospitalOverlay?.conceptVocabulary === undefined ? {} : { hospitalLayer: item.hospitalOverlay.conceptVocabulary }),
          ...(item.pack.conceptVocabulary === undefined ? {} : { packLayer: item.pack.conceptVocabulary }),
        }),
      })
      const compiled = this.#diseasePacks!.registry.getOrComputeDerived?.(
        `cds:order-indications:${canonicalJsonHash(effective.hospitalOverlay ?? null)}`, effective, compile,
      ) ?? compile(effective)
      return [{ ...compiled, entry }]
    })
    const evalResult = evaluateOrderIndicationRules({
      asOf: input.asOf,
      ...(input.candidateCodes === undefined ? {} : { candidateCodes: input.candidateCodes }),
      ...(input.catalogItemId === undefined ? {} : { catalogItemId: input.catalogItemId }),
      encounterIdByRecordId: encounterMap,
      itemCode: input.itemCode,
      ledger,
      ...(input.orderDisplay === undefined ? {} : { orderDisplay: input.orderDisplay }),
      orderKind: input.orderKind,
      packs: evaluatedPacks,
    })
    const check = this.#result(input.context, input.gate, [], evalResult.alerts)
    if (evalResult.sourcePacks.length === 0) return check
    const pendingIndications = evalResult.status === 'missing-inputs' && evalResult.missingMessageZh !== null
      ? [{
          ...(input.catalogItemId === undefined ? {} : { catalogItemId: input.catalogItemId }),
          messageZh: evalResult.missingMessageZh,
          missingInputs: evalResult.missingInputs,
          orderDisplay: input.orderDisplay ?? input.itemCode,
        }]
      : []
    return {
      ...check,
      ...(pendingIndications.length === 0 ? {} : { pendingIndications }),
      packId: evalResult.sourcePacks[0]!.packId,
      packVersion: evalResult.sourcePacks[0]!.packVersion,
      sourcePacks: evalResult.sourcePacks,
    }
  }

  mergeChecks(base: ClinicalQualityCheck, extra: ClinicalQualityCheck): ClinicalQualityCheck {
    const redLines = [...base.redLines, ...extra.redLines].slice(0, 16)
    const alerts = [...base.alerts, ...extra.alerts].slice(0, 16)
    const pendingIndications = [...(base.pendingIndications ?? []), ...(extra.pendingIndications ?? [])].slice(0, 16)
    const sourcePacksMap = new Map<string, NonNullable<ClinicalQualityCheck['sourcePacks']>[number]>()
    for (const sp of [...(base.sourcePacks ?? []), ...(extra.sourcePacks ?? [])]) {
      sourcePacksMap.set(sp.packId, sp)
    }
    const sourcePacks = [...sourcePacksMap.values()]
    const primaryPack = base.packId ?? extra.packId
    const primaryVersion = base.packVersion ?? extra.packVersion
    return {
      ...base,
      alerts,
      ...(primaryPack === undefined ? {} : { packId: primaryPack }),
      ...(primaryVersion === undefined ? {} : { packVersion: primaryVersion }),
      ...(pendingIndications.length === 0 ? {} : { pendingIndications }),
      redLines,
      ...(sourcePacks.length === 0 ? {} : { sourcePacks }),
      status: redLines.length > 0 ? 'blocked' : alerts.length > 0 ? 'alert' : 'pass',
    }
  }

  enforceOrderIndication(
    context: ActorContext,
    input: {
      readonly asOf: string
      readonly candidateCodes?: readonly string[] | undefined
      readonly catalogItemId?: string | undefined
      readonly clinicalOverride?: ClinicalOverrideInput | undefined
      readonly gate: ClinicalQualityGate
      readonly itemCode: string
      readonly operation: string
      readonly orderDisplay?: string | undefined
      readonly orderKind: OrderIndicationOrderKind
      readonly subject: { readonly id: string; readonly kind: 'outpatient' | 'inpatient'; readonly patientId: string }
      readonly subjectReference: string
    },
  ): {
    effects: CommandEffect[]
    pendingIndications?: ClinicalQualityPendingIndication[]
    receipt?: ClinicalQualityReceipt
  } {
    const check = this.checkOrderIndication({
      asOf: input.asOf,
      ...(input.candidateCodes === undefined ? {} : { candidateCodes: input.candidateCodes }),
      ...(input.catalogItemId === undefined ? {} : { catalogItemId: input.catalogItemId }),
      context,
      gate: input.gate,
      itemCode: input.itemCode,
      ...(input.orderDisplay === undefined ? {} : { orderDisplay: input.orderDisplay }),
      orderKind: input.orderKind,
      subject: input.subject,
    })
    return this.enforce(context, {
      check,
      operation: input.operation,
      override: input.clinicalOverride,
      patientId: input.subject.patientId,
      subjectReference: input.subjectReference,
    })
  }

  readOutpatient(
    context: ActorContext,
    input: { encounterId: string; gate: 'outpatient-prescription' | 'outpatient-completion' },
  ): ClinicalQualityCheck {
    return this.#auditedRead(context, 'encounter.clinical-quality.read', input, () => this.previewOutpatient(context, input))
  }

  previewInpatient(
    inpatient: CdsInpatientDataPort,
    context: ActorContext,
    input: {
      admissionId: string
      gate: 'inpatient-order' | 'inpatient-pci-plan' | 'inpatient-discharge'
      catalogItemId?: string | undefined
      doseText?: string | undefined
      frequencyCode?: string | undefined
    },
  ): ClinicalQualityCheck {
    inpatient.assertReadRole(context, ['inpatient-doctor'])
    const admission = inpatient.readAdmissionBinding(context, input.admissionId)
    const subject = { id: admission.id, kind: 'inpatient' as const, patientId: admission.patientId }
    const asOf = inpatient.virtualTime(context)
    if (input.gate === 'inpatient-pci-plan') {
      return this.#withPackProvenance(context, subject, this.inpatientPciPlan(inpatient, context, admission.id), asOf)
    }
    if (input.gate === 'inpatient-discharge') {
      const latestIssue = admission.status === 'admitted' ? undefined : inpatient.readLatestDischargeIssueEvent(context, admission.id)
      const dischargeTime = latestIssue?.virtualTime ?? asOf
      return this.#withPackProvenance(
        context,
        subject,
        this.inpatientDischarge(inpatient, context, admission.id, admission.patientId, dischargeTime, latestIssue?.id),
        dischargeTime,
      )
    }
    const active = inpatient.listActiveMedicationOrders(context, admission.id)
      .map(order => ({
        catalogItemId: order.catalogItemId,
        display: order.display,
        pharmacologyClasses: this.medicationClasses(context, order.catalogItemId),
      }))
    if (input.catalogItemId === undefined) {
      return this.#withPackProvenance(context, subject, this.#check(context, 'inpatient-order', {
        allergyCodes: this.#outpatientData.patientAllergyCodes(context, admission.patientId),
        diagnosisCodes: inpatient.listDiagnosisCodes(context, admission.id),
        medications: active,
        renal: () => renalFact(this.#scores.inpatientSnapshot(inpatient, context, admission.id)),
      }), asOf)
    }
    const item = this.#medicationCatalog.readMedication(context, input.catalogItemId, {
      activeOnly: true,
      medicationKindOnly: true,
    })
    if (item === undefined) throw new ClinicalQualityReadError('住院药品目录项不存在或未启用')
    const safety = this.medicationSafety(context, input.catalogItemId)
    const medication: QualityMedicationCandidate = {
      catalogItemId: input.catalogItemId,
      code: item.code,
      display: item.nameZh,
      pharmacologyClasses: [...(safety?.pharmacologyClasses ?? [])],
      doseLimits: safety?.doseLimits,
      doseText: this.inpatientSafetyDose(item.configJson, input.doseText),
      frequencyCode: input.frequencyCode,
    }
    return this.#withPackProvenance(
      context,
      subject,
      this.inpatientOrder(inpatient, context, admission.id, admission.patientId, medication, active),
      asOf,
    )
  }

  readInpatient(
    inpatient: CdsInpatientDataPort,
    context: ActorContext,
    input: {
      admissionId: string
      gate: 'inpatient-order' | 'inpatient-pci-plan' | 'inpatient-discharge'
      catalogItemId?: string | undefined
      doseText?: string | undefined
      frequencyCode?: string | undefined
    },
  ): ClinicalQualityCheck {
    return this.#auditedRead(context, 'inpatient.clinical-quality.read', input, () => this.previewInpatient(inpatient, context, input))
  }

  /** 在调用方的 Command 事务内执行：红线或未覆盖警示时整笔回滚，越权放行时写入正式留痕并返回回执片段。 */
  enforce(context: ActorContext, input: {
    check: ClinicalQualityCheck
    operation: string
    override?: ClinicalOverrideInput | undefined
    patientId: string
    subjectReference: string
  }): {
    effects: CommandEffect[]
    pendingIndications?: ClinicalQualityPendingIndication[]
    receipt?: ClinicalQualityReceipt
  } {
    const { check } = input
    const pending = check.pendingIndications === undefined ? {} : { pendingIndications: check.pendingIndications }
    if (check.redLines.length > 0) {
      throw new ClinicalQualityError('CLINICAL_QUALITY_RED_LINE', `命中药事安全红线，不可越权提交：${check.redLines.map(item => `${item.code} ${item.message}`).join('；')}`, check)
    }
    if (check.alerts.length === 0) return { effects: [], ...pending }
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
      ...pending,
      receipt: { alerts: check.alerts, gate: check.gate, override: { note: override.note, reasonCode: override.reasonCode }, overrideId, recordedAt },
    }
  }

  #check(context: ActorContext, gate: ClinicalQualityGate, facts: Facts): ClinicalQualityCheck {
    const medications = facts.medications ?? []
    const activeMedications = facts.activeMedications ?? []
    // 门诊跨方联合安全检查覆盖「本诊有效处方 ∪ 当前草稿」；住院新开医嘱仅对当前拟开药做过敏／极量／肾功红线校验，避免既有在用药误阻无关新医嘱。
    const crossPrescriptionScope = gate === 'outpatient-prescription' && activeMedications.length > 0
      ? [...medications, ...activeMedications]
      : medications
    const redLines: ClinicalQualityRedLine[] = []
    const seenRedLineKeys = new Set<string>()
    const pushRedLine = (finding: ClinicalQualityRedLine) => {
      const key = `${finding.code}:${finding.catalogItemId ?? ''}:${finding.message}`
      if (seenRedLineKeys.has(key)) return
      seenRedLineKeys.add(key)
      redLines.push(finding)
    }
    const alerts: ClinicalQualityAlert[] = []
    if (facts.allergyCodes !== undefined) {
      for (const medication of crossPrescriptionScope) {
        const code = 'code' in medication ? medication.code : undefined
        if (code !== undefined && facts.allergyCodes.has(code)) {
          pushRedLine({
            code: 'MEDICATION_ALLERGY_CONFLICT',
            tier: 'red-line',
            message: `${medication.display}与已确认的有效药物过敏冲突。`,
            evidence: [],
            catalogItemId: medication.catalogItemId,
          })
        }
      }
    }
    for (const finding of doseLimitFindings(crossPrescriptionScope)) pushRedLine(finding)
    for (const finding of classDuplicationFindings(medications, activeMedications, {
      allowSameCatalogIdWithActive: gate === 'outpatient-prescription',
    })) pushRedLine(finding)
    const hasRenalMonitoredInScope = crossPrescriptionScope.some(
      medication => medication.pharmacologyClasses.some(item => (renalMonitoredClasses as readonly string[]).includes(item)),
    )
    if (hasRenalMonitoredInScope && facts.renal !== undefined) {
      const measuredRenal = facts.renal()
      const scopedRenal = renalMedicationFindings(crossPrescriptionScope, measuredRenal)
      for (const finding of scopedRenal.redLines) pushRedLine(finding)
      if (medications.some(medication => medication.pharmacologyClasses.some(item => (renalMonitoredClasses as readonly string[]).includes(item)))) {
        alerts.push(...renalMedicationFindings(medications, measuredRenal).alerts)
      }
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
