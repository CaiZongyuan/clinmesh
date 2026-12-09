export {
  assertOperationGatewayPolicy,
  computeOperationCatalogHash,
} from './domain/accounts.ts'
export {
  PRACTITIONER_ROLE_HEADER,
  REQUEST_PRACTITIONER_ROLE_EXEMPT_ENDPOINTS,
  extractRequestPractitionerRoleId,
  isPractitionerRoleExemptEndpoint,
  isWriteHttpMethod,
  requiresPractitionerRoleHeader,
  type PractitionerRoleExemptCategory,
  type PractitionerRoleExemptEndpoint,
} from './domain/request-practitioner-role.ts'
export {
  bindHttpRequestMeta,
  getBoundHttpRequestMeta,
  type BoundHttpRequestMeta,
} from './application/request-meta.ts'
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
  hasActiveWorkspaceAdministratorInFileReadOnly,
  hasActiveWorkspaceAdministratorOnDriver,
  provisionInitialAdministratorAccount,
  provisionWorkspaceDiagnosticSystemActors,
  provisionWorkspaceSystemActors,
  type IdentityServiceOptions,
  type ProvisionInitialAdministratorAccountInput,
  type ProvisionedInitialAdministrator,
  type LaunchPortResolver,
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
  BACKGROUND_SYSTEM_PRINCIPAL,
  DEFAULT_DEMO_PASSWORD,
  DIAGNOSTIC_SYSTEM_PRINCIPALS,
  IDENTITY_PORT,
  IdentityError,
  SYSTEM_BACKGROUND_ACTOR_ID,
  WORKSPACE_SYSTEM_PRINCIPALS,
  OUTPATIENT_LAUNCH_DIRECT_INTAKE_PORT,
  syntheticAccounts,
  type CreateAgentGrantInput,
  type DiagnosticSystemActorId,
  type IdentityErrorCode,
  type IdentityPort,
  type LaunchAllowedAlgorithm,
  type LaunchAsymmetricAlgorithm,
  type LaunchConfig,
  type LaunchContextExchangeInput,
  type LaunchContextExchangeRequest,
  type LaunchContextExchangeResult,
  type LaunchDisplayMode,
  type LaunchHmacSecretEntry,
  type LaunchPublicKeyEntry,
  type LaunchRoleSelectionCandidate,
  type LaunchRoleSelectionResponse,
  type LaunchSignatureMode,
  type LaunchableRoleCode,
  type OutpatientLaunchDirectIntakeInput,
  type OutpatientLaunchDirectIntakePort,
  type OutpatientLaunchDirectIntakeResult,
  type ProvisionDiagnosticSystemActorsInput,
  type ProvisionWorkspaceSystemActorsInput,
  type ResolveSessionContextOptions,
  type ResolveSystemActorInput,
  type ResolvedSessionContext,
  type SeedSyntheticAccountsInput,
  type SyntheticAccountDefinition,
  type SyntheticAccountEmail,
  type SystemPrincipalDefinition,
  type WorkspaceSystemActorId,
} from './ports.ts'
