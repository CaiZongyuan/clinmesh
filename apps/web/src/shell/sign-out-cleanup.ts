import { createDraftDiscard, markDraftDiscard, persistPendingDiscards } from './draft-discard.ts'

type SignOutCleanupFn = () => void

const beforeCleanups = new Set<SignOutCleanupFn>()
const draftCleanups = new Set<SignOutCleanupFn>()

export const workspaceDraftPrefixes = {
  multiCharge: 'clinmesh.multi-charge-draft:v1:',
  surgery: 'clinmesh.surgery-draft:v1:',
  postop: 'clinmesh.inpatient-postop-drafts:v1:',
  correction: 'clinmesh.correction-batch:v1:',
  reservation: 'clinmesh.reservation-batch:v1:',
  dispense: 'clinmesh.dispense-drafts:v1:',
  execution: 'clinmesh.execution-batch:v1:',
  verification: 'clinmesh.verification-batch:v1:',
  order: 'clinmesh.inpatient-order-drafts:v1:',
  outpatientInvestigation: 'clinmesh.outpatient-investigation.',
  review: 'clinmesh.inpatient-review-draft:v1:',
  reviewQueue: 'clinmesh.inpatient-review-queue:v1:',
}

export const diagnosticDraftPrefixes = {
  investigation: 'clinmesh.inpatient-investigation-drafts:v1:',
  send: 'clinmesh.investigation-send:v1:',
  inpatientAction: 'clinmesh.inpatient-investigation-actions:v1:',
  inpatientReport: 'clinmesh.inpatient-report-reader:v1:',
  outpatientAction: 'clinmesh.outpatient-investigation-actions:v1:',
  outpatientReport: 'clinmesh.outpatient-report-reader:v1:',
}
registerSignOutCleanup(() => {
  for (const prefix of Object.values(workspaceDraftPrefixes)) markDraftDiscard(prefix)
  for (const prefix of Object.values(diagnosticDraftPrefixes)) markDraftDiscard(prefix)
}, { priority: 'before' })

for (const prefix of [
  workspaceDraftPrefixes.multiCharge,
  workspaceDraftPrefixes.surgery,
  workspaceDraftPrefixes.postop,
  workspaceDraftPrefixes.correction,
  workspaceDraftPrefixes.reservation,
  workspaceDraftPrefixes.order,
  workspaceDraftPrefixes.review,
  diagnosticDraftPrefixes.investigation,
]) registerSignOutCleanup(createDraftDiscard(prefix).ensureCleared)

const outpatientConfirmationIntentPrefix = `${workspaceDraftPrefixes.outpatientInvestigation}confirmation:`
registerSignOutCleanup(createDraftDiscard(
  workspaceDraftPrefixes.outpatientInvestigation,
  undefined,
  (key, raw) => (key.startsWith(outpatientConfirmationIntentPrefix) ? raw : null),
).ensureCleared)

export const patientLibraryDraftPrefix = 'clinmesh.patient-library-visit:v1:'
export const patientLibraryDraftChanged = 'clinmesh.patient-library-visit.changed'
export const patientLibraryDraftDiscard = createDraftDiscard(patientLibraryDraftPrefix, () => {
  window.dispatchEvent(new CustomEvent(patientLibraryDraftChanged))
})
registerSignOutCleanup(patientLibraryDraftDiscard.clear)

/**
 * Registers a client-side draft or state cleanup handler invoked on `signOut()`.
 * Keeps `shell/api-client.ts` free of imports into `features/*`.
 */
export function registerSignOutCleanup(
  fn: SignOutCleanupFn,
  options?: { readonly priority?: 'before' | 'normal' },
): void {
  if (options?.priority === 'before') {
    beforeCleanups.add(fn)
  } else {
    draftCleanups.add(fn)
  }
}

export function runSignOutCleanups(): void {
  for (const fn of beforeCleanups) {
    try {
      fn()
    } catch {
      /* 服务端退出已生效，单个前置清理失败不能阻止后续清理。 */
    }
  }
  for (const fn of draftCleanups) {
    try {
      fn()
    } catch {
      /* 服务端退出已生效，单个草稿清理失败不能阻止其他独立草稿清理。 */
    }
  }
  try { persistPendingDiscards() } catch { /* 存储拒绝访问时保留内存标记。 */ }
}
