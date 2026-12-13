import {
  diagnosisGroupItemSchema,
  laboratoryBatchItemSchema,
  pathologyBatchItemSchema,
  prescriptionGroupItemSchema,
  serviceIndicationBatchItemSchema,
  validateChangesetGroupPayload,
  type ClinicalChangesetInvestigationKind,
  type ClinicalChangesetView,
  type EditGroupInput,
} from '@clinmesh/contracts/clinical-proposal'
import { Alert, AlertDescription } from '@clinmesh/ui/components/alert'
import { Button } from '@clinmesh/ui/components/button'
import { cn } from '@clinmesh/ui/lib/utils'
import { ArchiveRestoreIcon, Trash2Icon } from 'lucide-react'
import { useEffect, useState } from 'react'
import { z } from 'zod'
import { ApiClientError } from '../../shell/api-client.ts'
import { getWorkspaceErrorMessage } from '../../shell/workspace-error.ts'
import { getWorkspaceMessages, type WorkspaceLocale } from '../../shell/workspace-i18n.ts'
import { legacyDiagnosisComposerSchema, legacyDiagnosisDraftSchema } from './diagnosis-draft-storage.ts'
import { legacyDraftPreferencesSchema, legacyExaminationFormSchema, legacyManualInvestigationSchema } from './investigation-draft-storage.ts'
import { legacyMedicationComposerSchema, legacyPrescriptionComposerStateSchema, legacyPrescriptionDraftSchema } from './prescription-draft-storage.ts'
import { findOpenDraftGroup } from '../clinical-proposal/index.ts'

const LEGACY_STORAGE_PREFIX = 'clinmesh.outpatient-investigation.'
const recordSchema = z.record(z.string(), z.unknown())
const scopeSchema = z.tuple([z.string(), z.string(), z.string().nullable(), z.string()])
const examScopeSchema = z.tuple([z.string(), z.string()])

export interface LegacyOutpatientDraftDetection {
  readonly itemCount: number
  readonly matchedKeys: readonly string[]
  readonly migratableKeys: readonly string[]
  readonly edits: readonly EditGroupInput[]
}

function emptyDetection(): LegacyOutpatientDraftDetection {
  return { itemCount: 0, matchedKeys: [], migratableKeys: [], edits: [] }
}

function parseJson(raw: string | null): unknown {
  try { return raw === null ? null : JSON.parse(raw) } catch { return undefined }
}

function rowId(prefix: string, seed: string): string {
  return `${prefix}-${seed.replace(/[^A-Za-z0-9._-]+/g, '_')}`.slice(0, 64)
}

type Candidate = { readonly kind: string; readonly value: unknown }

function decodeDraft(suffix: string, raw: unknown): Candidate[] | undefined {
  if (suffix.startsWith('diagnosis:v1:')) {
    const parsed = legacyDiagnosisDraftSchema.safeParse(raw)
    return !parsed.success ? undefined : !parsed.data.dirty ? [] : parsed.data.entries.map(value => ({ kind: 'diagnosis', value }))
  }
  if (suffix.startsWith('diagnosis-composer:v2:')) {
    const parsed = legacyDiagnosisComposerSchema.safeParse(raw)
    return !parsed.success ? undefined : [parsed.data.adding, ...Object.values(parsed.data.editors)].flatMap(value => value === null ? [] : [{ kind: 'diagnosis', value }])
  }
  if (suffix.startsWith('prescription:v1:')) {
    const parsed = legacyPrescriptionDraftSchema.safeParse(raw)
    if (!parsed.success) return undefined
    if (!parsed.data.dirty) return []
    if (parsed.data.mode === 'no-medication') return [{ kind: 'no-medication', value: {} }]
    return parsed.data.items.map(value => ({ kind: 'prescription', value }))
  }
  if (suffix.startsWith('prescription-composer:v1:')) {
    const parsed = z.union([legacyPrescriptionComposerStateSchema, legacyMedicationComposerSchema, z.null()]).safeParse(raw)
    if (!parsed.success) return undefined
    if (parsed.data === null) return []
    const entries = 'version' in parsed.data ? [parsed.data.adding, ...Object.values(parsed.data.editors)] : [parsed.data]
    return entries.flatMap(value => value === null ? [] : [{ kind: 'prescription', value: { catalogItemId: value.catalogItemId, ...value.fields } }])
  }
  if (suffix.startsWith('manual:')) {
    const parsed = legacyManualInvestigationSchema.safeParse(raw)
    return !parsed.success ? undefined : parsed.data.rows.map(row => ({ kind: row.value.kind, value: row.value }))
  }
  if (suffix.startsWith('examination-form:')) {
    const parsed = legacyExaminationFormSchema.safeParse(raw)
    return !parsed.success ? undefined : parsed.data === null ? [] : [{ kind: 'examination', value: parsed.data }]
  }
  if (suffix.startsWith('preferences:')) {
    const parsed = legacyDraftPreferencesSchema.safeParse(raw)
    return !parsed.success ? undefined : Object.values(parsed.data.edits).map(edit => ({ kind: edit.selection.kind, value: edit.selection }))
  }
  return []
}

