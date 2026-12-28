import {
  clinicalNoteGroupPayloadSchema,
  diagnosisSetGroupPayloadSchema,
  investigationBatchGroupPayloadSchema,
  prescriptionSheetGroupPayloadSchema,
  type ChangesetSignPreviewGroupResult,
  type ChangesetSignPreviewIssue,
  type ClinicalChangesetGroupKind,
  type ClinicalChangesetGroupView,
  type ClinicalChangesetInvestigationKind,
  type ClinicalChangesetSignPreviewResult,
  type PrescriptionSplitPreview,
} from '@clinmesh/contracts/clinical-proposal'
import type { WorkspaceLocale } from '../../shell/workspace-i18n.ts'
import { mapGroupKindToOutpatientSection, type OutpatientChangesetSection } from './merge-layer.ts'
import { noteFields } from './sign-facts.ts'

export interface OutpatientPrerequisiteStatus {
  readonly clinicalNoteSigned: boolean
  readonly primaryDiagnosisConfirmed: boolean
}

export interface OutpatientPrerequisiteContext {
  readonly outpatient: boolean
  readonly signableGroups: readonly ClinicalChangesetGroupView[]
  readonly prerequisites?: OutpatientPrerequisiteStatus | undefined
  readonly hasPriorNote?: boolean | undefined
}

export interface OutpatientPrerequisiteCheckResult {
  readonly ok: boolean
  readonly missingNote: boolean
  readonly missingDiagnosis: boolean
}

export interface SafeSkipSubsetResult {
  readonly blockedGroupIds: readonly string[]
  readonly blockedPrereqGroupIds: readonly string[]
  readonly safeGroupIds: readonly string[]
  readonly droppedForPrerequisiteIds: readonly string[]
}

export interface CorrectionNavigationTarget {
  readonly section: OutpatientChangesetSection
  readonly investigationKind?: ClinicalChangesetInvestigationKind | undefined
  readonly fieldPath?: string | undefined
  readonly primaryDiagnosis?: boolean | undefined
  readonly groupId: string
  readonly groupKind: ClinicalChangesetGroupKind
}

export function isOutpatientOrderGroupKind(groupKind: ClinicalChangesetGroupKind): boolean {
  return groupKind === 'investigation-batch'
    || groupKind === 'prescription-sheet'
    || groupKind === 'medication-conclusion'
}

export function isOutpatientPrerequisiteGroupKind(groupKind: ClinicalChangesetGroupKind): boolean {
  return groupKind === 'clinical-note' || groupKind === 'diagnosis-set'
}

export function groupHasHardBlock(group: ChangesetSignPreviewGroupResult | undefined): boolean {
  if (group === undefined) return false
  return group.status === 'blocked' || group.issues.some(issue => issue.severity === 'hard-block')
}

export function groupHasWarning(group: ChangesetSignPreviewGroupResult | undefined): boolean {
  if (group === undefined || groupHasHardBlock(group)) return false
  return group.status === 'warning' || group.issues.some(issue => issue.severity === 'warning')
}

export function checkOutpatientPrerequisites(
  context: OutpatientPrerequisiteContext,
  selectedGroups: readonly ClinicalChangesetGroupView[],
  options: { readonly inferUnsignedFromSignableDrafts: boolean },
): OutpatientPrerequisiteCheckResult {
  if (!context.outpatient) {
    return { ok: true, missingNote: false, missingDiagnosis: false }
  }
  const hasOrderGroup = selectedGroups.some(group => isOutpatientOrderGroupKind(group.groupKind))
  if (!hasOrderGroup) {
    return { ok: true, missingNote: false, missingDiagnosis: false }
  }

  if (context.prerequisites !== undefined) {
    const noteSatisfied = context.prerequisites.clinicalNoteSigned
      || selectedGroups.some(group => group.groupKind === 'clinical-note')
    const diagnosisSatisfied = context.prerequisites.primaryDiagnosisConfirmed
      || selectedGroups.some(group => group.groupKind === 'diagnosis-set')
    return {
      ok: noteSatisfied && diagnosisSatisfied,
      missingNote: !noteSatisfied,
      missingDiagnosis: !diagnosisSatisfied,
    }
  }

  if (!options.inferUnsignedFromSignableDrafts) {
    return { ok: true, missingNote: false, missingDiagnosis: false }
  }

  const noteSigned = context.hasPriorNote === true
    || !context.signableGroups.some(group => group.groupKind === 'clinical-note')
  const diagnosisConfirmed = !context.signableGroups.some(group => group.groupKind === 'diagnosis-set')
  const noteSatisfied = noteSigned
    || selectedGroups.some(group => group.groupKind === 'clinical-note')
  const diagnosisSatisfied = diagnosisConfirmed
    || selectedGroups.some(group => group.groupKind === 'diagnosis-set')
  return {
    ok: noteSatisfied && diagnosisSatisfied,
    missingNote: !noteSatisfied,
    missingDiagnosis: !diagnosisSatisfied,
  }
}

