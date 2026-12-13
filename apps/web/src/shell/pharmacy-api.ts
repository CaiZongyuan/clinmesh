import { pharmacyQueueSchema, prescriptionReviewResponseSchema, dispenseResponseSchema } from '@clinmesh/contracts/his'
import { apiGet, apiMutation } from './api-transport.ts'

export function getPharmacyQueue(
  status: 'completed' | 'exception' | 'pending',
  signal?: AbortSignal,
  page = 1,
) {
  const search = new URLSearchParams({ page: String(page), pageSize: '20', status })
  return apiGet(`/api/his/v1/pharmacy/queue?${search.toString()}`, pharmacyQueueSchema, signal)
}

export function reviewPrescription(input: {
  encounterId: string
  encounterVersion: string
  medications: Array<{
    medicationRequestId: string
    medicationRequestVersion: string
  }>
  note: string
  prescriptionId: string
  prescriptionVersion: number
}, idempotencyKey: string) {
  return apiMutation(
    `/api/his/v1/prescriptions/${encodeURIComponent(input.prescriptionId)}/actions/review`,
    prescriptionReviewResponseSchema,
    {
      expectedVersions: Object.fromEntries([
        [`Encounter/${input.encounterId}`, input.encounterVersion],
        ...input.medications.map(medication => [
          `MedicationRequest/${medication.medicationRequestId}`,
          medication.medicationRequestVersion,
        ]),
      ]),
      input: {
        expectedPrescriptionVersion: input.prescriptionVersion,
        note: input.note,
      },
    },
    { idempotencyKey },
  )
}

export function dispensePrescription(input: {
  encounterId: string
  encounterVersion: string
  medications: Array<{
    medicationRequestId: string
    medicationRequestVersion: string
  }>
  prescriptionId: string
  prescriptionVersion: number
  lotSelections: Array<{
    expectedVersion: number
    lotId: string
    quantity: number
  }>
}, idempotencyKey: string) {
  return apiMutation(
    `/api/his/v1/prescriptions/${encodeURIComponent(input.prescriptionId)}/actions/dispense`,
    dispenseResponseSchema,
    {
      expectedVersions: Object.fromEntries([
        [`Encounter/${input.encounterId}`, input.encounterVersion],
        ...input.medications.map(medication => [
          `MedicationRequest/${medication.medicationRequestId}`,
          medication.medicationRequestVersion,
        ]),
      ]),
      input: {
        expectedPrescriptionVersion: input.prescriptionVersion,
        lotSelections: input.lotSelections,
      },
    },
    { idempotencyKey },
  )
}
