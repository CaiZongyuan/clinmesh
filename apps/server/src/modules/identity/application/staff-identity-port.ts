import {
  staffIdentityQueryInputSchema,
  staffIdentityQueryResultSchema,
  type StaffIdentityPort,
  type StaffIdentityQueryInput,
  type StaffIdentityQueryResult,
} from '@clinmesh/contracts/narrow-ports'
import type { IdentityRepository } from '../infra/identity-repository.ts'

export interface InternalStaffIdentityProviderOptions {
  readonly repository: IdentityRepository
  readonly now?: (() => Date) | undefined
}

/**
 * Built-in `internal` provider for the consumer-defined `staff-identity` narrow
 * port. Resolves workspace staff accounts and role bindings from `identity`-owned
 * tables without physical deletion of inactive records.
 */
export function createInternalStaffIdentityProvider(
  options: InternalStaffIdentityProviderOptions,
): StaffIdentityPort {
  const now = options.now ?? (() => new Date())

  return {
    portKey: 'staff-identity',
    provider: 'internal',
    async resolveStaffIdentity(rawInput: StaffIdentityQueryInput): Promise<StaffIdentityQueryResult> {
      const input = staffIdentityQueryInputSchema.parse(rawInput)
      const rows = options.repository.listStaffLookupRows({
        workspaceId: input.workspaceId,
        actorId: input.actorId,
        practitionerId: input.practitionerId,
        email: input.email,
        externalStaffId: input.externalStaffId,
      })

      const filteredRows = input.requestedRoleCode === undefined
        ? rows
        : rows.filter(row => row.role_code === input.requestedRoleCode)

      if (filteredRows.length === 0) {
        return staffIdentityQueryResultSchema.parse({
          status: 'ready',
          provider: 'internal',
          retrievedAt: now().toISOString(),
          sourceSystem: input.sourceSystem ?? 'clinmesh-internal',
          data: {
            matched: false,
            staff: null,
          },
        })
      }

      const primary = filteredRows[0]!
      const staffRoles = filteredRows
        .filter(row => row.actor_id === primary.actor_id)
        .map(row => ({
          practitionerRoleId: row.practitioner_role_id,
          roleCode: row.role_code,
          departmentId: row.organization_id,
          wardId: row.location_id,
          active: row.role_active === 1,
        }))

      return staffIdentityQueryResultSchema.parse({
        status: 'ready',
        provider: 'internal',
        retrievedAt: now().toISOString(),
        sourceSystem: input.sourceSystem ?? 'clinmesh-internal',
        data: {
          matched: true,
          staff: {
            actorId: primary.actor_id,
            practitionerId: primary.practitioner_id,
            displayName: primary.user_name,
            active: primary.actor_status === 'active',
            ...(input.externalStaffId === undefined ? {} : { externalStaffId: input.externalStaffId }),
            sourceSystem: input.sourceSystem ?? 'clinmesh-internal',
            roles: staffRoles,
          },
        },
      })
    },
  }
}
