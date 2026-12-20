import type { SessionContext } from '@clinmesh/contracts/his'
import { Button } from '@clinmesh/ui/components/button'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@clinmesh/ui/components/dialog'
import { useState } from 'react'
import { useModuleEnabled } from '../../shell/module-availability.ts'
import { lazyWorkspace } from '../../shell/lazy-workspace.tsx'
import type { WorkspaceLocale } from '../../shell/workspace-i18n.ts'

const ClosurePanel = lazyWorkspace(() => import('./closure-panel.tsx'))

export type ClosureActionProps = {
  patientId: string
  encounterId: string
  session: SessionContext
  locale: WorkspaceLocale
  completedCaseId?: string
  requests: Array<{ serviceRequestId: string; report?: { diagnosticReportId: string; diagnosticReportVersion: string } | undefined }>
}

export function ClosureActions(props: ClosureActionProps) {
  const enabled = useModuleEnabled('longitudinal-care', props.session)
  const [open, setOpen] = useState(false)
  if (!enabled) return null
  const title = props.locale === 'zh-CN' ? '检查结果闭环' : 'Result follow-up'
  return <>
    <Button type="button" size="sm" variant="outline" onClick={() => setOpen(true)}>{title}</Button>
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogContent className="max-h-[85svh] overflow-y-auto">
        <DialogHeader><DialogTitle>{title}</DialogTitle>
          <DialogDescription>{props.locale === 'zh-CN' ? '核对患者和报告版本后办理。' : 'Verify patient and report version before proceeding.'}</DialogDescription>
        </DialogHeader>
        {open && <ClosurePanel key={JSON.stringify([props.session.user.id, props.session.actor, props.patientId, props.encounterId])} {...props} />}
      </DialogContent>
    </Dialog>
  </>
}
