import { Button } from '@clinmesh/ui/components/button'
import { useState, type ComponentProps } from 'react'
import { lazyWorkspace } from '../../shell/lazy-workspace.tsx'
import type { InpatientReferral as Referral } from './inpatient-referral.tsx'

const loadReferral = () => import('./inpatient-referral.tsx').then(module => ({ default: module.InpatientReferral }))
const ReferralDialog = lazyWorkspace(loadReferral)

export function InpatientReferral(props: Omit<ComponentProps<typeof Referral>, 'initialOpen'>) {
  const [activated, setActivated] = useState(false)
  if (activated) return <ReferralDialog {...props} initialOpen />
  return <Button aria-haspopup="dialog" className="self-end" size="sm" variant="outline" onClick={() => setActivated(true)}>
    {props.locale === 'zh-CN' ? '开具住院证' : 'Issue admission referral'}
  </Button>
}
