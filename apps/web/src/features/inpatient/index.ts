export { InpatientReferral } from './inpatient-referral-trigger.tsx'
export const loadInpatientWorkspace = () => import('./inpatient-workspace.tsx').then(mod => ({ default: mod.InpatientWorkspace }))