function decodePrescriptionPair(draftRaw: unknown, composerRaw: unknown): Candidate[] | undefined {
  const draft = draftRaw === undefined ? undefined : legacyPrescriptionDraftSchema.safeParse(draftRaw)
  const composer = composerRaw === undefined ? undefined : z.union([legacyPrescriptionComposerStateSchema, legacyMedicationComposerSchema, z.null()]).safeParse(composerRaw)
  if (draft?.success === false || composer?.success === false) return undefined
  const base = draft?.data
  const editing = composer?.data
  if (base?.dirty && base.mode === 'no-medication') return [{ kind: 'no-medication', value: {} }]
  const editors = editing == null ? [] : 'version' in editing ? Object.entries(editing.editors) : editing.editingId === undefined ? [] : [[editing.editingId, editing] as const]
  if (editors.length > 0 && (base === undefined || new Set(base.items.map(item => item.key)).size !== base.items.length)) return undefined
  const items = base !== undefined && (base.dirty || editors.length > 0) ? [...base.items] : []
  for (const [identity, editor] of editors) {
    const index = items.findIndex(item => editing != null && 'version' in editing ? item.key === identity : item.catalogItemId === identity)
    const original = items[index]
    if (original === undefined || editor.editingId !== undefined && editor.editingId !== original.key && editor.editingId !== original.catalogItemId) return undefined
    items[index] = { key: original.key, catalogItemId: editor.catalogItemId, ...editor.fields }
  }
  const adding = editing == null ? null : 'version' in editing ? editing.adding : editing.editingId === undefined ? editing : null
  const candidates = [...items.map(value => ({ kind: 'prescription', value })), ...(adding === null ? [] : [{ kind: 'prescription', value: { catalogItemId: adding.catalogItemId, ...adding.fields } }])]
  const ids = candidates.map(candidate => candidate.value.catalogItemId)
  return new Set(ids).size === ids.length ? candidates : undefined
}

function candidateEdit(candidate: Candidate): EditGroupInput | undefined {
  const parsed = recordSchema.safeParse(candidate.value)
  if (!parsed.success) return undefined
  const value = parsed.data
  if (candidate.kind === 'no-medication') return { groupKind: 'medication-conclusion', action: 'patch', operations: [{ kind: 'set', fieldPath: 'medicationConclusion.decision', value: 'no-medication' }] }
  const id = typeof value.catalogItemId === 'string' ? value.catalogItemId : typeof value.serviceId === 'string' ? value.serviceId : undefined
  if (id === undefined) return undefined
  const stableId = rowId(`legacy-${candidate.kind}`, id)
  let groupKind: 'diagnosis-set' | 'prescription-sheet' | 'investigation-batch'
  let fieldPath: string
  let investigationKind: ClinicalChangesetInvestigationKind | undefined
  let item: Record<string, unknown>
  if (candidate.kind === 'diagnosis') {
    const result = diagnosisGroupItemSchema.safeParse({ rowId: stableId, catalogItemId: id, role: value.role, ...(value.note === undefined ? {} : { note: value.note }) })
    if (!result.success) return undefined
    groupKind = 'diagnosis-set'; fieldPath = 'diagnosis.items'; item = result.data
  } else if (candidate.kind === 'prescription') {
    const result = prescriptionGroupItemSchema.safeParse({ rowId: stableId, catalogItemId: id, doseText: value.doseText, frequencyCode: value.frequencyCode, routeCode: value.routeCode, quantity: value.quantity,
      ...(value.courseDays === undefined ? {} : { courseDays: value.courseDays }),
      ...(value.instructions === undefined || value.instructions === '' ? {} : { instructions: value.instructions }),
    })
    if (!result.success) return undefined
    groupKind = 'prescription-sheet'; fieldPath = 'prescription.items'; item = result.data
  } else {
    if (candidate.kind !== 'laboratory' && candidate.kind !== 'examination' && candidate.kind !== 'imaging' && candidate.kind !== 'pathology') return undefined
    investigationKind = candidate.kind
    const result = candidate.kind === 'laboratory'
      ? laboratoryBatchItemSchema.safeParse({ rowId: stableId, catalogItemId: id, indicationCode: value.indicationCode })
      : candidate.kind === 'pathology'
        ? pathologyBatchItemSchema.safeParse({ rowId: stableId, serviceId: id, purpose: value.purpose, sourceProcedureReference: value.sourceProcedureReference })
        : serviceIndicationBatchItemSchema.safeParse({ rowId: stableId, serviceId: id, indication: value.indication })
    if (!result.success) return undefined
    groupKind = 'investigation-batch'; fieldPath = 'investigation.items'; item = result.data
  }
  const validation = validateChangesetGroupPayload(groupKind, { items: [item] }, { investigationKind })
  if (!validation.success) return undefined
  return { groupKind, ...(investigationKind === undefined ? {} : { investigationKind }), action: 'patch', operations: [{ kind: 'upsert-row', fieldPath, rowId: stableId, value: item }] }
}

