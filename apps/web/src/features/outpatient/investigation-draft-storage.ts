import { registerSignOutCleanup } from '../../shell/sign-out-cleanup.ts'
import { useEffect, useRef, useState } from 'react'
import { replaceEqualDeep } from '@tanstack/react-query'
import { z } from 'zod'
import { confirmDoctorPreparationResponseSchema, doctorManualInvestigationDraftSchema, doctorPreparationSelectionSchema, doctorRecommendationKindSchema, type DoctorRecommendationKind } from '@clinmesh/contracts/doctor-recommendations'
import { reviewedInvestigationServiceSchema, type ReviewedInvestigationService } from '@clinmesh/contracts/investigation-billing'
import { clinicalOverrideInputSchema } from '@clinmesh/contracts/clinical-quality'
import { diagnosisDraftEntrySchema, prescriptionDraftItemSchema } from '@clinmesh/contracts/his'
import { medicationRouteSchema } from '@clinmesh/contracts/medication-safety'
import { referenceMedicationProductSchema } from '@clinmesh/contracts/reference-data'
import { deriveReferenceMedicationRoutes } from '@clinmesh/core/medication-safety'
import type { OrderSetDraft } from '@clinmesh/contracts/order-set-templates'
import type { ManualPreparedItem } from './doctor-recommendations.tsx'
import type { DraftPreferences } from './doctor-preparation-state.tsx'
import { createDraftDiscard } from '../../shell/draft-discard.ts'

export const OUTPATIENT_INVESTIGATION_DRAFT_LIMIT = 20
export const investigationDraftPrefix = 'clinmesh.outpatient-investigation.'
const confirmationIntentPrefix = `${investigationDraftPrefix}confirmation:`
const storageChanged = 'clinmesh-investigation-draft-changed'
const discard = createDraftDiscard(investigationDraftPrefix, () => window.dispatchEvent(new Event(storageChanged)),
  (key, raw) => key.startsWith(confirmationIntentPrefix) ? raw : null)
const manualItemsSchema = z.object({ rows: z.array(z.object({ label: z.string().min(1).max(500),
  value: doctorManualInvestigationDraftSchema,
}).strict()).max(OUTPATIENT_INVESTIGATION_DRAFT_LIMIT), legacyVersion: z.string().max(256).optional() }).strict()

export function clearInvestigationDrafts() {
  discard.clear()
}

export function ensureInvestigationDraftsCleared() { discard.ensureCleared() }

export function useStoredInvestigationValue<Value>(key: string | undefined, schema: z.ZodType<Value>, initial: Value) {
  const load = (): { value: Value; key: string | undefined; failed: boolean } => {
    try {
      const raw = key === undefined ? null : discard.read(key)
      return { key, value: raw === null ? initial : schema.parse(JSON.parse(raw)), failed: false }
    } catch { return { key, value: initial, failed: true } }
  }
  const [stored, setStored] = useState(load)
  if (stored.key !== key) setStored(load())
  const current = useRef(stored)
  current.current = stored
  useEffect(() => {
    const refresh = () => {
      const next = replaceEqualDeep(current.current, load())
      current.current = next; setStored(next)
    }
    window.addEventListener(storageChanged, refresh)
    return () => window.removeEventListener(storageChanged, refresh)
  })
  const save = (update: (previous: Value) => unknown) => {
    if (current.current.key !== key) return false
    try {
      discard.ensureCleared()
      const value = replaceEqualDeep(current.current.value, schema.parse(update(current.current.value)))
      if (key !== undefined) sessionStorage.setItem(key, JSON.stringify(value))
      current.current = { key, value, failed: false }; setStored(current.current)
      window.dispatchEvent(new Event(storageChanged))
      return true
    } catch { setStored(previous => ({ ...previous, failed: true })); return false }
  }
  return { value: stored.key === key ? stored.value : initial, failed: stored.failed, save }
}

