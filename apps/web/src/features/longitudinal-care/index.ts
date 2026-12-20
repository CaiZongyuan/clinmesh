export const loadCareOperationsWorkspace = () => import('./care-operations-workspace.tsx').then(mod => ({ default: mod.CareOperationsWorkspace }))
