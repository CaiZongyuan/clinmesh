/**
 * Clinical, ancillary, nursing, medical-records, insurance, and administrator roles
 * permitted to access the shared L3 Analytics Gateway and Data Studio analytics tools.
 *
 * Explicitly excludes non-clinical administrative front-desk roles (`cashier`, `registrar`).
 */
export const ANALYTICS_ALLOWED_ROLES: ReadonlySet<string> = new Set([
  'administrator',
  'outpatient-doctor',
  'inpatient-doctor',
  'ward-nurse',
  'triage-nurse',
  'medical-records',
  'pharmacist',
  'medical-insurance',
])
