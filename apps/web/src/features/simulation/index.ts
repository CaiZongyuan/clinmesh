export const loadScenarioDataWorkspace = () => import('./scenario-data-workspace.tsx').then(mod => ({ default: mod.ScenarioDataWorkspace }))