export function detectOutpatientLegacyDrafts(input: {
  readonly caseId: string
  readonly encounterId?: string | undefined
  readonly storage?: Pick<Storage, 'length' | 'key' | 'getItem'> | undefined
}): LegacyOutpatientDraftDetection {
  const storage = input.storage ?? (typeof sessionStorage === 'undefined' ? undefined : sessionStorage)
  if (storage === undefined || input.caseId.trim().length === 0) return emptyDetection()
  const matchedKeys: string[] = []
  const migratableKeys: string[] = []
  const edits: EditGroupInput[] = []
  let itemCount = 0
  let keys: (string | null)[]
  try { keys = Array.from({ length: storage.length }, (_, index) => storage.key(index)) } catch { return emptyDetection() }
  const sources: { key: string; suffix: string; raw: unknown }[] = []
  for (const key of keys) {
    if (key === null || !key.startsWith(LEGACY_STORAGE_PREFIX)) continue
    const suffix = key.slice(LEGACY_STORAGE_PREFIX.length)
    const prefix = ['diagnosis:v1:', 'diagnosis-composer:v2:', 'prescription:v1:', 'prescription-composer:v1:', 'manual:', 'examination-form:', 'preferences:'].find(value => suffix.startsWith(value))
    if (prefix === undefined) continue
    const rawScope = parseJson(suffix.slice(prefix.length))
    if (prefix === 'examination-form:') {
      const scope = examScopeSchema.safeParse(rawScope)
      if (!scope.success || scope.data[0] !== input.caseId || input.encounterId !== undefined && scope.data[1] !== input.encounterId) continue
    } else {
      const scope = scopeSchema.safeParse(rawScope)
      if (!scope.success || scope.data[1] !== input.caseId || input.encounterId !== undefined && scope.data[2] !== null && scope.data[2] !== input.encounterId) continue
    }
    let raw: unknown
    try { raw = parseJson(storage.getItem(key)) } catch { continue }
    if (raw !== null) sources.push({ key, suffix, raw })
  }
  const consumed = new Set<string>()
  for (const source of sources) {
    if (consumed.has(source.key)) continue
    const prescription = source.suffix.startsWith('prescription:v1:') || source.suffix.startsWith('prescription-composer:v1:')
    const scope = source.suffix.slice(source.suffix.indexOf(':v1:') + 4)
    const related = prescription ? sources.filter(item => item.suffix === `prescription:v1:${scope}` || item.suffix === `prescription-composer:v1:${scope}`) : [source]
    for (const item of related) consumed.add(item.key)
    const candidates = prescription
      ? decodePrescriptionPair(related.find(item => item.suffix.startsWith('prescription:v1:'))?.raw, related.find(item => item.suffix.startsWith('prescription-composer:v1:'))?.raw)
      : decodeDraft(source.suffix, source.raw)
    if (candidates?.length === 0) continue
    matchedKeys.push(...related.map(item => item.key))
    itemCount += candidates?.length ?? related.reduce((count, item) => count + (decodeDraft(item.suffix, item.raw)?.length ?? 1), 0)
    if (candidates === undefined) continue
    const converted = candidates.map(candidateEdit)
    if (converted.some(edit => edit === undefined)) continue
    migratableKeys.push(...related.map(item => item.key))
    for (const edit of converted) {
      if (edit === undefined) continue
      const existing = edits.find(item => item.groupKind === edit.groupKind && item.investigationKind === edit.investigationKind)
      if (existing?.operations !== undefined && edit.operations !== undefined) existing.operations.push(...edit.operations)
      else edits.push(edit)
    }
  }
  edits.sort((left, right) => {
    const kinds = ['diagnosis-set', 'investigation-batch', 'prescription-sheet', 'medication-conclusion']
    const investigations = ['laboratory', 'examination', 'imaging', 'pathology']
    return kinds.indexOf(left.groupKind) - kinds.indexOf(right.groupKind) || investigations.indexOf(left.investigationKind ?? '') - investigations.indexOf(right.investigationKind ?? '')
  })
  return { itemCount, matchedKeys, migratableKeys, edits }
}