export function useManualInvestigationDrafts(scope: string, kind: 'laboratory' | 'imaging' | 'pathology' = 'laboratory') {
  const stored = useStoredInvestigationValue(`${investigationDraftPrefix}manual:${scope}`,
    manualItemsSchema.refine(value => value.rows.every(row => row.value.kind === kind)), { rows: [] })
  return { rows: stored.value.rows, legacyVersion: stored.value.legacyVersion, failed: stored.failed,
    save: (update: (previous: ManualPreparedItem[]) => ManualPreparedItem[], legacyVersion = stored.value.legacyVersion) => stored.save(previous => ({
      rows: update(previous.rows), ...(legacyVersion === undefined ? {} : { legacyVersion }),
    })) }
}

export interface ManualExaminationDraftRow {
  label: string
  value: {
    serviceId: string
    indication: string
    reviewedService?: ReviewedInvestigationService | undefined
  }
}

const manualExaminationDraftSchema = z.object({
  rows: z.array(z.object({
    label: z.string().min(1).max(500),
    value: z.object({
      serviceId: z.string().min(1).max(512),
      indication: z.string().max(500),
      reviewedService: reviewedInvestigationServiceSchema.optional(),
    }).strict(),
  }).strict()).max(OUTPATIENT_INVESTIGATION_DRAFT_LIMIT),
  legacyVersion: z.string().max(256).optional(),
}).strict()

export function useManualExaminationDrafts(scope: string) {
  const stored = useStoredInvestigationValue(
    `${investigationDraftPrefix}examination-manual:${scope}`,
    manualExaminationDraftSchema,
    { rows: [] },
  )
  return {
    rows: stored.value.rows,
    legacyVersion: stored.value.legacyVersion,
    failed: stored.failed,
    save: (
      update: (previous: ManualExaminationDraftRow[]) => ManualExaminationDraftRow[],
      legacyVersion = stored.value.legacyVersion,
    ) => stored.save(previous => ({
      rows: update(previous.rows),
      ...(legacyVersion === undefined ? {} : { legacyVersion }),
    })),
  }
}

const examFormSchema = z.object({
  baseDraftVersion: z.number().int().nonnegative(),
  indication: z.string().min(1).max(500),
  serviceId: z.string().min(1).max(512),
}).nullable()

export function useOrderSetExamDraft(caseId: string, encounterId: string) {
  return useStoredInvestigationValue(`${investigationDraftPrefix}examination-form:${JSON.stringify([caseId, encounterId])}`, examFormSchema, null)
}

export function syncOrderSetExamDraft(draft: OrderSetDraft, store: ReturnType<typeof useOrderSetExamDraft>, baseDraftVersion: number) {
  const exam = draft.items.find(i => i.candidate?.kind === 'examination')?.candidate
  if (exam?.kind === 'examination') {
    const saved = store.save(() => ({ baseDraftVersion, indication: exam.indication, serviceId: exam.serviceId }))
    return { exam: saved ? exam : undefined, removed: 0 }
  }
  const removed = store.value !== null && draft.items.some(i => i.kind === 'examination' && i.disposition === 'excluded') && store.save(() => null) ? 1 : 0
  return { exam: undefined, removed }
}

export function syncOrderSetPrefs(
  prefs: { save: (update: (previous: DraftPreferences) => unknown) => boolean },
  kind: 'laboratory' | 'prescription',
  readyIds: ReadonlySet<string>,
  reviewIds: ReadonlySet<string>,
) {
  if (!readyIds.size && !reviewIds.size) return
  const keyOf = (id: string) => JSON.stringify([kind, id])
  const clear = new Set([...readyIds, ...reviewIds].map(keyOf))
  prefs.save(prev => ({ ...prev, unselected: [...prev.unselected.filter(k => !clear.has(k)), ...[...reviewIds].map(keyOf)] }))
}

