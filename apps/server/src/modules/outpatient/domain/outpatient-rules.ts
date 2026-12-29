import { createHash } from 'node:crypto'
import { fhirResourceSchema, type FhirResource } from '@clinmesh/contracts/fhir'
import {
  clinicalDocumentContentSchema,
  clinicalDocumentDraftContentSchema,
  clinicalDocumentFieldSchema,
  clinicalPresentationSchema,
  consultationTurnSchema,
  diagnosisDraftContentSchema,
  diagnosisVerificationStatusSchema,
  type ClinicalCatalog,
  type ClinicalDocumentContent,
  type DoctorCompletedCaseTimelineEvent,
  type EncounterCompletionPreview,
  type EncounterCompletionTarget,
  type PatientPayerType,
  type PatientSummary,
  type PrescriptionCategory,
} from '@clinmesh/contracts/his'
import {
  medicationPackageInsertSchema,
  medicationRouteSchema,
} from '@clinmesh/contracts/medication-safety'
import type { ReferenceConcept, ReferenceConceptSnapshot } from '@clinmesh/contracts/reference-data'
import { scenarioProductMedicationCatalogItemSchema } from '@clinmesh/contracts/scenario'
import { resolveClinicalHistoryRequirements } from '@clinmesh/core/clinical-document'
import { z } from 'zod'

// ── Canonical JSON Hash (pure deterministic digest) ─────────────────────────

function canonicalizeValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalizeValue)
  if (typeof value !== 'object' || value === null) return value
  return Object.fromEntries(
    Object.entries(value)
      .filter(([, entry]) => entry !== undefined)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, entry]) => [key, canonicalizeValue(entry)]),
  )
}

export function canonicalJsonHash(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(canonicalizeValue(value))).digest('hex')
}

// ── Outpatient Case State Machine ───────────────────────────────────────────

export const outpatientCaseStatusSchema = z.enum([
  'awaiting-triage',
  'awaiting-doctor',
  'first-visit',
  'awaiting-lab-payment',
  'awaiting-lis',
  'awaiting-report',
  'awaiting-revisit',
  'revisit-draft',
  'awaiting-medication-payment',
  'awaiting-dispense',
  'completed',
])

export type OutpatientCaseStatus = z.infer<typeof outpatientCaseStatusSchema>

const OUTPATIENT_CASE_TRANSITIONS: Readonly<Record<OutpatientCaseStatus, ReadonlySet<OutpatientCaseStatus>>> = {
  'awaiting-triage': new Set(['awaiting-doctor', 'first-visit']),
  'awaiting-doctor': new Set(['first-visit']),
  'first-visit': new Set([
    'awaiting-lab-payment',
    'awaiting-lis',
    'awaiting-medication-payment',
    'awaiting-dispense',
    'completed',
  ]),
  'awaiting-lab-payment': new Set(['awaiting-lis']),
  'awaiting-lis': new Set(['awaiting-revisit', 'awaiting-report']),
  'awaiting-report': new Set(['awaiting-revisit']),
  'awaiting-revisit': new Set(['revisit-draft']),
  'revisit-draft': new Set(['awaiting-medication-payment', 'awaiting-dispense', 'completed']),
  'awaiting-medication-payment': new Set(['awaiting-dispense', 'completed']),
  'awaiting-dispense': new Set(['completed']),
  completed: new Set(),
}

export function canTransitionOutpatientCase(
  fromStatus: OutpatientCaseStatus,
  toStatus: OutpatientCaseStatus,
): boolean {
  return OUTPATIENT_CASE_TRANSITIONS[fromStatus].has(toStatus)
}

export interface OutpatientCasePrescriptionSnapshot {
  readonly category: PrescriptionCategory
  readonly status: 'draft' | 'signed' | 'paid' | 'dispensed' | 'withdrawn' | 'returned'
}

export interface DeriveOutpatientCaseStatusInput {
  readonly currentStatus: OutpatientCaseStatus
  readonly encounterStatus: 'in-progress' | 'completed'
  readonly hasConsultation: boolean
  readonly requiresLocalPayment: boolean
  readonly hasNoMedicationConclusion: boolean
  readonly hasUnresolvedReturnedPrescription?: boolean | undefined
  readonly prescriptions: readonly OutpatientCasePrescriptionSnapshot[]
}

/**
 * 门诊病例处方维度的纯聚合状态推导总账：
 * - 现代 Consultation 诊中（`Encounter = in-progress`）始终保留原就诊中状态，不提前将病例推入
 *   `awaiting-dispense` 或 `completed`，保证病例留在医生在诊队列中且 `ScenarioRun` 不提前完结；
 * - 完诊后（或传统复诊签发路径）按同诊次全部活跃本院处方聚合计算：
 *   任意一张本院处方待发药 -> `awaiting-dispense`；
 *   存在未缴费本院处方或未处理药师退回 -> 不得标为 `completed`（已发部分或原为发药/缴费态时落入 `awaiting-medication-payment`）；
 *   全部活跃本院处方均已发药且无未处理退回 -> `completed`；
 *   若无本院处方但原处于缴费/发药态且存在活跃外延处方或无需用药结论 -> `completed`。
 */
