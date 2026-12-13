export const loadInpatientPharmacy = () => import('./inpatient-pharmacy.tsx').then(mod => ({ default: mod.InpatientPharmacy }))
export const loadPharmacyWorkspace = () => import('./pharmacy-workspace.tsx').then(mod => ({ default: mod.PharmacyWorkspace }))
