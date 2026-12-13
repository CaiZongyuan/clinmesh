import {
  createPatientResponseSchema,
  patientSearchSchema,
  registrationCatalogSchema,
  registrationQueueSchema,
  registrationResponseSchema,
} from '@clinmesh/contracts/his'
import { syntheticCaseRegistrationListSchema } from '@clinmesh/contracts/scenario'
import { apiGet, apiMutation } from './api-transport.ts'

export function getRegistrationCatalog(signal?: AbortSignal) {
  return apiGet('/api/his/v1/catalogs/registration', registrationCatalogSchema, signal)
}

export function getRegistrationQueue(signal?: AbortSignal, page = 1) {
  const search = new URLSearchParams({ page: String(page), pageSize: '20' })
  return apiGet(`/api/his/v1/registrations?${search.toString()}`, registrationQueueSchema, signal)
}

export function getSyntheticCasesAwaitingRegistration(
  signal?: AbortSignal,
  page = 1,
  search?: string,
) {
  const parameters = new URLSearchParams({ page: String(page), pageSize: '20' })
  if (search !== undefined && search !== '') parameters.set('search', search)
  return apiGet(
    `/api/his/v1/registration/synthetic-cases?${parameters.toString()}`,
    syntheticCaseRegistrationListSchema,
    signal,
  )
}

export function searchPatients(query: string, signal?: AbortSignal, page = 1) {
  const search = new URLSearchParams({ page: String(page), pageSize: '20', query })
  return apiGet(`/api/his/v1/patients?${search.toString()}`, patientSearchSchema, signal)
}

export function createSyntheticPatient(input: {
  birthDate: string
  gender: 'female' | 'male' | 'other' | 'unknown'
  identifier: string
  name: string
}, idempotencyKey: string) {
  return apiMutation(
    '/api/his/v1/patients',
    createPatientResponseSchema,
    { expectedVersions: {}, input },
    { idempotencyKey },
  )
}

export function registerOutpatient(input: {
  departmentId: string
  locationId: string
  patientId: string
  patientVersion: string
  visitDate: string
  visitTypeId: string
}, idempotencyKey: string) {
  return apiMutation(
    '/api/his/v1/registrations/actions/register',
    registrationResponseSchema,
    {
      expectedVersions: { [`Patient/${input.patientId}`]: input.patientVersion },
      input: {
        departmentId: input.departmentId,
        locationId: input.locationId,
        patientId: input.patientId,
        visitDate: input.visitDate,
        visitTypeId: input.visitTypeId,
      },
    },
    { idempotencyKey },
  )
}
