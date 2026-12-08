export {
  assertOperationGatewayPolicy,
  computeOperationCatalogHash,
} from './domain/accounts.ts'
export {
  OUTPATIENT_INTAKE_SYSTEM_PRINCIPALS,
  assertSystemActorOperationAllowed,
  assertSystemPrincipalOperationAllowed,
  getSystemPrincipalDefinition,
  type OutpatientIntakeSystemActorId,
} from './domain/system-principals.ts'
export {
  IdentityService,
  countIdentityUsers,
  hasActiveWorkspaceAdministrator,
  provisionInitialAdministratorAccount,
  provisionWorkspaceDiagnosticSystemActors,
  type IdentityServiceOptions,
  type ProvisionInitialAdministratorAccountInput,
  type ProvisionedInitialAdministrator,
} from './application/identity-service.ts'
export {
  createInternalStaffIdentityProvider,
  type InternalStaffIdentityProviderOptions,
} from './application/staff-identity-port.ts'
export type { BetterAuthPasswordHasher } from './infra/better-auth-adapter.ts'
export { createIdentityRouter } from './http/routes.ts'
export {
  createIdentityModule,
  identityModule,
  type CreateIdentityModuleOptions,
} from './module.ts'
export {
  DEFAULT_DEMO_PASSWORD,
  DIAGNOSTIC_SYSTEM_PRINCIPALS,
  IDENTITY_PORT,
  IdentityError,
  syntheticAccounts,
  type CreateAgentGrantInput,
  type DiagnosticSystemActorId,
  type IdentityErrorCode,
  type IdentityPort,
  type ProvisionDiagnosticSystemActorsInput,
  type ResolveSystemActorInput,
  type ResolvedSessionContext,
  type SeedSyntheticAccountsInput,
  type SyntheticAccountDefinition,
  type SyntheticAccountEmail,
  type SystemPrincipalDefinition,
} from './ports.ts'
