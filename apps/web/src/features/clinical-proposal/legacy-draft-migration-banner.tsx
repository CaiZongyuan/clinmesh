import type {
  ClinicalChangesetInvestigationKind,
  ClinicalChangesetView,
  ClinicianFieldEditOperation,
  EditGroupInput,
} from '@clinmesh/contracts/clinical-proposal'
import { medicationRouteSchema } from '@clinmesh/contracts/medication-safety'
import { Alert, AlertDescription } from '@clinmesh/ui/components/alert'
import { Button } from '@clinmesh/ui/components/button'
import { cn } from '@clinmesh/ui/lib/utils'
import { ArchiveRestoreIcon, Trash2Icon } from 'lucide-react'
import { useEffect, useState } from 'react'
import { ApiClientError } from '../../shell/api-client.ts'
import { getWorkspaceErrorMessage } from '../../shell/workspace-error.ts'
import { getWorkspaceMessages, type WorkspaceLocale } from '../../shell/workspace-i18n.ts'

function formatMigrationError(error: unknown, locale: WorkspaceLocale): string {
  if (error instanceof ApiClientError && error.code.startsWith('CHANGESET_') && locale === 'zh-CN' && error.message.trim().length > 0) {
    return error.message
  }
  const messages = getWorkspaceMessages(locale)
  return error instanceof Error
    ? getWorkspaceErrorMessage(error, messages)
    : messages.serviceErrorDescription
}
import { findOpenDraftGroup } from './merge-layer.ts'

const LEGACY_STORAGE_PREFIX = 'clinmesh.outpatient-investigation.'

export interface LegacyOutpatientDraftDetection {
  readonly itemCount: number
  readonly matchedKeys: readonly string[]
  readonly edits: readonly EditGroupInput[]
}