export function deriveOutpatientCaseStatusFromPrescriptions(
  input: DeriveOutpatientCaseStatusInput,
): OutpatientCaseStatus {
  if (input.hasConsultation && input.encounterStatus === 'in-progress') {
    return input.currentStatus
  }

  const activeInHouse = input.prescriptions.filter(
    prescription => prescription.category !== 'external'
      && (prescription.status === 'signed' || prescription.status === 'paid' || prescription.status === 'dispensed'),
  )
  const activeExternal = input.prescriptions.filter(
    prescription => prescription.category === 'external'
      && (prescription.status === 'signed' || prescription.status === 'paid' || prescription.status === 'dispensed'),
  )
  const unresolvedReturn = input.hasUnresolvedReturnedPrescription === true

  if (activeInHouse.length > 0) {
    const hasReadyToDispense = activeInHouse.some(
      prescription => prescription.status === 'paid'
        || (!input.requiresLocalPayment && prescription.status === 'signed'),
    )
    if (hasReadyToDispense) {
      return 'awaiting-dispense'
    }
    const hasUnpaid = input.requiresLocalPayment && activeInHouse.some(prescription => prescription.status === 'signed')
    const hasDispensed = activeInHouse.some(prescription => prescription.status === 'dispensed')
    if (hasUnpaid || unresolvedReturn) {
      if (
        !input.hasConsultation
        || input.currentStatus === 'awaiting-dispense'
        || input.currentStatus === 'awaiting-medication-payment'
        || input.currentStatus === 'completed'
        || hasDispensed
      ) {
        return 'awaiting-medication-payment'
      }
      return input.currentStatus
    }
    return 'completed'
  }

  if (unresolvedReturn) {
    return input.currentStatus === 'completed' || input.currentStatus === 'awaiting-dispense'
      ? 'awaiting-medication-payment'
      : input.currentStatus
  }

  // 纯外延或无需用药且从未进入院内收费／药房流转（仍为 first-visit）的现代问诊保留原态，
  // 维持既有 ScenarioRun 完诊后勘误与同演练多病例合同；已进入 awaiting-* 流转的病例则收口为 completed。
  if (activeExternal.length > 0 || input.hasNoMedicationConclusion) {
    if (
      input.currentStatus === 'awaiting-dispense'
      || input.currentStatus === 'awaiting-medication-payment'
    ) {
      return 'completed'
    }
    return input.currentStatus
  }

  if (input.currentStatus === 'awaiting-dispense' || input.currentStatus === 'completed') {
    return 'awaiting-medication-payment'
  }
  return input.currentStatus
}

export interface ReturnedPrescriptionRecord {
  readonly prescriptionId: string
  readonly batchId: string
  readonly returnedAt: string
  readonly returnWatermarkId: string
}

export interface ReplacementPrescriptionRecord {
  readonly prescriptionId: string
  readonly batchId: string
  readonly authoredAt: string
}

export interface ActiveNoMedicationConclusionWatermark {
  readonly authoredAt: string
  readonly conclusionId: string
}

export type PrescriptionReturnChangesetStatus = 'resolved' | 'unresolved' | 'untracked'

function isStrictlyAfterReturn(
  candidateTime: string,
  candidateId: string,
  returned: Pick<ReturnedPrescriptionRecord, 'returnedAt' | 'returnWatermarkId'>,
): boolean {
  return candidateTime > returned.returnedAt
    || (candidateTime === returned.returnedAt && candidateId > returned.returnWatermarkId)
}

/**
 * 逐张判定同诊次全部药师退回处方是否仍存在未处理项：
 * - 受 ClinicalChangeset 跟踪的退回处方以 `return_resolution` 为准，不受其他批次补开干扰；
 * - 无变更集跟踪的直调退回处方：先排除被更晚生效的「无需用药」结论覆盖者，再对不同批次的更晚有效处方做 1:1 贪心匹配，
 *   确保多张退回不会因仅重开 1 张或补开 1 张新方而绕过完诊与结案门禁。
 */
export function findUnresolvedReturnedPrescriptionIds(input: {
  readonly returned: readonly ReturnedPrescriptionRecord[]
  readonly candidateReplacements: readonly ReplacementPrescriptionRecord[]
  readonly latestActiveNoMedication?: ActiveNoMedicationConclusionWatermark | undefined
  readonly resolveChangesetStatus?: ((prescriptionId: string) => PrescriptionReturnChangesetStatus) | undefined
}): string[] {
  if (input.returned.length === 0) return []
  const unresolved: string[] = []
  const untracked: ReturnedPrescriptionRecord[] = []

  for (const item of input.returned) {
    const status = input.resolveChangesetStatus?.(item.prescriptionId) ?? 'untracked'
    if (status === 'resolved') continue
    if (status === 'unresolved') {
      unresolved.push(item.prescriptionId)
      continue
    }
    if (
      input.latestActiveNoMedication !== undefined
      && isStrictlyAfterReturn(
        input.latestActiveNoMedication.authoredAt,
        input.latestActiveNoMedication.conclusionId,
        item,
      )
    ) {
      continue
    }
    untracked.push(item)
  }

  if (untracked.length > 0) {
    const sortedReturns = [...untracked].sort((a, b) => (
      a.returnedAt.localeCompare(b.returnedAt) || a.returnWatermarkId.localeCompare(b.returnWatermarkId)
    ))
    const sortedReplacements = [...input.candidateReplacements].sort((a, b) => (
      a.authoredAt.localeCompare(b.authoredAt) || a.prescriptionId.localeCompare(b.prescriptionId)
    ))
    const usedReplacementIds = new Set<string>()
    for (const item of sortedReturns) {
      const matched = sortedReplacements.find(candidate => (
        !usedReplacementIds.has(candidate.prescriptionId)
        && candidate.batchId !== item.batchId
        && isStrictlyAfterReturn(candidate.authoredAt, candidate.prescriptionId, item)
      ))
      if (matched !== undefined) {
        usedReplacementIds.add(matched.prescriptionId)
      } else {
        unresolved.push(item.prescriptionId)
      }
    }
  }

  return unresolved
}

// ── 7-Point Encounter Completion Gate (pure domain rules) ───────────────────

