export {
  assertOperationGatewayPolicy,
  computeOperationCatalogHash,
} from './domain/accounts.ts'
export {
  IdentityService,
  type IdentityServiceOptions,
} from './application/identity-service.ts'
export type { BetterAuthPasswordHasher } from './infra/better-auth-adapter.ts'
export { createIdentityRouter } from './http/routes.ts'
export {
  createIdentityModule,
  identityModule,
  type CreateIdentityModuleOptions,
} from './module.ts'
export {
  DEFAULT_DEMO_PASSWORD,
  IDENTITY_PORT,
  IdentityError,
  syntheticAccounts,
  type CreateAgentGrantInput,
  type IdentityErrorCode,
  type IdentityPort,
  type ResolvedSessionContext,
  type SeedSyntheticAccountsInput,
  type SyntheticAccountDefinition,
  type SyntheticAccountEmail,
} from './ports.ts'
