import {
  createStaffAccountResponseSchema,
  staffAccountListResponseSchema,
  staffActivationCompleteResponseSchema,
  type CreateStaffAccountInput,
  type StaffAccountListResponse,
  type StaffActivationCompleteInput,
  type StaffActivationCompleteResponse,
} from '@clinmesh/contracts/staff-accounts'
import { apiGet, apiMutation } from './api-transport.ts'

export const staffAccountsQueryKey = ['identity', 'staff-accounts'] as const

export function listStaffAccounts(signal?: AbortSignal): Promise<StaffAccountListResponse> {
  return apiGet('/api/his/v1/identity/staff-accounts', staffAccountListResponseSchema, signal)
}

export function createStaffAccount(
  input: CreateStaffAccountInput,
  idempotencyKey: string,
) {
  return apiMutation(
    '/api/his/v1/identity/staff-accounts',
    createStaffAccountResponseSchema,
    { input },
    { idempotencyKey },
  )
}

export function completeStaffActivation(
  input: StaffActivationCompleteInput,
): Promise<StaffActivationCompleteResponse> {
  return apiMutation(
    '/api/auth/staff-activation/complete',
    staffActivationCompleteResponseSchema,
    input,
  )
}