export interface EncounterCompletionGateInput {
  readonly encounterId: string
  readonly encounterStatus: 'in-progress' | 'completed'
  readonly encounterVersion: string
  readonly primaryDiagnosisPreliminary?: boolean
  readonly primaryDiagnosisConfirmed: boolean
  readonly allowPreliminaryPrimaryDiagnosis?: boolean
  readonly signedDocumentContent: ClinicalDocumentContent | undefined
  readonly handoffCount?: number | undefined
  readonly requiredReportsAcknowledged: boolean
  readonly firstUnacknowledgedReportKind: 'laboratory' | 'imaging' | 'pathology' | 'examination' | undefined
  readonly medicationConclusionRecorded: boolean
  readonly hasPendingDocumentDraft: boolean
  readonly pendingInvestigationDraftTarget: 'laboratory' | 'imaging' | 'pathology' | 'examination' | undefined
  readonly hasPendingDiagnosisDraft: boolean
  readonly hasPendingMedicationDraft: boolean
}

const changesetDiagnosisSetPreviewItemSchema = z.object({
  role: z.enum(['primary', 'secondary']).optional(),
  verificationStatus: diagnosisVerificationStatusSchema.optional(),
}).passthrough()

const changesetDiagnosisSetPreviewPayloadSchema = z.object({
  items: z.array(changesetDiagnosisSetPreviewItemSchema).optional(),
}).passthrough()

/**
 * Resolves the post-confirmation primary diagnosis verification tier of a staged
 * `diagnosis-set` changeset payload using the same `legacyConfirmation` rule as
 * `OutpatientDiagnosisService.confirmDiagnosis`.
 */
export function resolveChangesetDiagnosisSetPrimaryState(
  payload: unknown,
  requiresSameVisitReview: boolean,
): 'missing' | 'preliminary' | 'confirmed' {
  const parsed = changesetDiagnosisSetPreviewPayloadSchema.safeParse(payload)
  if (!parsed.success) return 'missing'
  const items = parsed.data.items ?? []
  const legacyConfirmation = !requiresSameVisitReview
    && items.length > 0
    && items.every(item => item.verificationStatus === undefined)
  const primaryEntries = items.filter(item => item.role === 'primary')
  if (primaryEntries.length === 0) return 'missing'
  let hasNonRefuted = false
  for (const item of primaryEntries) {
    const status = item.verificationStatus ?? (legacyConfirmation ? 'confirmed' : 'provisional')
    if (status === 'confirmed') return 'confirmed'
    if (status !== 'refuted') hasNonRefuted = true
  }
  return hasNonRefuted ? 'preliminary' : 'missing'
}

export function evaluateEncounterCompletionGate(
  input: EncounterCompletionGateInput,
): EncounterCompletionPreview {
  let pendingDraftTarget: EncounterCompletionTarget | undefined
  if (input.hasPendingDocumentDraft) {
    pendingDraftTarget = 'clinical-document'
  } else if (input.pendingInvestigationDraftTarget !== undefined) {
    pendingDraftTarget = input.pendingInvestigationDraftTarget
  } else if (input.hasPendingDiagnosisDraft) {
    pendingDraftTarget = 'diagnosis'
  } else if (input.hasPendingMedicationDraft) {
    pendingDraftTarget = 'medication-conclusion'
  }
  const noPendingDrafts = pendingDraftTarget === undefined
  const dispositionComplete = (input.signedDocumentContent?.disposition.trim().length ?? 0) >= 2
  const followUpComplete = (input.signedDocumentContent?.followUp.trim().length ?? 0) >= 2
  const primaryDiagnosisPassed = input.primaryDiagnosisConfirmed
    || (input.primaryDiagnosisPreliminary === true && input.allowPreliminaryPrimaryDiagnosis === true)
  const primaryDiagnosisStatusText = input.primaryDiagnosisConfirmed
    ? '已确认主诊断'
    : input.primaryDiagnosisPreliminary
      ? input.allowPreliminaryPrimaryDiagnosis
        ? '已录初步/观察诊断（无用药路径可完诊）'
        : '主诊断仍为初步'
      : '待确认主诊断'

  const items: EncounterCompletionPreview['items'] = [
    {
      code: 'primary-diagnosis-confirmed',
      status: primaryDiagnosisPassed ? 'complete' : 'incomplete',
      statusText: primaryDiagnosisStatusText,
      target: 'diagnosis',
    },
    {
      code: 'clinical-document-signed',
      status: input.signedDocumentContent === undefined ? 'incomplete' : 'complete',
      statusText: input.signedDocumentContent === undefined ? '待签署结构化病历' : '已签署结构化病历',
      target: 'clinical-document',
    },
    {
      code: 'required-reports-acknowledged',
      status: input.requiredReportsAcknowledged ? 'complete' : 'incomplete',
      statusText: input.requiredReportsAcknowledged
        ? input.handoffCount ? `已出报告已查看，${input.handoffCount} 项在途检查完诊后由本人跟进` : '必要报告已全部查看'
        : '待查看必要报告',
      target: input.firstUnacknowledgedReportKind ?? 'laboratory',
    },
    {
      code: 'medication-conclusion-recorded',
      status: input.medicationConclusionRecorded ? 'complete' : 'incomplete',
      statusText: input.medicationConclusionRecorded ? '已记录用药结论' : '待记录用药结论',
      target: 'medication-conclusion',
    },
    {
      code: 'no-pending-drafts',
      status: noPendingDrafts ? 'complete' : 'incomplete',
      statusText: noPendingDrafts ? '无未处理临床草稿' : '存在未处理临床草稿',
      target: pendingDraftTarget ?? 'clinical-document',
    },
    {
      code: 'disposition-complete',
      status: dispositionComplete ? 'complete' : 'incomplete',
      statusText: dispositionComplete ? '已完善处置' : '待完善处置',
      target: 'clinical-document',
    },
    {
      code: 'follow-up-complete',
      status: followUpComplete ? 'complete' : 'incomplete',
      statusText: followUpComplete ? '已完善随访安排' : '待完善随访安排',
      target: 'clinical-document',
    },
  ]

  return {
    canComplete: input.encounterStatus === 'in-progress'
      && items.every(item => item.status === 'complete'),
    encounterId: input.encounterId,
    encounterVersion: input.encounterVersion,
    items,
  }
}