export function applyOrderSetLabDrafts(
  draft: OrderSetDraft,
  drafts: { save: (update: (previous: ManualPreparedItem[]) => ManualPreparedItem[]) => boolean },
  prefs: { save: (update: (previous: DraftPreferences) => unknown) => boolean },
) {
  const ex = new Set(draft.items.flatMap(i => i.kind === 'laboratory' && i.disposition === 'excluded' && i.matchedCatalogId !== null ? [i.matchedCatalogId] : []))
  if (!ex.size && !draft.items.some(i => i.candidate?.kind === 'laboratory')) return { added: 0, removed: 0, review: 0, saved: true }
  let added = 0
  let removed = 0
  let review = 0
  const readySet = new Set<string>()
  const revSet = new Set<string>()
  const saved = drafts.save(prev => {
    const next = prev.filter(r => r.value.kind !== 'laboratory' || !ex.has(r.value.catalogItemId))
    removed = prev.length - next.length
    for (const i of draft.items) {
      const c = i.candidate
      if (c?.kind !== 'laboratory') continue
      if (!next.some(r => r.value.kind === 'laboratory' && r.value.catalogItemId === c.catalogItemId)) {
        if (next.length >= OUTPATIENT_INVESTIGATION_DRAFT_LIMIT) continue
        next.push({ label: c.display, value: { catalogItemId: c.catalogItemId, indicationCode: c.indicationCode, kind: 'laboratory', reviewedService: { id: c.catalogItemId, outpatientBilling: c.outpatientBilling, version: c.catalogVersion }, source: 'manual' } })
        added += 1
      }
      if (i.disposition === 'needs-review') { revSet.add(c.catalogItemId); review += 1 }
      else readySet.add(c.catalogItemId)
    }
    return next
  })
  if (saved) syncOrderSetPrefs(prefs, 'laboratory', readySet, revSet)
  return { added, removed, review, saved }
}

const investigationSelectionSchema = doctorPreparationSelectionSchema.refine(item => item.kind !== 'diagnosis' && item.kind !== 'prescription')
const prescriptionDraftSchema = prescriptionDraftItemSchema.extend({
  kind: z.literal('prescription'), source: z.enum(['manual', 'agent']), suggestionId: z.string().min(1).optional(),
  doseText: z.string().max(256).nullable(), frequencyCode: z.string().max(128).nullable(),
  routeCode: medicationRouteSchema.nullable().default(null),
  courseDays: z.number().finite().nullable(), quantity: z.number().finite().nullable(),
  referenceProduct: referenceMedicationProductSchema.extend({
    defaultRouteCode: medicationRouteSchema.optional(),
    allowedRouteCodes: z.array(medicationRouteSchema).min(1).optional(),
  }).strict().transform(product => {
    const derived = deriveReferenceMedicationRoutes(product)
    const defaultRouteCode = product.defaultRouteCode ?? product.allowedRouteCodes?.[0] ?? derived.defaultRouteCode
    const allowedRouteCodes = product.allowedRouteCodes
      ?? (derived.allowedRouteCodes.includes(defaultRouteCode) ? derived.allowedRouteCodes : [defaultRouteCode])
    return { ...product, defaultRouteCode, allowedRouteCodes }
  }).optional(),
}).strict().refine(item => (item.source === 'agent') === (item.suggestionId !== undefined))
const diagnosisDraftSchema = diagnosisDraftEntrySchema.extend({
  kind: z.literal('diagnosis'), source: z.enum(['manual', 'agent']), suggestionId: z.string().min(1).optional(),
  role: diagnosisDraftEntrySchema.shape.role.nullable(), note: z.string().max(500).optional(),
}).strict().refine(item => (item.source === 'agent') === (item.suggestionId !== undefined))
const draftPreferencesSchema = z.object({
  edits: z.record(z.string(), z.object({ label: z.string().min(1).max(500),
    selection: z.union([doctorManualInvestigationDraftSchema, investigationSelectionSchema, prescriptionDraftSchema, diagnosisDraftSchema]),
    fingerprint: z.string().max(512), reviewedFingerprint: z.string().max(512).optional(), formOwned: z.boolean().optional(),
  }).strict()), removed: z.record(z.string(), z.string()), unselected: z.array(z.string()), completed: z.record(z.string(), z.array(z.string())),
  formRevision: z.number().int().nonnegative().optional(),
}).strict()
export function useInvestigationPreferences(scope: string | undefined) {
  return useStoredInvestigationValue<DraftPreferences>(scope === undefined ? undefined : `${investigationDraftPrefix}preferences:${scope}`,
    draftPreferencesSchema, { edits: {}, removed: {}, unselected: [], completed: {} })
}

