export {
  CLINICAL_PROPOSAL_PORT,
  ClinicalProposalError,
  type ClinicalProposalErrorCode,
  type ClinicalProposalErrorStatus,
  type ClinicalProposalPort,
  type ClinicalProposalTestHooks,
} from './ports.ts'
export {
  ClinicalProposalService,
  type ClinicalProposalServiceOptions,
} from './application/clinical-proposal-service.ts'
export {
  runStaticPrecheck,
  type RunStaticPrecheckInput,
  type StaticPrecheckSubjectContext,
} from './application/static-precheck.ts'
export {
  ClinicalProposalRepository,
  parseAgentDraftsJson,
  parseGroupPayloadJson,
  parseLockedFieldPathsJson,
  type ClinicalChangesetGroupRow,
  type ClinicalChangesetRow,
  type ClinicalProposalScope,
} from './infra/clinical-proposal-repository.ts'
export {
  createClinicalProposalRouter,
  type ClinicalProposalRouterDeps,
} from './http/routes.ts'
export {
  clinicalProposalModule,
  createClinicalProposalModule,
  type CreateClinicalProposalModuleOptions,
} from './module.ts'
