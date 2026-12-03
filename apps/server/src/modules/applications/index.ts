export {
  APPLICATIONS_MODULE_METADATA,
  createApplicationsModule,
  type CreateApplicationsModuleOptions,
} from './module.ts'
export {
  APPLICATIONS_PORT,
  type AnalyticalModelId,
  type ApplicationsActorContext,
  type ApplicationsPort,
  type ApplicationsReadPort,
  type AppShareScope,
  type HisLiveRowRecord,
  type MatchedDiseasePackSummary,
  type OpenUiValidationResultLike,
} from './ports.ts'
export { ApplicationsError, ApplicationsService } from './application/applications-service.ts'
export {
  diffAppManifests,
  SANDBOX_TSX_FORBIDDEN_RULES,
  scanSandboxTsxSourceFiles,
  validateClinicalApp,
} from './domain/app-validator.ts'
export { BUILT_IN_APP_TEMPLATES, type BuiltInAppTemplate } from './domain/built-in-apps.ts'
export {
  compileAnalyticalQueryToDuckDbSql,
  computeConsolidationKey,
  evaluateAnalyticalQueryInMemory,
  SEMANTIC_MODEL_SPECS,
  SemanticCompileError,
  type CompiledSemanticQuery,
  type SemanticModelSpec,
} from './domain/semantic-compiler.ts'
export { createApplicationsRouter } from './http/routes.ts'
export { AnalyticalQueryEngine } from './infra/analytical-query-engine.ts'
export { ApplicationsRepository, computeAppContentHash } from './infra/applications-repository.ts'
export {
  ensureSpecialtyCohortsMaterialized,
  SPECIALTY_COHORT_TABLES,
  type MaterializeSpecialtyCohortsResult,
  type SpecialtyCohortTableName,
} from './infra/specialty-cohorts.ts'
export { compileSandboxTsxApp } from './infra/tsx-sandbox-compiler.ts'