// ── Clinical History Requirements & Visit Kind ──────────────────────────────

export const clinicalVisitKindSystem = 'https://caizongyuan.github.io/clinmesh/fhir/CodeSystem/clinical-visit-kind'

const encounterTypesSchema = z.array(
  z.object({
    coding: z.array(
      z.object({
        system: z.string().optional(),
        code: z.string().optional(),
      }).loose(),
    ).optional(),
  }).loose(),
)

export function clinicalVisitTypes(encounter: FhirResource) {
  return encounterTypesSchema.parse(encounter.type ?? [])
}

export function evaluateClinicalHistoryRequirements(input: {
  readonly patient: FhirResource
  readonly encounter: FhirResource
  readonly departmentCode: string | null
  readonly visitDate: string | null
}) {
  const demographics = z.object({
    gender: z.string().optional(),
    birthDate: z.string().optional(),
  }).parse(input.patient)
  const kinds = clinicalVisitTypes(input.encounter)
    .flatMap(type => type.coding ?? [])
    .filter(coding => coding.system === clinicalVisitKindSystem)
  const code = kinds.length === 1 ? kinds[0]?.code : undefined
  const visitKind = code === 'initial' || code === 'follow-up' ? code : 'unknown'
  const resolvedInput = {
    ...demographics,
    visitDate: input.visitDate ?? undefined,
    departmentCode: input.departmentCode ?? undefined,
    visitKind,
  } as const
  const requirements = resolveClinicalHistoryRequirements(resolvedInput)
  return {
    requirements,
    fingerprint: canonicalJsonHash({
      input: resolvedInput,
      patientVersion: input.patient.meta?.versionId,
      policyVersion: requirements.policyVersion,
    }),
  }
}

// ── Structured Clinical Document Sections & Revisions ───────────────────────

export const clinicalDocumentSectionSystem = 'https://caizongyuan.github.io/clinmesh/fhir/CodeSystem/clinical-document-section'
export const clinicalDocumentBundleIdentifierSystem = 'https://caizongyuan.github.io/clinmesh/fhir/identifier/clinical-document-bundle'
export const fhirCanonicalBase = 'https://caizongyuan.github.io/clinmesh/fhir'

export const clinicalDocumentSections = [
  { code: 'chief-complaint', field: 'chiefComplaint', title: '主诉' },
  { code: 'history-of-present-illness', field: 'historyOfPresentIllness', title: '现病史' },
  { code: 'prior-medical-history', field: 'priorMedicalHistory', title: '既往史' },
  { code: 'menstrual-history', field: 'menstrualHistory', title: '月经史' },
  { code: 'obstetric-history', field: 'obstetricHistory', title: '孕产史' },
  { code: 'family-history', field: 'familyHistory', title: '家族史' },
  { code: 'allergy-history', field: 'allergyHistory', title: '过敏史' },
  { code: 'physical-examination', field: 'physicalExamination', title: '体格检查' },
  { code: 'auxiliary-examination', field: 'auxiliaryExamination', title: '辅助检查' },
  { code: 'assessment', field: 'assessment', title: '评估' },
  { code: 'disposition', field: 'disposition', title: '处置' },
  { code: 'follow-up', field: 'followUp', title: '随访' },
] as const

export function xhtmlText(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;')
}

export function xhtmlTextValue(value: string): string | undefined {
  const prefix = '<div xmlns="http://www.w3.org/1999/xhtml">'
  const suffix = '</div>'
  if (!value.startsWith(prefix) || !value.endsWith(suffix)) return undefined
  return value.slice(prefix.length, -suffix.length)
    .replaceAll('&quot;', '"')
    .replaceAll('&#39;', "'")
    .replaceAll('&gt;', '>')
    .replaceAll('&lt;', '<')
    .replaceAll('&amp;', '&')
}

export function missingRevisionFields(previous: ClinicalDocumentContent, next: ClinicalDocumentContent, requiresReportUpdate: boolean) {
  const labels = { assessment: '评估', disposition: '处置', followUp: '随访' }
  return (['assessment', 'disposition', 'followUp'] as const)
    .filter(field => !next[field].trim() || (requiresReportUpdate && next[field].trim() === previous[field].trim()))
    .map(field => ({ field, label: labels[field] }))
}

export function structuredClinicalDocumentSections(document: ClinicalDocumentContent) {
  return clinicalDocumentSections.flatMap(section => {
    const value = document[section.field]
    if (value === undefined) return []
    return [{
      code: {
        coding: [{
          code: section.code,
          display: section.title,
          system: clinicalDocumentSectionSystem,
        }],
        text: section.title,
      },
      text: {
        div: `<div xmlns="http://www.w3.org/1999/xhtml">${xhtmlText(value)}</div>`,
        status: 'generated',
      },
      title: section.title,
    }]
  })
}

export function clinicalDocumentRevisionDefinition(
  revision: { assessment: string; plan: string } | { document: ClinicalDocumentContent },
  reason: string,
) {
  const reasonSection = {
    title: '更正原因',
    text: {
      status: 'generated',
      div: `<div xmlns="http://www.w3.org/1999/xhtml">${xhtmlText(reason)}</div>`,
    },
  }
  if ('document' in revision) {
    return {
      kind: 'structured' as const,
      payload: { document: revision.document },
      sections: [reasonSection, ...structuredClinicalDocumentSections(revision.document)],
      title: '门诊结构化病历修订',
    }
  }
  return {
    kind: 'legacy' as const,
    payload: { assessment: revision.assessment, plan: revision.plan },
    sections: [
      reasonSection,
      {
        title: '评估',
        text: {
          status: 'generated',
          div: `<div xmlns="http://www.w3.org/1999/xhtml">${xhtmlText(revision.assessment)}</div>`,
        },
      },
      {
        title: '计划',
        text: {
          status: 'generated',
          div: `<div xmlns="http://www.w3.org/1999/xhtml">${xhtmlText(revision.plan)}</div>`,
        },
      },
    ],
    title: '门诊病历更正',
  }
}

