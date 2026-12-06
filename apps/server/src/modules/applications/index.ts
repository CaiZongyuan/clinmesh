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
  materializeObservedResearchCohorts,
  OBSERVED_PIMA_FIELD_DERIVATIONS,
  OBSERVED_RESEARCH_COHORT_TABLES,
  OBSERVED_UCI_CKD_FIELD_DERIVATIONS,
  OBSERVED_UCI_HEART_COLUMNS,
  OBSERVED_UCI_HEART_FIELD_DERIVATIONS,
  parseNiddkPimaObservedCsv,
  parseUciClevelandHeartCsv,
  parseUciClevelandHeartObservedCsv,
  parseUciCkdObservedCsv,
  SPECIALTY_COHORT_TABLES,
  SpecialtyDatasetSourceError,
  type MaterializeObservedResearchCohortsResult,
  type MaterializeSpecialtyCohortsResult,
  type ObservedResearchCohortTableName,
  type SpecialtyCohortMaterializeMode,
  type SpecialtyCohortTableName,
} from './infra/specialty-cohorts.ts'
export { compileSandboxTsxApp } from './infra/tsx-sandbox-compiler.ts'
