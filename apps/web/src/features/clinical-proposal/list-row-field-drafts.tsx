import { parseChangesetFieldPath, type ChangesetSignPreviewGroupResult, type ClinicalChangesetGroupView } from '@clinmesh/contracts/clinical-proposal'
import { useState } from 'react'
import type { WorkspaceLocale } from '../../shell/workspace-i18n.ts'
import { InlineDraftFieldWrapper } from './inline-draft-controls.tsx'
import { filterSafeAgentDrafts, resolveScalarFieldDraftState } from './merge-layer.ts'
import type { ClinicalChangesetController } from './use-clinical-changeset.ts'

const labels: Readonly<Record<string, string>> = {
  catalogItemId: '目录项目', serviceId: '检查项目', role: '主次诊断', note: '诊断备注',
  doseText: '剂量', frequencyCode: '频次', routeCode: '给药途径', quantity: '数量', courseDays: '疗程',
  indicationCode: '检验适应证', indication: '检查指征', purpose: '会诊目的', sourceProcedureReference: '送检手术',
}
const appendable = new Set(['note', 'indication', 'purpose'])

function rowFields(group: ClinicalChangesetGroupView, rowId: string) {
  if (group.groupKind === 'longitudinal-action') return []
  const groupKind = group.groupKind
  return [...new Set(filterSafeAgentDrafts(groupKind, group.agentDrafts).flatMap(draft => {
    const parsed = parseChangesetFieldPath(groupKind, draft.fieldPath, { investigationKind: group.investigationKind, orderAction: group.orderAction })
    return parsed?.kind === 'list-row-field' && parsed.rowId === rowId ? [parsed.subField] : []
  }))]
}

export function rowFillDrafts(group: ClinicalChangesetGroupView | undefined, rowId: string) {
  if (!group) return []
  return rowFields(group, rowId).flatMap(field => {
    const resolution = resolveScalarFieldDraftState({ group, fieldPath: rowFieldPath(group.groupKind, rowId, field) })
    return resolution.mode === 'fill' ? [resolution.draft] : []
  })
}

function rowFieldPath(groupKind: ClinicalChangesetGroupView['groupKind'], rowId: string, field: string) {
  const root = groupKind === 'diagnosis-set' ? 'diagnosis' : groupKind === 'prescription-sheet' ? 'prescription' : 'investigation'
  return `${root}.items[${rowId}].${field}`
}

export function ListRowFieldDrafts({ group, rowId, controller, locale, disabled = false, previewGroup }: {
  readonly group: ClinicalChangesetGroupView | undefined
  readonly rowId: string
  readonly controller: ClinicalChangesetController | undefined
  readonly locale: WorkspaceLocale
  readonly disabled?: boolean | undefined
  readonly previewGroup?: ChangesetSignPreviewGroupResult | undefined
}): React.JSX.Element | null {
  const [error, setError] = useState<string | null>(null)
  if (group === undefined || controller === undefined || group.groupKind === 'longitudinal-action') return null
  const rows: unknown[] = Array.isArray(group.payload.items) ? group.payload.items : []
  const row = rows.find((value): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value) && 'rowId' in value && value.rowId === rowId)
  const groupKind = group.groupKind
  const fields = rowFields(group, rowId)
  if (fields.length === 0) return null
  const pending = controller.editMutation.isPending || controller.adoptMutation.isPending || controller.dismissMutation.isPending
  const apply = async (fieldPath: string, draftId: string, value: unknown, confirmStale?: true) => {
    setError(null)
    try {
      await controller.enqueueEdit([{ groupKind, groupId: group.groupId, ...(group.investigationKind === null ? {} : { investigationKind: group.investigationKind }), action: 'patch', operations: [{ kind: 'set', fieldPath, value, adoptedFromDraftId: draftId, ...(confirmStale ? { confirmStale } : {}) }] }])
    } catch (failure) { setError(failure instanceof Error ? failure.message : '保存失败，请重试') }
  }
  const failureMessage = error ?? controller.adoptMutation.error?.message ?? controller.dismissMutation.error?.message ?? null
  return <div className="flex min-w-0 flex-col gap-1.5" data-changeset-row-fields={rowId}>
    {fields.map(field => {
      const fieldPath = rowFieldPath(groupKind, rowId, field)
      const current = row?.[field]
      const resolution = resolveScalarFieldDraftState({ group, fieldPath, previewGroup })
      const displayed = resolution.mode === 'fill' ? resolution.draftValue : current === undefined || current === null ? '' : String(current)
      return <InlineDraftFieldWrapper key={field} fieldPath={fieldPath} currentDoctorValue={current === undefined || current === null ? '' : String(current)} resolution={resolution} locale={locale} disabled={disabled} pending={pending} allowAppend={appendable.has(field)}
        onAdoptFill={(draft, confirmStale) => controller.adoptMutation.mutate({ scope: 'entry', groupId: group.groupId, draftId: draft.draftId, ...(confirmStale ? { confirmStale: true } : {}) })}
        onDismissDraft={draftId => controller.dismissDraft(group.groupId, draftId)}
        onReplaceWithSuggestion={(draft, _, confirmStale) => { void apply(fieldPath, draft.draftId, draft.value, confirmStale) }}
        onAppendSuggestion={(draft, nextValue, confirmStale) => { void apply(fieldPath, draft.draftId, nextValue, confirmStale) }}>
        <span className="break-words text-xs text-muted-foreground">{locale === 'zh-CN' ? labels[field] ?? field : field}{locale === 'zh-CN' ? '：' : ': '}{displayed}</span>
      </InlineDraftFieldWrapper>
    })}
    {failureMessage === null ? null : <p role="alert" className="text-xs text-destructive">{failureMessage}</p>}
  </div>
}
