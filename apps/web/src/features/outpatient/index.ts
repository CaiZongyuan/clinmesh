export { LegacyDraftMigrationBanner, detectOutpatientLegacyDrafts } from './legacy-draft-migration-banner.tsx'
export { EncounterCompletionChecklist } from './completion-checklist.tsx'
export const loadDoctorWorkspace = () => import('./doctor-workspace.tsx').then(mod => ({ default: mod.DoctorWorkspace }))
export { resetFloatingConsultationSession, resetFloatingConsultationView } from './floating-consultation-store.ts'
export { assertOutpatientAgentOrderPrerequisites, OutpatientOrderGateGuidance, type OutpatientOrderPrerequisiteGate, resolveOutpatientOrderPrerequisiteGate } from './outpatient-order-gate.tsx'
export { patientAge, PatientAvatar, PatientBanner, PatientVitals, VitalSummary } from './patient-summary.tsx'
export const loadRegistrarWorkspace = () => import('./registrar-workspace.tsx').then(mod => ({ default: mod.RegistrarWorkspace }))
export const loadTriageWorkspace = () => import('./triage-workspace.tsx').then(mod => ({ default: mod.TriageWorkspace }))