const confirmationIntentSchema = z.object({
  state: z.object({ caseId: z.string().min(1), kind: doctorRecommendationKindSchema,
    encounterId: z.string().min(1), encounterVersion: z.string().regex(/^\d+$/),
    generation: z.number().int().positive().optional(), inputFingerprint: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  }).strict(),
  selections: z.array(doctorPreparationSelectionSchema).min(1).max(OUTPATIENT_INVESTIGATION_DRAFT_LIMIT), draftVersion: z.number().int().nonnegative(),
  resolveExistingDraft: z.boolean(), key: z.string().min(8).max(128),
  clinicalOverride: clinicalOverrideInputSchema.optional(),
  rows: z.array(z.object({ label: z.string().min(1).max(500), key: z.string(), signature: z.string() }).strict()).min(1).max(OUTPATIENT_INVESTIGATION_DRAFT_LIMIT),
  result: confirmDoctorPreparationResponseSchema.shape.data.optional(),
}).strict().refine(intent => intent.selections.length === intent.rows.length && intent.selections.every(item => item.kind === intent.state.kind)
  && (intent.clinicalOverride === undefined || intent.state.kind !== 'diagnosis')
  && (!intent.selections.some(item => item.source === 'agent') || intent.state.generation !== undefined && intent.state.inputFingerprint !== undefined)
  && (intent.result === undefined || intent.result.kind === intent.state.kind && (intent.result.caseId === undefined || intent.result.caseId === intent.state.caseId)))
export type InvestigationConfirmationIntent = z.infer<typeof confirmationIntentSchema>
export const prepareInvestigationConfirmationIntent = (value: unknown) => confirmationIntentSchema.parse(value)
export function saveInvestigationConfirmationIntent(scope: string, value: InvestigationConfirmationIntent | null, expectedKey?: string) {
  try {
    const key = `${investigationDraftPrefix}confirmation:${scope}`
    const current = confirmationIntentSchema.nullable().parse(JSON.parse(discard.read(key) ?? 'null'))
    if (expectedKey === undefined ? current !== null : current?.key !== expectedKey) return false
    sessionStorage.setItem(key, JSON.stringify(confirmationIntentSchema.nullable().parse(value)))
    window.dispatchEvent(new Event(storageChanged))
    return true
  } catch { return false }
}
export function hasStoredInvestigationConfirmation(scope: string) {
  try {
    const raw = discard.read(`${investigationDraftPrefix}confirmation:${scope}`)
    // 只以不存在或本站保存的 null 证明没有原意图；未知或损坏内容均阻止新写入。
    return raw !== null && raw !== 'null'
  } catch { return true }
}
export function useInvestigationConfirmationIntent(scope: string | undefined, target: { caseId: string; kind: DoctorRecommendationKind; encounterId: string | undefined }) {
  return useStoredInvestigationValue(scope === undefined ? undefined : `${confirmationIntentPrefix}${scope}`,
    confirmationIntentSchema.nullable().refine(value => value === null || value.state.caseId === target.caseId && value.state.kind === target.kind
      && (target.encounterId === undefined || value.state.encounterId === target.encounterId)), null)
}
registerSignOutCleanup(clearInvestigationDrafts)
