import { Button } from '@clinmesh/ui/components/button'
import { HistoryIcon } from 'lucide-react'
import { useEffect, useRef } from 'react'
import { lazyWorkspace } from '../../shell/lazy-workspace.tsx'
import type { WorkspaceLocale } from '../../shell/workspace-i18n.ts'
import { useEncounterReviewStore } from './encounter-review-store.ts'
import { captureEditableFocusSnapshot, type FocusRestoreSnapshot } from './source-window.tsx'

const loadEncounterReviewWindow = () => import('./encounter-review-window.tsx').then(mod => ({
  default: mod.EncounterReviewWindow,
}))
const EncounterReviewWindow = lazyWorkspace(loadEncounterReviewWindow, 'overlay')

export function EncounterReviewEntry({ caseId, locale, patientName }: {
  caseId: string
  locale: WorkspaceLocale
  patientName: string
}) {
  const focus = useRef<FocusRestoreSnapshot | undefined>(undefined)
  const open = useEncounterReviewStore(state => state.open && state.caseId === caseId)
  const openReview = useEncounterReviewStore(state => state.openReview)
  useEffect(() => () => {
    const state = useEncounterReviewStore.getState()
    if (state.caseId === caseId) state.closeReview()
  }, [caseId])

  return <>
    <Button type="button" size="sm" variant="outline" className="gap-1"
      onPointerDown={() => { focus.current = captureEditableFocusSnapshot() }}
      onClick={() => {
        openReview({ caseId, restoreTarget: focus.current })
        focus.current = undefined
      }}>
      <HistoryIcon aria-hidden="true" className="size-3.5" />
      {locale === 'zh-CN' ? '诊疗回顾' : 'Review'}
    </Button>
    {open && <EncounterReviewWindow caseId={caseId} locale={locale} patientName={patientName} />}
  </>
}
