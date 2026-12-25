import { useState } from 'react'
import { Button } from '@clinmesh/ui/components/button'
import { lazyWorkspace } from '../../shell/lazy-workspace.tsx'
import type { WorkspaceLocale } from '../../shell/workspace-i18n.ts'
import { captureEditableFocusSnapshot, type FocusRestoreSnapshot } from './source-window.tsx'

const Documents = lazyWorkspace(() => import('./external-documents.tsx'), 'overlay')

export function doctorHistoryRegionLabel(locale: WorkspaceLocale): string {
  return locale === 'zh-CN'
    ? '本院既往诊疗（门诊与已出院住院）'
    : 'Previous care at this hospital (outpatient and discharged inpatient)'
}

export function DocumentEntry({
  caseId,
  scope,
  zh,
  patientId,
  count,
  canWrite,
}: {
  patientId: string
  count: number
  canWrite: boolean
  caseId: string
  scope: string
  zh: boolean
}) {
  const [open, setOpen] = useState(false)
  const [restoreTarget, setRestoreTarget] = useState<FocusRestoreSnapshot | undefined>(undefined)
  return (
    <>
      {count > 0 && (
        <Button
          variant="outline"
          size="sm"
          aria-label={zh ? '外院资料' : 'External documents'}
          onPointerDown={() => setRestoreTarget(captureEditableFocusSnapshot())}
          onMouseDown={() => setRestoreTarget(prev => prev ?? captureEditableFocusSnapshot())}
          onClick={() => setOpen(true)}
        >
          {zh ? `外院资料 · ${count} 份` : `External documents · ${count}`}
        </Button>
      )}
      {open && (
        <Documents
          {...{ caseId, scope, zh, patientId, canWrite, restoreTarget }}
          close={() => {
            setOpen(false)
            setRestoreTarget(undefined)
          }}
        />
      )}
    </>
  )
}