const structuredCompositionSchema = z.object({
  section: z.array(z.object({
    code: z.object({
      coding: z.array(z.object({
        code: z.string(),
        system: z.string(),
      }).loose()),
    }).loose().optional(),
    entry: z.array(z.object({ reference: z.string().min(1) }).loose()).optional(),
    text: z.object({ div: z.string() }).loose(),
    title: z.string().optional(),
  }).loose()),
}).loose()

const structuredCompositionSectionSchema = z.object({
  section: z.array(z.object({
    entry: z.array(z.object({ reference: z.string().min(1) }).loose()).optional(),
    title: z.string().optional(),
  }).loose()),
}).loose()

export function hasPendingClinicalDocumentRevisionDraft(
  signedContent: ClinicalDocumentContent,
  draftContent: z.infer<typeof clinicalDocumentDraftContentSchema>,
): boolean {
  return clinicalDocumentFieldSchema.options.some(
    field => (draftContent[field] ?? '').trim() !== (signedContent[field] ?? '').trim(),
  )
}

export function structuredClinicalDocumentFromComposition(resource: FhirResource): ClinicalDocumentContent | undefined {
  const composition = structuredCompositionSchema.safeParse(resource)
  if (!composition.success) return undefined
  const sections = new Map(composition.data.section.flatMap(section => {
    const coding = section.code?.coding.find(candidate => candidate.system === clinicalDocumentSectionSystem)
    const value = xhtmlTextValue(section.text.div)
    return coding === undefined || value === undefined ? [] : [[coding.code, value] as const]
  }))
  const content = Object.fromEntries(clinicalDocumentSections.flatMap(section => {
    const value = sections.get(section.code)
    return value === undefined ? [] : [[section.field, value]]
  }))
  const parsed = clinicalDocumentContentSchema.safeParse(content)
  return parsed.success ? parsed.data : undefined
}

export function legacyClinicalDocumentFromComposition(resource: FhirResource) {
  const composition = structuredCompositionSchema.safeParse(resource)
  if (!composition.success) return undefined
  const sections = new Map(composition.data.section.flatMap(section => {
    const value = xhtmlTextValue(section.text.div)
    return section.title === undefined || value === undefined ? [] : [[section.title, value] as const]
  }))
  const parsed = z.object({
    assessment: z.string().trim().min(2).max(4_000),
    plan: z.string().trim().min(2).max(4_000),
  }).strict().safeParse({
    assessment: sections.get('评估'),
    plan: sections.get('计划'),
  })
  return parsed.success ? parsed.data : undefined
}

export function localFhirReferences(value: unknown): string[] {
  if (Array.isArray(value)) return value.flatMap(localFhirReferences)
  if (typeof value !== 'object' || value === null) return []
  const record = value as Record<string, unknown>
  const reference = typeof record.reference === 'string'
    && /^[A-Z][A-Za-z]+\/[A-Za-z0-9.-]{1,64}$/.test(record.reference)
    ? [record.reference]
    : []
  return [...reference, ...Object.values(record).flatMap(localFhirReferences)]
}

export function legacyDiagnosisReferenceFromComposition(resource: FhirResource): string | undefined {
  const composition = structuredCompositionSectionSchema.safeParse(resource)
  if (!composition.success) return undefined
  return composition.data.section
    .find(section => section.title === '诊断')
    ?.entry?.find(entry => entry.reference.startsWith('Condition/'))
    ?.reference
}

export function encounterDiagnosisConditionReference(value: unknown): string | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const conditions = (value as Record<string, unknown>).condition
  if (!Array.isArray(conditions)) return undefined
  for (const condition of conditions) {
    if (typeof condition !== 'object' || condition === null) continue
    const reference = (condition as Record<string, unknown>).reference
    if (typeof reference !== 'object' || reference === null) continue
    const candidate = (reference as Record<string, unknown>).reference
    if (typeof candidate === 'string') return candidate
  }
  return undefined
}

// ── Patient, Triage, Location, Allergies, Diagnosis & Consultation Helpers ──

export function parseStoredFhirResource(content: string): FhirResource {
  return fhirResourceSchema.parse(JSON.parse(content))
}

function patientAddressText(resource: FhirResource): string | undefined {
  const addresses = Array.isArray(resource.address) ? resource.address : []
  const first = addresses[0] as { text?: unknown } | undefined
  return typeof first?.text === 'string' && first.text.length > 0 ? first.text : undefined
}

export const patientPayerTypeExtensionUrl = 'https://caizongyuan.github.io/clinmesh/fhir/StructureDefinition/payer-type'

export function classifyPayerTypeFromInsuranceDisplay(insuranceDisplay: string | undefined): PatientPayerType {
  const normalized = insuranceDisplay?.trim() ?? ''
  if (normalized.length === 0) return 'self-pay'
  if (/自费|self[-\s]?pay|uninsured|out[-\s]?of[-\s]?pocket/i.test(normalized)) {
    return 'self-pay'
  }
  if (/社保|医保|医疗保障|基本医疗|职工医疗|居民医疗|公费医疗|新农合|insurance|medicare|medicaid/i.test(normalized)) {
    return 'social-insurance'
  }
  return 'self-pay'
}