export function clearOutpatientLegacyDrafts(keys: readonly string[], storage?: Pick<Storage, 'removeItem'> | undefined): void {
  const target = storage ?? (typeof sessionStorage === 'undefined' ? undefined : sessionStorage)
  for (const key of keys) {
    try { target?.removeItem(key) } catch { /* 保留未能清除的原稿，后续扫描继续显示。 */ }
  }
}

export interface LegacyDraftMigrationBannerProps {
  readonly caseId: string
  readonly encounterId?: string | undefined
  readonly changeset: ClinicalChangesetView | null
  readonly locale: WorkspaceLocale
  readonly disabled?: boolean | undefined
  readonly onMigrate: (edits: readonly EditGroupInput[]) => Promise<unknown>
  readonly className?: string | undefined
}

export function LegacyDraftMigrationBanner({ caseId, encounterId, changeset, locale, disabled = false, onMigrate, className }: LegacyDraftMigrationBannerProps): React.JSX.Element | null {
  const zh = locale === 'zh-CN'
  const [detected, setDetected] = useState(() => detectOutpatientLegacyDrafts({ caseId, encounterId }))
  const [migrating, setMigrating] = useState(false)
  const [errorMessage, setErrorMessage] = useState<string | null>(null)
  useEffect(() => { setDetected(detectOutpatientLegacyDrafts({ caseId, encounterId })); setErrorMessage(null) }, [caseId, encounterId])
  if (detected.itemCount === 0) return null
  const preservedMessage = zh ? '有未完成或无法迁入的内容，原稿已保留。请核对补录后再丢弃原稿。' : 'Incomplete drafts were preserved. Review and re-enter their contents before discarding.'
  const migrate = async () => {
    setMigrating(true); setErrorMessage(null)
    try {
      if (detected.edits.length === 0) { setErrorMessage(preservedMessage); return }
      const prepared: EditGroupInput[] = []
      if (detected.edits.some(edit => edit.groupKind === 'prescription-sheet') && findOpenDraftGroup(changeset, 'medication-conclusion') !== undefined) prepared.push({ groupKind: 'medication-conclusion', action: 'discard-group' })
      if (detected.edits.some(edit => edit.groupKind === 'medication-conclusion') && findOpenDraftGroup(changeset, 'prescription-sheet') !== undefined) prepared.push({ groupKind: 'prescription-sheet', action: 'discard-group' })
      await onMigrate([...prepared, ...detected.edits])
      clearOutpatientLegacyDrafts(detected.migratableKeys)
      const remaining = detectOutpatientLegacyDrafts({ caseId, encounterId })
      setDetected(remaining)
      if (remaining.itemCount > 0) setErrorMessage(preservedMessage)
    } catch (error) {
      setErrorMessage(error instanceof ApiClientError && error.code.startsWith('CHANGESET_') ? error.message : getWorkspaceErrorMessage(error instanceof Error ? error : new Error('Migration failed'), getWorkspaceMessages(locale)))
    } finally { setMigrating(false) }
  }
  return <div data-legacy-draft-migration-banner="true" className={cn('flex flex-col gap-2 rounded-lg border border-info/40 bg-info/10 px-3 py-2 text-sm', className)}>
    <div className="flex flex-wrap items-center justify-between gap-2">
      <div className="flex items-center gap-2 text-foreground"><ArchiveRestoreIcon className="size-4 shrink-0 text-info" aria-hidden="true" /><span className="font-medium">{zh ? `发现未提交的本地草稿（${detected.itemCount} 项）` : `Unsubmitted local drafts found (${detected.itemCount})`}</span></div>
      <div className="flex items-center gap-2">
        <Button agentResponsibility type="button" size="sm" disabled={disabled || migrating} onClick={() => { void migrate() }}>{migrating ? (zh ? '迁入中…' : 'Migrating…') : (zh ? '迁入' : 'Migrate')}</Button>
        <Button agentResponsibility type="button" size="sm" variant="outline" disabled={disabled || migrating} onClick={() => { clearOutpatientLegacyDrafts(detected.matchedKeys); setDetected(detectOutpatientLegacyDrafts({ caseId, encounterId })); setErrorMessage(null) }}><Trash2Icon className="mr-1 size-3.5" aria-hidden="true" />{zh ? '丢弃' : 'Discard'}</Button>
      </div>
    </div>
    {errorMessage === null ? null : <Alert variant="destructive" className="py-1.5"><AlertDescription className="text-xs">{errorMessage}</AlertDescription></Alert>}
  </div>
}