export function computeSafeSubsetAfterSkippingBlocked(
  context: OutpatientPrerequisiteContext,
  preview: ClinicalChangesetSignPreviewResult,
): SafeSkipSubsetResult {
  const blockedGroups = preview.groups.filter(group => groupHasHardBlock(group))
  const blockedSet = new Set(blockedGroups.map(group => group.groupId))
  const blockedPrereqGroupIds = blockedGroups
    .filter(group => isOutpatientPrerequisiteGroupKind(group.groupKind))
    .map(group => group.groupId)

  const groupById = new Map(context.signableGroups.map(group => [group.groupId, group]))
  let remainingIds = preview.selectedGroupIds.filter(id => !blockedSet.has(id) && groupById.has(id))
  const droppedForPrerequisiteIds: string[] = []

  if (context.outpatient && remainingIds.length > 0) {
    const remainingGroups = remainingIds
      .map(id => groupById.get(id))
      .filter((group): group is ClinicalChangesetGroupView => group !== undefined)
    const prereq = checkOutpatientPrerequisites(context, remainingGroups, {
      inferUnsignedFromSignableDrafts: true,
    })
    if (!prereq.ok) {
      remainingIds = remainingIds.filter((id) => {
        const group = groupById.get(id)
        if (group !== undefined && isOutpatientOrderGroupKind(group.groupKind)) {
          droppedForPrerequisiteIds.push(id)
          return false
        }
        return true
      })
    }
  }

  return {
    blockedGroupIds: blockedGroups.map(group => group.groupId),
    blockedPrereqGroupIds,
    safeGroupIds: remainingIds,
    droppedForPrerequisiteIds,
  }
}

export function resolveModalScopeToggle(
  context: OutpatientPrerequisiteContext,
  input: {
    readonly groupId: string
    readonly checked: boolean
    readonly currentUnselectedIds: ReadonlySet<string>
  },
): {
  readonly nextUnselectedIds: Set<string>
  readonly nextSelectedIds: string[]
  readonly syncNotice: 'auto-added-prerequisites' | 'auto-removed-dependents' | null
} {
  const nextUnselected = new Set(input.currentUnselectedIds)
  if (input.checked) {
    nextUnselected.delete(input.groupId)
  } else {
    nextUnselected.add(input.groupId)
  }

  let selectedGroups = context.signableGroups.filter(group => !nextUnselected.has(group.groupId))
  let syncNotice: 'auto-added-prerequisites' | 'auto-removed-dependents' | null = null

  if (context.outpatient && selectedGroups.length > 0) {
    const prereq = checkOutpatientPrerequisites(context, selectedGroups, {
      inferUnsignedFromSignableDrafts: true,
    })
    if (!prereq.ok) {
      const toggledGroup = context.signableGroups.find(group => group.groupId === input.groupId)
      const noteGroup = context.signableGroups.find(group => group.groupKind === 'clinical-note')
      const dxGroup = context.signableGroups.find(group => group.groupKind === 'diagnosis-set')
      const canAutoAddNote = !prereq.missingNote || noteGroup !== undefined
      const canAutoAddDx = !prereq.missingDiagnosis || dxGroup !== undefined

      if (input.checked && toggledGroup !== undefined && isOutpatientOrderGroupKind(toggledGroup.groupKind) && canAutoAddNote && canAutoAddDx) {
        if (prereq.missingNote && noteGroup !== undefined) nextUnselected.delete(noteGroup.groupId)
        if (prereq.missingDiagnosis && dxGroup !== undefined) nextUnselected.delete(dxGroup.groupId)
        syncNotice = 'auto-added-prerequisites'
      } else {
        for (const group of selectedGroups) {
          if (isOutpatientOrderGroupKind(group.groupKind)) {
            nextUnselected.add(group.groupId)
          }
        }
        syncNotice = 'auto-removed-dependents'
      }
      selectedGroups = context.signableGroups.filter(group => !nextUnselected.has(group.groupId))
    }
  }

  return {
    nextUnselectedIds: nextUnselected,
    nextSelectedIds: selectedGroups.map(group => group.groupId),
    syncNotice,
  }
}