export function readPatientPayerTypeExtension(resource: FhirResource): PatientPayerType | undefined {
  const extensions = Array.isArray(resource.extension) ? resource.extension : []
  for (const entry of extensions) {
    const candidate = entry as { url?: unknown; valueCode?: unknown } | undefined
    if (candidate?.url !== patientPayerTypeExtensionUrl) continue
    if (candidate.valueCode === 'social-insurance' || candidate.valueCode === 'self-pay') {
      return candidate.valueCode
    }
  }
  return undefined
}

export function patientSummary(
  resource: FhirResource,
  options?: { readonly omitAddress?: boolean | undefined },
): PatientSummary {
  const identifier = Array.isArray(resource.identifier)
    ? (resource.identifier[0] as { value?: unknown } | undefined)?.value
    : undefined
  const name = Array.isArray(resource.name)
    ? (resource.name[0] as { text?: unknown } | undefined)?.text
    : undefined
  const clinicalName = typeof name === 'string' ? name : ''
  const address = options?.omitAddress === true ? undefined : patientAddressText(resource)
  return {
    ...(address === undefined ? {} : { address }),
    ...(typeof resource.birthDate === 'string' ? { birthDate: resource.birthDate } : {}),
    ...(typeof resource.gender === 'string' ? { gender: resource.gender } : {}),
    id: resource.id,
    identifier: typeof identifier === 'string' ? identifier : '',
    name: clinicalName,
    synthetic: true,
    versionId: resource.meta?.versionId ?? '1',
  }
}

export const triageRecordContentSchema = z.object({
  acuityCode: z.enum(['level-1', 'level-2', 'level-3', 'level-4']),
  bloodPressure: z.object({
    diastolicMmHg: z.number(),
    systolicMmHg: z.number(),
  }),
  chiefComplaint: z.string(),
  heightCm: z.number().finite().min(30).max(260).optional(),
  oxygenSaturationPct: z.number(),
  pulseBpm: z.number(),
  respirationBpm: z.number(),
  temperatureC: z.number(),
  weightKg: z.number().finite().min(1).max(400).optional(),
})

export function casePresentation(triage: z.infer<typeof triageRecordContentSchema> | undefined) {
  if (triage === undefined) return null
  return clinicalPresentationSchema.parse({
    chiefComplaint: triage.chiefComplaint,
    summary: triage.chiefComplaint,
    vitalSigns: {
      bloodPressure: triage.bloodPressure,
      ...(triage.heightCm === undefined ? {} : { heightCm: triage.heightCm }),
      oxygenSaturationPct: triage.oxygenSaturationPct,
      pulseBpm: triage.pulseBpm,
      respirationBpm: triage.respirationBpm,
      temperatureC: triage.temperatureC,
      ...(triage.weightKg === undefined ? {} : { weightKg: triage.weightKg }),
    },
  })
}

export function isRegistrationLocation(resource: FhirResource): boolean {
  if (resource.resourceType !== 'Location' || resource.status !== 'active') return false
  if (!Array.isArray(resource.type)) return false
  return resource.type.some(type => {
    if (typeof type !== 'object' || type === null) return false
    const coding = (type as Record<string, unknown>).coding
    return Array.isArray(coding) && coding.some(candidate => (
      typeof candidate === 'object'
      && candidate !== null
      && (candidate as Record<string, unknown>).code === 'outpatient-registration'
    ))
  })
}

function allergyStatusCode(value: unknown): string | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const coding = (value as Record<string, unknown>).coding
  if (!Array.isArray(coding)) return undefined
  for (const candidate of coding) {
    if (typeof candidate !== 'object' || candidate === null) continue
    const code = (candidate as Record<string, unknown>).code
    if (typeof code === 'string') return code
  }
  return undefined
}

export function filterActiveMedicationAllergies(resources: readonly FhirResource[]): FhirResource[] {
  return resources.filter(allergy => {
    const category = Array.isArray(allergy.category) ? allergy.category : []
    const clinicalStatus = allergyStatusCode(allergy.clinicalStatus)
    const verificationStatus = allergyStatusCode(allergy.verificationStatus)
    return category.includes('medication')
      && clinicalStatus === 'active'
      && verificationStatus === 'confirmed'
  })
}

export function extractAllergyCodes(allergies: readonly FhirResource[]): Set<string> {
  return new Set(allergies.flatMap(allergy => {
    const code = typeof allergy.code === 'object' && allergy.code !== null
      ? allergy.code as Record<string, unknown>
      : undefined
    const coding = Array.isArray(code?.coding) ? code.coding : []
    return coding.flatMap(candidate => {
      if (typeof candidate !== 'object' || candidate === null) return []
      const value = (candidate as Record<string, unknown>).code
      return typeof value === 'string' ? [value] : []
    })
  }))
}

export function extractAllergyWarnings(allergies: readonly FhirResource[]): Array<{ code: string; display: string }> {
  return allergies.flatMap(allergy => {
    const concept = typeof allergy.code === 'object' && allergy.code !== null
      ? allergy.code as Record<string, unknown>
      : {}
    const coding = Array.isArray(concept.coding) ? concept.coding : []
    const firstCoding = coding.find(candidate => typeof candidate === 'object' && candidate !== null)
    const codingRecord = firstCoding as Record<string, unknown> | undefined
    const code = codingRecord?.code
    const display = concept.text ?? codingRecord?.display ?? code
    return typeof code === 'string' && typeof display === 'string' ? [{ code, display }] : []
  })
}

export function resolveDoctorDiagnosisReference(
  catalogItemId: string,
  catalog: { local: ClinicalCatalog['diagnoses']; reference: ReferenceConcept[] },
): ReferenceConceptSnapshot | undefined {
  const reference = catalog.reference.find(item => item.id === catalogItemId)
  if (reference !== undefined) {
    if (reference.status !== 'active' || reference.domain !== 'diagnosis') return undefined
    return {
      id: reference.id,
      code: reference.code,
      display: reference.display,
      system: reference.system,
      version: reference.version,
      sourceLocator: reference.sourceLocator,
    }
  }
  const local = catalog.local.find(item => item.id === catalogItemId)
  if (local === undefined) return undefined
  return local.referenceConcept ?? {
    id: local.id,
    code: local.code,
    display: local.nameZh,
    system: local.system,
    version: String(local.version),
    sourceLocator: 'operational:diagnosis_catalog',
  }
}

