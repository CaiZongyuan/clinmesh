import type { ClinicalDocumentContent } from '@clinmesh/contracts/his'
import {
  PREVISIT_IMPORTABLE_DOCUMENT_FIELDS,
  type PrevisitClinicalDraft,
  type PrevisitImportableDocumentField,
} from '@clinmesh/contracts/patient-channel'

const DEFAULT_EMPTY_PRIOR_HISTORY = '系统未记录既往病史。'

export const PREVISIT_FIELD_LABELS_ZH: Readonly<Record<PrevisitImportableDocumentField, string>> = {
  chiefComplaint: '主诉',
  historyOfPresentIllness: '现病史',
  priorMedicalHistory: '既往史',
  allergyHistory: '过敏史',
  familyHistory: '家族史',
  menstrualHistory: '月经史',
  obstetricHistory: '孕产史',
}

export const PREVISIT_FIELD_LABELS_EN: Readonly<Record<PrevisitImportableDocumentField, string>> = {
  chiefComplaint: 'Chief complaint',
  historyOfPresentIllness: 'Present illness',
  priorMedicalHistory: 'Prior medical history',
  allergyHistory: 'Allergy history',
  familyHistory: 'Family history',
  menstrualHistory: 'Menstrual history',
  obstetricHistory: 'Obstetric history',
}

export interface PrevisitDraftImportResult {
  readonly nextDocument: ClinicalDocumentContent
  readonly importedFields: readonly PrevisitImportableDocumentField[]
  readonly skippedFields: readonly PrevisitImportableDocumentField[]
  readonly previousValues: Partial<Record<PrevisitImportableDocumentField, string>>
  readonly importedValues: Partial<Record<PrevisitImportableDocumentField, string>>
}

export interface PrevisitDraftRevertResult {
  readonly nextDocument: ClinicalDocumentContent
  readonly revertedFields: readonly PrevisitImportableDocumentField[]
  readonly preservedEditedFields: readonly PrevisitImportableDocumentField[]
}

/**
 * Applies a patient previsit clinical draft onto the working outpatient clinical document.
 *
 * Clinical safety invariants:
 * 1. Strictly limited to the 7 patient-reported whitelist fields; the 5 clinician-judgment fields
 *    (physicalExamination, auxiliaryExamination, assessment, disposition, followUp) are never touched.
 * 2. Empty or omitted draft fields are skipped (never fabricates negative symptoms).
 * 3. Protects doctor edits: any field manually modified by the doctor or already persisted in a
 *    saved draft with non-empty text is skipped and reported in `skippedFields`.
 * 4. Preserves existing system-recorded prior medical history by appending rather than replacing.
 */
export function applyPrevisitDraftImport(input: {
  readonly current: ClinicalDocumentContent
  readonly baseline: ClinicalDocumentContent
  readonly persistedDraft?: Partial<ClinicalDocumentContent> | undefined
  readonly manualFields?: ReadonlySet<PrevisitImportableDocumentField> | undefined
  readonly draft: PrevisitClinicalDraft
}): PrevisitDraftImportResult {
  const nextDocument: ClinicalDocumentContent = { ...input.current }
  const importedFields: PrevisitImportableDocumentField[] = []
  const skippedFields: PrevisitImportableDocumentField[] = []
  const previousValues: Partial<Record<PrevisitImportableDocumentField, string>> = {}
  const importedValues: Partial<Record<PrevisitImportableDocumentField, string>> = {}

  for (const field of PREVISIT_IMPORTABLE_DOCUMENT_FIELDS) {
    const incoming = input.draft[field]?.trim()
    if (incoming === undefined || incoming.length === 0) continue

    const currentValue = input.current[field] ?? ''
    const baselineValue = input.baseline[field] ?? ''
    const persistedValue = input.persistedDraft?.[field]?.trim() ?? ''

    const manuallyEdited = input.manualFields?.has(field) === true
      || currentValue.trim() !== baselineValue.trim()
      || (persistedValue.length > 0 && persistedValue !== DEFAULT_EMPTY_PRIOR_HISTORY)

    if (manuallyEdited) {
      skippedFields.push(field)
      continue
    }

    previousValues[field] = currentValue
    const writtenValue = (
      field === 'priorMedicalHistory'
      && currentValue.trim().length > 0
      && currentValue.trim() !== DEFAULT_EMPTY_PRIOR_HISTORY
      && !currentValue.includes(incoming)
    )
      ? `${currentValue.trim()}\n${incoming}`
      : incoming
    nextDocument[field] = writtenValue
    importedValues[field] = writtenValue
    importedFields.push(field)
  }

  return {
    nextDocument,
    importedFields,
    skippedFields,
    previousValues,
    importedValues,
  }
}

export function revertPrevisitDraftImport(
  current: ClinicalDocumentContent,
  snapshot: {
    readonly previousValues: Readonly<Partial<Record<PrevisitImportableDocumentField, string>>>
    readonly importedValues: Readonly<Partial<Record<PrevisitImportableDocumentField, string>>>
  },
): PrevisitDraftRevertResult {
  const nextDocument: ClinicalDocumentContent = { ...current }
  const revertedFields: PrevisitImportableDocumentField[] = []
  const preservedEditedFields: PrevisitImportableDocumentField[] = []
  for (const field of PREVISIT_IMPORTABLE_DOCUMENT_FIELDS) {
    if (!Object.prototype.hasOwnProperty.call(snapshot.previousValues, field)) continue
    if (current[field] !== snapshot.importedValues[field]) {
      preservedEditedFields.push(field)
      continue
    }
    nextDocument[field] = snapshot.previousValues[field] ?? ''
    revertedFields.push(field)
  }
  return {
    nextDocument,
    revertedFields,
    preservedEditedFields,
  }
}

const SELF_REPORTED_PREFIX = '患者诊前自述：'

/**
 * Walk-in cases without a Consultation only have the first-visit form, so the whitelist fields are
 * merged into its present-illness text. A non-empty present illness counts as doctor-owned and is skipped.
 */
export function applyPrevisitFirstVisitImport(currentHistory: string, draft: PrevisitClinicalDraft): {
  readonly nextHistory?: string
  readonly importedFields: readonly PrevisitImportableDocumentField[]
  readonly skippedFields: readonly PrevisitImportableDocumentField[]
} {
  const lines: string[] = []
  const importedFields: PrevisitImportableDocumentField[] = []
  for (const field of PREVISIT_IMPORTABLE_DOCUMENT_FIELDS) {
    const raw = draft[field]?.trim()
    const value = raw?.startsWith(SELF_REPORTED_PREFIX) ? raw.slice(SELF_REPORTED_PREFIX.length) : raw
    if (value === undefined || value.length === 0) continue
    lines.push(`${PREVISIT_FIELD_LABELS_ZH[field]}：${value}`)
    importedFields.push(field)
  }
  if (importedFields.length === 0) return { importedFields, skippedFields: [] }
  if (currentHistory.trim().length > 0) return { importedFields: [], skippedFields: ['historyOfPresentIllness'] }
  return { nextHistory: [SELF_REPORTED_PREFIX, ...lines].join('\n'), importedFields, skippedFields: [] }
}

export function countAvailablePrevisitDraftFields(draft: PrevisitClinicalDraft): number {
  let count = 0
  for (const field of PREVISIT_IMPORTABLE_DOCUMENT_FIELDS) {
    const value = draft[field]?.trim()
    if (value !== undefined && value.length > 0) count += 1
  }
  return count
}