export function formatPrescriptionSplitSummary(
  split: PrescriptionSplitPreview,
  locale: WorkspaceLocale,
): string {
  const zh = locale === 'zh-CN'
  const localBuckets = split.buckets.filter(bucket => bucket.category === 'western-or-patent')
  const externalBuckets = split.buckets.filter(bucket => bucket.category === 'external')

  if (split.prescriptionCount === 1) {
    const only = split.buckets[0]!
    if (zh) {
      return only.category === 'external'
        ? `共 ${split.totalItemCount} 味药 → 1 张外延处方`
        : `共 ${split.totalItemCount} 味药 → 1 张本院处方`
    }
    return only.category === 'external'
      ? `${split.totalItemCount} med(s) → 1 external Rx`
      : `${split.totalItemCount} med(s) → 1 hospital Rx`
  }

  const parts: string[] = []
  if (localBuckets.length > 0) {
    const counts = localBuckets.map(bucket => bucket.itemCount).join('+')
    parts.push(
      zh
        ? `本院 ${localBuckets.length} 张（${counts}）`
        : `${localBuckets.length} hospital (${counts})`,
    )
  }
  if (externalBuckets.length > 0) {
    const counts = externalBuckets.map(bucket => bucket.itemCount).join('+')
    parts.push(
      zh
        ? `外延 ${externalBuckets.length} 张（${counts}）`
        : `${externalBuckets.length} external (${counts})`,
    )
  }
  return zh
    ? `共 ${split.totalItemCount} 味药 → 自动拆为 ${split.prescriptionCount} 张处方：${parts.join('、')}`
    : `${split.totalItemCount} meds → auto-split into ${split.prescriptionCount} Rx: ${parts.join(', ')}`
}

export function formatPrescriptionSplitBreakdown(
  split: PrescriptionSplitPreview,
  locale: WorkspaceLocale,
): string {
  const zh = locale === 'zh-CN'
  const localBuckets = split.buckets.filter(bucket => bucket.category === 'western-or-patent')
  const externalBuckets = split.buckets.filter(bucket => bucket.category === 'external')
  const parts: string[] = []
  if (localBuckets.length > 0) {
    parts.push(
      zh
        ? `本院 ${localBuckets.length} 张（${localBuckets.map(bucket => bucket.itemCount).join('+')}）`
        : `${localBuckets.length} hospital (${localBuckets.map(bucket => bucket.itemCount).join('+')})`,
    )
  }
  if (externalBuckets.length > 0) {
    parts.push(
      zh
        ? `外延 ${externalBuckets.length} 张（${externalBuckets.map(bucket => bucket.itemCount).join('+')}）`
        : `${externalBuckets.length} external (${externalBuckets.map(bucket => bucket.itemCount).join('+')})`,
    )
  }
  return parts.join(zh ? '、' : ', ')
}