export function extractPractitionerDisplayName(
  roleResource: FhirResource | undefined,
  practitionerResource: FhirResource | undefined,
): string | undefined {
  if (roleResource === undefined) return undefined
  const pracRef = z.object({
    practitioner: z.object({
      display: z.string().trim().min(1).optional(),
      reference: z.string().optional(),
    }).optional(),
  }).safeParse(roleResource).data?.practitioner
  if (pracRef?.display) return pracRef.display
  if (practitionerResource === undefined) return undefined
  const name = z.object({
    name: z.array(z.object({
      family: z.string().trim().min(1).optional(),
      given: z.array(z.string().trim().min(1)).optional(),
      text: z.string().trim().min(1).optional(),
    })).optional(),
  }).safeParse(practitionerResource).data?.name?.[0]
  if (name?.text) return name.text
  const joined = `${name?.family ?? ''}${(name?.given ?? []).join('')}`.trim()
  return joined || undefined
}

export function isInpatientHistoryEntry(entryId: string): boolean {
  return entryId.startsWith('inpatient:')
}

// ── Shared Outpatient Schemas ───────────────────────────────────────────────

export function primaryDiagnosisState(entries?: readonly { role: string; verificationStatus?: string | undefined }[]) {
  const primary = entries?.find(entry => entry.role === 'primary')
  if (!primary || primary.verificationStatus === 'refuted') return 'missing'
  return primary.verificationStatus === 'confirmed' ? 'confirmed' : 'preliminary'
}

export const diagnosisCatalogRowSchema = z.object({
  code: z.string().min(1),
  code_system: z.string().url(),
  item_id: z.string().min(1),
  name_en: z.string().min(1),
  name_zh: z.string().min(1),
  version: z.number().int().positive(),
})

export const storedDiagnosisDraftContentSchema = diagnosisDraftContentSchema.extend({
  entries: z.array(diagnosisDraftContentSchema.shape.entries.element).max(8),
})

export function hasDiagnosisDraftEntries(draftJson: string | null | undefined): boolean {
  return draftJson != null && storedDiagnosisDraftContentSchema.parse(JSON.parse(draftJson)).entries.length > 0
}

export const diagnosisStateRowSchema = z.object({
  draft_json: z.string().nullable(),
  status: z.enum(['draft', 'confirmed']),
  version: z.number().int().positive(),
})

export const confirmedDiagnosisConditionSchema = z.object({
  verificationStatus: z.object({
    coding: z.array(z.object({
      code: diagnosisVerificationStatusSchema,
      system: z.literal('http://terminology.hl7.org/CodeSystem/condition-ver-status'),
    }).loose()).min(1),
  }).loose(),
  code: z.object({
    coding: z.array(z.object({
      code: z.string().min(1),
      display: z.string().min(1),
      system: z.string().url(),
    }).loose()).min(1),
  }).loose(),
  note: z.array(z.object({ text: z.string().min(1) }).loose()).optional(),
}).loose()

const medicationScopeConfigSchema = z.object({
  availableScopes: z.array(z.string()).optional(),
}).strip()

export const medicationPresentationSchema = z.object({
  packageInsert: medicationPackageInsertSchema.optional().catch(undefined),
  product: z.object({
    dosageForm: z.string().trim().min(1).optional(),
    packageDescription: z.string().trim().min(1).optional(),
    strength: z.string().trim().min(1).optional(),
  }).partial().optional(),
  unit: z.string().trim().min(1).nullable().optional(),
}).strip()

export function parseCatalogMedicationPresentation(configJson: string | undefined) {
  const rawConfig = JSON.parse(configJson ?? '{}') as unknown
  const presentation = medicationPresentationSchema.safeParse(rawConfig)
  const baseConfig = z.object({ dose: z.string().trim().min(1).optional() }).safeParse(rawConfig)
  const dose = baseConfig.success ? baseConfig.data.dose : undefined
  return {
    dosageForm: presentation.success ? presentation.data.product?.dosageForm : undefined,
    packageDescription: presentation.success ? presentation.data.product?.packageDescription : undefined,
    strength: presentation.success ? (presentation.data.product?.strength ?? dose) : dose,
    unit: presentation.success ? (presentation.data.unit ?? undefined) : undefined,
  }
}

export function isOutpatientMedicationConfig(rawConfig: unknown): boolean {
  const scope = medicationScopeConfigSchema.safeParse(rawConfig)
  if (!scope.success) return false
  return scope.data.availableScopes === undefined
    || scope.data.availableScopes.includes('outpatient')
}

export const medicationCourseDefaultsSchema = z.object({
  defaultCourseDays: z.number().int().positive().optional(),
}).passthrough()

export const consultationTurnRowSchema = z.object({
  assistant_grant_id: z.uuid().nullish(),
  actor_id: z.string().nullable(),
  practitioner_id: z.string().nullable(),
  case_id: z.string().min(1),
  kind: z.enum(['text', 'report-card']),
  message_text: z.string().min(1),
  persona_revision: z.number().int().positive().nullable(),
  recorded_at: z.string().min(1),
  report_reference: z.string().min(1).nullable(),
  sequence: z.number().int().positive(),
  source: z.enum([
    'doctor-typed',
    'patient-agent',
    'persona-opening',
    'report-card',
    'legacy-question-answer',
    'patient-channel',
    'patient-in-person',
    'asr-import',
    'external-sync',
  ]),
  speaker: z.enum(['doctor', 'patient']),
  turn_id: z.string().min(1),
})

