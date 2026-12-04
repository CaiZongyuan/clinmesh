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
  IDENTITY_PORT,
  IdentityError,
  previewChiefPhysicianAccount,
  previewChiefPhysicianRoles,
  syntheticAccounts,
  type CreateAgentGrantInput,
  type IdentityErrorCode,
  type IdentityPort,
  type PreviewChiefPhysicianRole,
  type ResolvedSessionContext,
  type SeedSyntheticAccountsInput,
  type SyntheticAccountDefinition,
} from './ports.ts'