export function formatGroupItemSummary(
  group: ClinicalChangesetGroupView,
  locale: WorkspaceLocale,
  previewGroup?: ChangesetSignPreviewGroupResult | undefined,
): string | null {
  const zh = locale === 'zh-CN'
  switch (group.groupKind) {
    case 'clinical-note': {
      const note = clinicalNoteGroupPayloadSchema.safeParse(group.payload).data
      if (note === undefined) return null
      const scalarCount = noteFields.reduce((count, [key]) => {
        const value = note[key]
        return typeof value === 'string' && value.trim().length > 0 ? count + 1 : count
      }, 0)
      const total = scalarCount + (note.physicalExamMeasurements?.length ?? 0)
      if (total === 0) return null
      return zh ? `${total} 项字段` : `${total} fields`
    }
    case 'diagnosis-set': {
      const count = diagnosisSetGroupPayloadSchema.safeParse(group.payload).data?.items.length ?? 0
      return count > 0 ? (zh ? `${count} 项` : `${count} items`) : null
    }
    case 'investigation-batch': {
      const count = investigationBatchGroupPayloadSchema.safeParse(group.payload).data?.items.length ?? 0
      return count > 0 ? (zh ? `${count} 项` : `${count} items`) : null
    }
    case 'prescription-sheet': {
      const count = prescriptionSheetGroupPayloadSchema.safeParse(group.payload).data?.items.length ?? 0
      if (count <= 0) return null
      const splitCount = previewGroup?.prescriptionSplit?.prescriptionCount
      if (splitCount !== undefined && splitCount > 1) {
        return zh ? `${count} 种药 → 拆 ${splitCount} 张` : `${count} meds → ${splitCount} Rx`
      }
      return zh ? `${count} 种药` : `${count} meds`
    }
    case 'medication-conclusion':
      return zh ? '无需用药' : 'No medication'
    default:
      return null
  }
}

const ROW_FIELD_PREFIX: Partial<Record<ClinicalChangesetGroupKind, string>> = {
  'diagnosis-set': 'diagnosis.items',
  'investigation-batch': 'investigation.items',
  'prescription-sheet': 'prescription.items',
}

function pickPrimaryIssue(issues: readonly ChangesetSignPreviewIssue[]): ChangesetSignPreviewIssue | undefined {
  return issues.find(issue => issue.severity === 'hard-block') ?? issues[0]
}

function extractIssueRowId(issue: ChangesetSignPreviewIssue | undefined): string | undefined {
  if (issue === undefined) return undefined
  if (typeof issue.rowId === 'string' && issue.rowId.trim().length > 0) return issue.rowId.trim()
  const match = issue.fieldPath?.match(/\[([^\]]+)\]/u)
  return match?.[1]
}

export function resolveCorrectionTarget(
  group: ChangesetSignPreviewGroupResult,
  draftGroup?: ClinicalChangesetGroupView | undefined,
): CorrectionNavigationTarget | null {
  const section = mapGroupKindToOutpatientSection(group.groupKind)
  if (section === undefined) return null
  const primaryIssue = pickPrimaryIssue(group.issues)
  const rowId = extractIssueRowId(primaryIssue)
  const investigationKind = group.investigationKind ?? draftGroup?.investigationKind ?? undefined
  const rowPrefix = ROW_FIELD_PREFIX[group.groupKind]
  const fieldPath = group.groupKind === 'clinical-note'
    ? (group.issues.find(issue => issue.severity === 'hard-block' && issue.fieldPath?.startsWith('clinicalNote.'))?.fieldPath
        ?? group.issues.find(issue => issue.fieldPath?.startsWith('clinicalNote.'))?.fieldPath)
    : rowPrefix !== undefined && rowId !== undefined
      ? `${rowPrefix}[${rowId}]`
      : primaryIssue?.fieldPath
  const primaryDiagnosis = group.groupKind === 'diagnosis-set'
    && group.issues.some(issue => issue.code === 'DIAGNOSIS_PRIMARY_REQUIRED')

  return {
    section,
    ...(group.groupKind === 'investigation-batch' && investigationKind !== undefined ? { investigationKind } : {}),
    ...(primaryDiagnosis ? { primaryDiagnosis: true } : {}),
    ...(fieldPath !== undefined ? { fieldPath } : {}),
    groupId: group.groupId,
    groupKind: group.groupKind,
  }
}