export type ConsultationTurnDto = z.infer<typeof consultationTurnSchema>

export function consultationTurnDto(row: z.infer<typeof consultationTurnRowSchema>): ConsultationTurnDto {
  return {
    ...(row.assistant_grant_id ? { assistantGrantId: row.assistant_grant_id } : {}),
    actorId: row.actor_id,
    practitionerId: row.practitioner_id,
    id: row.turn_id,
    kind: row.kind,
    messageText: row.message_text,
    personaRevision: row.persona_revision,
    recordedAt: row.recorded_at,
    reportReference: row.report_reference,
    sequence: row.sequence,
    source: row.source,
    speaker: row.speaker,
  }
}

export const returnOriginExtension = 'https://caizongyuan.github.io/clinmesh/fhir/StructureDefinition/return-origin'
const returnOriginSchema = z.object({ url: z.literal(returnOriginExtension), valueReference: z.object({ reference: z.string().regex(/^Encounter\/[^/]+$/) }) })

export function hasReturnOrigin(extensions: unknown, encounterId?: string) {
  return Array.isArray(extensions) && extensions.some(entry => {
    const origin = returnOriginSchema.safeParse(entry)
    return origin.success && (encounterId === undefined || origin.data.valueReference.reference === `Encounter/${encounterId}`)
  })
}

export const encounterCompletionResourceSchema = fhirResourceSchema.extend({
  actualPeriod: z.object({
    end: z.iso.datetime({ offset: true }).optional(),
    start: z.iso.datetime({ offset: true }),
  }).loose(),
  meta: z.object({
    lastUpdated: z.iso.datetime({ offset: true }),
    versionId: z.string().regex(/^\d+$/),
  }).loose(),
  resourceType: z.literal('Encounter'),
  status: z.enum(['completed', 'in-progress']),
}).loose()

export const signedClinicalDocumentRowSchema = z.object({
  origin_snapshot_json: z.string().nullable(),
  bundle_id: z.string().min(1),
  composition_id: z.string().min(1),
  document_id: z.string().min(1),
  provenance_id: z.string().min(1),
  revision_of_document_id: z.string().min(1).nullable(),
  signed_at: z.iso.datetime({ offset: true }),
}).strict()

const diagnosisDraftSchema = z.object({
  code: z.string(),
  display: z.string(),
})

export const firstVisitDraftContentSchema = z.object({
  assessment: z.string(),
  historyOfPresentIllness: z.string(),
})

export const revisitDraftContentSchema = z.object({
  conditionId: z.string().min(1),
  diagnosis: diagnosisDraftSchema,
})

export const documentDraftContentSchema = z.object({
  assessment: z.string(),
  composition: fhirResourceSchema.refine(resource => resource.resourceType === 'Composition'),
  diagnosis: diagnosisDraftSchema,
  medicationRequestIds: z.array(z.string().min(1)),
  plan: z.string(),
})

export const clinicalSignExpectedVersionsSchema = z.object({
  documentDraft: z.number().int().positive(),
  prescription: z.number().int().positive(),
  revisitDraft: z.number().int().positive(),
})

export const practitionerRoleIdRowSchema = z.object({
  practitioner_role_id: z.string().min(1),
}).strict()

export const provenanceReasonSchema = z.object({
  reason: z.array(z.object({
    concept: z.object({ text: z.string().optional() }).loose(),
  }).loose()).optional(),
}).loose()

export const documentBundleEntrySchema = z.object({
  fullUrl: z.string().optional(),
  resource: fhirResourceSchema,
}).loose()

export const caseEncounterRowSchema = z.object({
  account_id: z.string(),
  case_id: z.string(),
  department_id: z.string(),
  doctor_task_id: z.string().nullable(),
  encounter_id: z.string(),
  patient_id: z.string(),
  status: z.string(),
})

export type OutpatientCaseRow = z.infer<typeof caseEncounterRowSchema>

export const priorConditionSchema = z.object({
  clinicalStatus: z.object({
    coding: z.array(z.object({ code: z.string().optional() }).loose()).optional(),
  }).loose().optional(),
  code: z.object({
    coding: z.array(z.object({
      code: z.string().optional(),
      display: z.string().optional(),
    }).loose()).optional(),
    text: z.string().optional(),
  }).loose().optional(),
  encounter: z.object({ reference: z.string().optional() }).loose().optional(),
  recordedDate: z.string().optional(),
  verificationStatus: z.object({
    coding: z.array(z.object({ code: z.string().optional() }).loose()).optional(),
  }).loose().optional(),
}).loose()

export const completedEncounterResourceSchema = encounterCompletionResourceSchema.extend({
  actualPeriod: z.object({
    end: z.iso.datetime({ offset: true }),
    start: z.iso.datetime({ offset: true }),
  }).loose(),
  status: z.literal('completed'),
})

export const timelineServiceRequestSchema = z.object({
  authoredOn: z.iso.datetime({ offset: true }),
}).loose()

export const recommendationMedicationPresentationSchema = scenarioProductMedicationCatalogItemSchema.pick({
  availableScopes: true,
  drugConcept: true,
  product: true,
  regulatoryVerification: true,
}).partial().strip()

export type DoctorRecommendationMedicationCatalogItem = Omit<Extract<
  ClinicalCatalog,
  { prescriptionConclusionSupported: true }
>['medications'][number], 'packageInsert'> & z.infer<typeof recommendationMedicationPresentationSchema>

export function sortCompletedCaseTimeline(events: DoctorCompletedCaseTimelineEvent[]): DoctorCompletedCaseTimelineEvent[] {
  return [...events].sort((left, right) => {
    const timeDelta = Date.parse(left.occurredAt) - Date.parse(right.occurredAt)
    return timeDelta !== 0 ? timeDelta : left.reference.localeCompare(right.reference)
  })
}

export { medicationRouteSchema }