function safeJsonParse(raw: string | null): unknown {
  if (raw === null || raw.trim().length === 0) return null
  try {
    return JSON.parse(raw) as unknown
  } catch {
    return null
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

function toPositiveInt(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined
  const rounded = Math.round(value)
  return rounded > 0 ? rounded : undefined
}

function toSafeRowId(prefix: string, seed: string, index: number): string {
  const cleaned = seed.replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^_+|_+$/g, '')
  const candidate = `${prefix}-${cleaned || String(index + 1)}`.slice(0, 64)
  return /^[A-Za-z0-9._-]{1,64}$/.test(candidate) ? candidate : `${prefix}-${index + 1}`
}

function scopeMatchesCaseEncounter(
  scopeJson: string,
  caseId: string,
  encounterId: string | undefined,
): { readonly matched: boolean; readonly kind?: string } {
  const parsed = safeJsonParse(scopeJson)
  if (!Array.isArray(parsed) || parsed.length < 4) return { matched: false }
  const storedCaseId = parsed[1]
  const storedEncounterId = parsed[2]
  const storedKind = parsed[3]
  if (storedCaseId !== caseId) return { matched: false }
  if (encounterId !== undefined && storedEncounterId !== undefined && storedEncounterId !== null && storedEncounterId !== encounterId) {
    return { matched: false }
  }
  return {
    matched: true,
    ...(typeof storedKind === 'string' ? { kind: storedKind } : {}),
  }
}

function examScopeMatchesCaseEncounter(
  scopeJson: string,
  caseId: string,
  encounterId: string | undefined,
): boolean {
  const parsed = safeJsonParse(scopeJson)
  if (!Array.isArray(parsed) || parsed.length < 2) return false
  if (parsed[0] !== caseId) return false
  if (encounterId !== undefined && parsed[1] !== encounterId) return false
  return true
}

/**
 * 只读扫描当前病例在门诊 5 个旧浏览器私稿模块中的遗留草稿，并映射为待签批变更编辑指令：
 * 1. `diagnosis:v1` / `diagnosis-composer:v2`
 * 2. `prescription:v1` / `prescription-composer:v1`
 * 3. `manual`（检验／放射／病理手工草稿）
 * 4. `examination-form`（功能检查表单草稿）
 * 5. `preferences`（准备项编辑缓存）
 */
export function detectOutpatientLegacyDrafts(input: {
  readonly caseId: string
  readonly encounterId?: string | undefined
  readonly storage?: Pick<Storage, 'length' | 'key' | 'getItem'> | undefined
}): LegacyOutpatientDraftDetection {
  const storage = input.storage ?? (typeof sessionStorage !== 'undefined' ? sessionStorage : undefined)
  if (storage === undefined || input.caseId.trim().length === 0) {
    return { itemCount: 0, matchedKeys: [], edits: [] }
  }

  const matchedKeys = new Set<string>()
  const diagnosisByCatalog = new Map<string, { catalogItemId: string; role: 'primary' | 'secondary'; note?: string }>()
  const prescriptionByCatalog = new Map<string, {
    catalogItemId: string
    doseText: string
    frequencyCode: string
    routeCode: string
    quantity: number
    courseDays?: number
    instructions?: string
  }>()
  let wantsNoMedication = false

  const labByCatalog = new Map<string, { catalogItemId: string; indicationCode: string }>()
  const examByService = new Map<string, { serviceId: string; indication: string }>()
  const imagingByService = new Map<string, { serviceId: string; indication: string }>()
  const pathologyByService = new Map<string, { serviceId: string; purpose: string; sourceProcedureReference: string }>()

  const addDiagnosis = (raw: unknown) => {
    if (!isRecord(raw)) return
    const catalogItemId = nonEmptyString(raw.catalogItemId)
    if (catalogItemId === undefined) return
    const role = raw.role === 'primary' ? 'primary' : 'secondary'
    const note = nonEmptyString(raw.note)
    diagnosisByCatalog.set(catalogItemId, {
      catalogItemId,
      role,
      ...(note === undefined ? {} : { note: note.slice(0, 500) }),
    })
  }

  const addPrescription = (raw: unknown) => {
    if (!isRecord(raw)) return
    const fields = isRecord(raw.fields) ? raw.fields : raw
    const catalogItemId = nonEmptyString(raw.catalogItemId)
    const doseText = nonEmptyString(fields.doseText)
    const frequencyCode = nonEmptyString(fields.frequencyCode)
    const routeParsed = medicationRouteSchema.safeParse(nonEmptyString(fields.routeCode) ?? 'PO')
    const quantity = toPositiveInt(fields.quantity) ?? 1
    const courseDays = toPositiveInt(fields.courseDays)
    const instructions = nonEmptyString(fields.instructions)
    if (catalogItemId === undefined || doseText === undefined || frequencyCode === undefined || !routeParsed.success) {
      return
    }
    prescriptionByCatalog.set(catalogItemId, {
      catalogItemId,
      doseText: doseText.slice(0, 120),
      frequencyCode: frequencyCode.slice(0, 64),
      routeCode: routeParsed.data,
      quantity,
      ...(courseDays !== undefined && courseDays <= 90 ? { courseDays } : {}),
      ...(instructions === undefined ? {} : { instructions: instructions.slice(0, 500) }),
    })
  }

  const addInvestigationValue = (raw: unknown, fallbackKind?: string) => {
    if (!isRecord(raw)) return
    const kind = nonEmptyString(raw.kind) ?? fallbackKind
    if (kind === 'laboratory') {
      const catalogItemId = nonEmptyString(raw.catalogItemId)
      const indicationCode = nonEmptyString(raw.indicationCode)
      if (catalogItemId !== undefined && indicationCode !== undefined) {
        labByCatalog.set(catalogItemId, { catalogItemId, indicationCode })
      }
      return
    }
    if (kind === 'examination') {
      const serviceId = nonEmptyString(raw.serviceId)
      const indication = nonEmptyString(raw.indication)
      if (serviceId !== undefined && indication !== undefined) {
        examByService.set(serviceId, { serviceId, indication: indication.slice(0, 500) })
      }
      return
    }
    if (kind === 'imaging') {
      const serviceId = nonEmptyString(raw.serviceId)
      const indication = nonEmptyString(raw.indication)
      if (serviceId !== undefined && indication !== undefined) {
        imagingByService.set(serviceId, { serviceId, indication: indication.slice(0, 500) })
      }
      return
    }
    if (kind === 'pathology') {
      const serviceId = nonEmptyString(raw.serviceId)
      const purpose = nonEmptyString(raw.purpose)
      const sourceProcedureReference = nonEmptyString(raw.sourceProcedureReference)
      if (serviceId !== undefined && purpose !== undefined && sourceProcedureReference !== undefined) {
        pathologyByService.set(serviceId, {
          serviceId,
          purpose: purpose.slice(0, 500),
          sourceProcedureReference: sourceProcedureReference.slice(0, 200),
        })
      }
    }
  }

  let keyCount = 0
  try {
    keyCount = storage.length
  } catch {
    return { itemCount: 0, matchedKeys: [], edits: [] }
  }

  for (let index = 0; index < keyCount; index += 1) {
    let key: string | null = null
    try {
      key = storage.key(index)
    } catch {
      continue
    }
    if (key === null || !key.startsWith(LEGACY_STORAGE_PREFIX)) continue
    const suffix = key.slice(LEGACY_STORAGE_PREFIX.length)

    let raw: string | null = null
    try {
      raw = storage.getItem(key)
    } catch {
      continue
    }
    const parsed = safeJsonParse(raw)
    if (parsed === null) continue

    if (suffix.startsWith('diagnosis:v1:')) {
      const scope = scopeMatchesCaseEncounter(suffix.slice('diagnosis:v1:'.length), input.caseId, input.encounterId)
      if (!scope.matched || !isRecord(parsed)) continue
      const entries = Array.isArray(parsed.entries) ? parsed.entries : []
      if (entries.length > 0 && parsed.dirty !== false) {
        matchedKeys.add(key)
        for (const entry of entries) addDiagnosis(entry)
      }
      continue
    }

    if (suffix.startsWith('diagnosis-composer:v2:')) {
      const scope = scopeMatchesCaseEncounter(suffix.slice('diagnosis-composer:v2:'.length), input.caseId, input.encounterId)
      if (!scope.matched || !isRecord(parsed)) continue
      let found = false
      if (isRecord(parsed.adding)) {
        addDiagnosis(parsed.adding)
        found = true
      }
      if (isRecord(parsed.editors)) {
        for (const editor of Object.values(parsed.editors)) {
          if (isRecord(editor)) {
            addDiagnosis(editor)
            found = true
          }
        }
      }
      if (found) matchedKeys.add(key)
      continue
    }

    if (suffix.startsWith('prescription:v1:')) {
      const scope = scopeMatchesCaseEncounter(suffix.slice('prescription:v1:'.length), input.caseId, input.encounterId)
      if (!scope.matched || !isRecord(parsed)) continue
      const items = Array.isArray(parsed.items) ? parsed.items : []
      if (items.length > 0 && parsed.dirty !== false) {
        matchedKeys.add(key)
        for (const item of items) addPrescription(item)
      } else if (parsed.mode === 'no-medication' && parsed.dirty === true) {
        matchedKeys.add(key)
        wantsNoMedication = true
      }
      continue
    }

    if (suffix.startsWith('prescription-composer:v1:')) {
      const scope = scopeMatchesCaseEncounter(suffix.slice('prescription-composer:v1:'.length), input.caseId, input.encounterId)
      if (!scope.matched || !isRecord(parsed)) continue
      let found = false
      if ('version' in parsed) {
        if (isRecord(parsed.adding)) {
          addPrescription(parsed.adding)
          found = true
        }
        if (isRecord(parsed.editors)) {
          for (const editor of Object.values(parsed.editors)) {
            if (isRecord(editor)) {
              addPrescription(editor)
              found = true
            }
          }
        }
      } else {
        addPrescription(parsed)
        found = true
      }
      if (found) matchedKeys.add(key)
      continue
    }

    if (suffix.startsWith('manual:')) {
      const scope = scopeMatchesCaseEncounter(suffix.slice('manual:'.length), input.caseId, input.encounterId)
      if (!scope.matched || !isRecord(parsed)) continue
      const rows = Array.isArray(parsed.rows) ? parsed.rows : []
      if (rows.length > 0) {
        matchedKeys.add(key)
        for (const row of rows) {
          if (isRecord(row) && isRecord(row.value)) {
            addInvestigationValue(row.value, scope.kind)
          }
        }
      }
      continue
    }

    if (suffix.startsWith('examination-form:')) {
      if (!examScopeMatchesCaseEncounter(suffix.slice('examination-form:'.length), input.caseId, input.encounterId)) {
        continue
      }
      if (isRecord(parsed)) {
        const before = examByService.size
        addInvestigationValue(parsed, 'examination')
        if (examByService.size > before) {
          matchedKeys.add(key)
        }
      }
      continue
    }

    if (suffix.startsWith('preferences:')) {
      const scope = scopeMatchesCaseEncounter(suffix.slice('preferences:'.length), input.caseId, input.encounterId)
      if (!scope.matched || !isRecord(parsed) || !isRecord(parsed.edits)) continue
      let found = false
      for (const editEntry of Object.values(parsed.edits)) {
        if (!isRecord(editEntry) || !isRecord(editEntry.selection)) continue
        const sel = editEntry.selection
        const kind = nonEmptyString(sel.kind) ?? scope.kind
        if (kind === 'diagnosis') {
          addDiagnosis(sel)
          found = true
        } else if (kind === 'prescription') {
          addPrescription(sel)
          found = true
        } else if (kind === 'laboratory' || kind === 'examination' || kind === 'imaging' || kind === 'pathology') {
          addInvestigationValue(sel, kind)
          found = true
        }
      }
      if (found) matchedKeys.add(key)
    }
  }

  const edits: EditGroupInput[] = []
  let itemCount = 0

  if (diagnosisByCatalog.size > 0) {
    const items = [...diagnosisByCatalog.values()]
    let hasPrimary = false
    const operations: ClinicianFieldEditOperation[] = items.map((item, index) => {
      let role = item.role
      if (role === 'primary') {
        if (hasPrimary) role = 'secondary'
        else hasPrimary = true
      }
      const rowId = toSafeRowId('legacy-dx', item.catalogItemId, index)
      return {
        kind: 'upsert-row',
        fieldPath: 'diagnosis.items',
        rowId,
        value: {
          rowId,
          catalogItemId: item.catalogItemId,
          role,
          ...(item.note === undefined ? {} : { note: item.note }),
        },
      }
    })
    edits.push({ groupKind: 'diagnosis-set', action: 'patch', operations })
    itemCount += items.length
  }

  const pushInvestigationEdits = (
    investigationKind: ClinicalChangesetInvestigationKind,
    rows: readonly Record<string, unknown>[],
  ) => {
    if (rows.length === 0) return
    const operations: ClinicianFieldEditOperation[] = rows.map((row, index) => {
      const seed = nonEmptyString(row.catalogItemId) ?? nonEmptyString(row.serviceId) ?? String(index + 1)
      const rowId = toSafeRowId(`legacy-${investigationKind}`, seed, index)
      return {
        kind: 'upsert-row',
        fieldPath: 'investigation.items',
        rowId,
        value: {
          rowId,
          ...row,
        },
      }
    })
    edits.push({
      groupKind: 'investigation-batch',
      investigationKind,
      action: 'patch',
      operations,
    })
    itemCount += rows.length
  }

  pushInvestigationEdits('laboratory', [...labByCatalog.values()])
  pushInvestigationEdits('examination', [...examByService.values()])
  pushInvestigationEdits('imaging', [...imagingByService.values()])
  pushInvestigationEdits('pathology', [...pathologyByService.values()])

  if (prescriptionByCatalog.size > 0) {
    const items = [...prescriptionByCatalog.values()]
    const operations: ClinicianFieldEditOperation[] = items.map((item, index) => {
      const rowId = toSafeRowId('legacy-rx', item.catalogItemId, index)
      return {
        kind: 'upsert-row',
        fieldPath: 'prescription.items',
        rowId,
        value: {
          rowId,
          catalogItemId: item.catalogItemId,
          doseText: item.doseText,
          frequencyCode: item.frequencyCode,
          routeCode: item.routeCode,
          quantity: item.quantity,
          ...(item.courseDays === undefined ? {} : { courseDays: item.courseDays }),
          ...(item.instructions === undefined ? {} : { instructions: item.instructions }),
        },
      }
    })
    edits.push({ groupKind: 'prescription-sheet', action: 'patch', operations })
    itemCount += items.length
  } else if (wantsNoMedication) {
    edits.push({
      groupKind: 'medication-conclusion',
      action: 'patch',
      operations: [
        {
          kind: 'set',
          fieldPath: 'medicationConclusion.decision',
          value: 'no-medication',
        },
      ],
    })
    itemCount += 1
  }

  return {
    itemCount,
    matchedKeys: [...matchedKeys],
    edits,
  }
}

export function clearOutpatientLegacyDrafts(
  keys: readonly string[],
  storage?: Pick<Storage, 'removeItem'> | undefined,
): void {
  const target = storage ?? (typeof sessionStorage !== 'undefined' ? sessionStorage : undefined)
  if (target === undefined) return
  for (const key of keys) {
    try {
      target.removeItem(key)
    } catch {
      // 存储不可用时忽略单个键移除异常
    }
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

/**
 * 门诊 5 个旧浏览器私稿模块的一次性只读迁入横幅（B6）：
 * - 每个病例最多显示一条“发现未提交的本地草稿（N 项）”；
 * - 附“迁入”与“丢弃”（丢弃不二次确认）；
 * - 无旧私稿或处理完毕后返回 `null`，不占界面空间。
 */
export function LegacyDraftMigrationBanner({
  caseId,
  encounterId,
  changeset,
  locale,
  disabled = false,
  onMigrate,
  className,
}: LegacyDraftMigrationBannerProps): React.JSX.Element | null {
  const zh = locale === 'zh-CN'
  const [detected, setDetected] = useState<LegacyOutpatientDraftDetection>(() => (
    detectOutpatientLegacyDrafts({ caseId, encounterId })
  ))
  const [migrating, setMigrating] = useState(false)
  const [errorMessage, setErrorMessage] = useState<string | null>(null)

  useEffect(() => {
    setDetected(detectOutpatientLegacyDrafts({ caseId, encounterId }))
    setErrorMessage(null)
  }, [caseId, encounterId])

  if (detected.itemCount === 0) {
    return null
  }

  const handleMigrate = async () => {
    setMigrating(true)
    setErrorMessage(null)
    try {
      const preparedEdits: EditGroupInput[] = []
      const migratesPrescription = detected.edits.some(edit => edit.groupKind === 'prescription-sheet')
      const migratesNoMedication = detected.edits.some(edit => edit.groupKind === 'medication-conclusion')

      // 处方与无需用药共用 medication 槽位：迁入前先丢弃冲突的旧草稿组
      if (migratesPrescription && findOpenDraftGroup(changeset, 'medication-conclusion') !== undefined) {
        preparedEdits.push({ groupKind: 'medication-conclusion', action: 'discard-group' })
      } else if (migratesNoMedication && findOpenDraftGroup(changeset, 'prescription-sheet') !== undefined) {
        preparedEdits.push({ groupKind: 'prescription-sheet', action: 'discard-group' })
      }
      preparedEdits.push(...detected.edits)

      await onMigrate(preparedEdits)
      clearOutpatientLegacyDrafts(detected.matchedKeys)
      setDetected({ itemCount: 0, matchedKeys: [], edits: [] })
    } catch (error) {
      setErrorMessage(formatMigrationError(error, locale))
    } finally {
      setMigrating(false)
    }
  }

  const handleDiscard = () => {
    // B6：丢弃不二次确认，立即清除旧私稿键并收起横幅
    clearOutpatientLegacyDrafts(detected.matchedKeys)
    setDetected({ itemCount: 0, matchedKeys: [], edits: [] })
    setErrorMessage(null)
  }

  return (
    <div
      data-legacy-draft-migration-banner="true"
      className={cn(
        'flex flex-col gap-2 rounded-lg border border-info/40 bg-info/10 px-3 py-2 text-sm',
        className,
      )}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2 text-foreground">
          <ArchiveRestoreIcon className="size-4 shrink-0 text-info" aria-hidden="true" />
          <span className="font-medium">
            {zh
              ? `发现未提交的本地草稿（${detected.itemCount} 项）`
              : `Unsubmitted local drafts found (${detected.itemCount})`}
          </span>
        </div>
        <div className="flex items-center gap-2">
          <Button
            type="button"
            size="sm"
            variant="default"
            disabled={disabled || migrating}
            onClick={() => { void handleMigrate() }}
          >
            {migrating
              ? (zh ? '迁入中…' : 'Migrating…')
              : (zh ? '迁入' : 'Migrate')}
          </Button>
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={disabled || migrating}
            onClick={handleDiscard}
          >
            <Trash2Icon className="mr-1 size-3.5" aria-hidden="true" />
            {zh ? '丢弃' : 'Discard'}
          </Button>
        </div>
      </div>

      {errorMessage !== null ? (
        <Alert variant="destructive" className="py-1.5">
          <AlertDescription className="text-xs">{errorMessage}</AlertDescription>
        </Alert>
      ) : null}
    </div>
  )
}
