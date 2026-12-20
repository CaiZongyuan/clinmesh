export const loadScenarioDataWorkspace = () => import('./scenario-data-workspace.tsx').then(mod => ({ default: mod.ScenarioDataWorkspace }))
export const loadGoldenCaseEntry = () => import('./golden-case-entry.tsx').then(mod => ({ default: mod.GoldenCaseEntry }))
