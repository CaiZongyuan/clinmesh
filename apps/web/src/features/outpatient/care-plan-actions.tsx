import { useState } from 'react'
import { Button } from '@clinmesh/ui/components/button'
import { lazyWorkspace } from '../../shell/lazy-workspace.tsx'
import { useModuleEnabled } from '../../shell/module-availability.ts'
import type { ClosureActionProps } from './closure-actions.tsx'
import type { ClinicalChangesetController } from '../clinical-proposal/use-clinical-changeset.ts'

export type PlanProps = Pick<ClosureActionProps, 'session' | 'locale'> & { patientId?: string; caseId?: string; controller?: ClinicalChangesetController }
const CarePlanPanel = lazyWorkspace(() => import('./care-plan-panel.tsx'))

export function CarePlanActions(props: PlanProps) {
  const enabled = useModuleEnabled('longitudinal-care', props.session)
  const [open, setOpen] = useState(false)
  if (!enabled) return null
  return <>
    <Button size="sm" variant="outline" type="button" onClick={() => setOpen(true)}>{props.locale === 'zh-CN' ? '照护计划' : 'Care plans'}</Button>
    {open && <CarePlanPanel key={JSON.stringify([props.session.actor, props.caseId, props.patientId])} {...props} close={() => setOpen(false)} />}
  </>
}
