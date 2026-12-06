export {
  AuthoredCasePackCompileError,
  AuthoredCasePackError,
  CASE_SIMULATION_DOMAIN_EVENTS,
  CASE_SIMULATION_PORT,
  ClinicalBenchmarkError,
  GoldenCaseCompileError,
  ImagingPreparationError,
  ImagingResultUnavailableError,
  InvestigationGenerationError,
  PathologyPreparationError,
  PathologyResultUnavailableError,
  PatientPersonaError,
  PatientPersonaLeakError,
  PciCaseSourceError,
  SCENARIO_EPOCH_RESET_EVENT,
  SCENARIO_INSTALLED_EVENT,
  SYNTHETIC_CASE_STARTED_EVENT,
  ScenarioDataError,
  ScenarioError,
  SyntheaIndexCaseError,
  SyntheaIndexCaseReferenceError,
  SyntheticCaseVisitError,
  VirtualPatientError,
  scenarioEpochResetPayloadSchema,
  scenarioInstalledPayloadSchema,
  syntheticCaseStartedPayloadSchema,
  type CaseSimulationAiPort,
  type CaseSimulationPort,
  type ClinicalBenchmarkErrorCode,
  type DsapInpatientHost,
  type DsapInpatientOrderFact,
  type DsapOutpatientContext,
  type ImagingPreparationErrorCode,
  type ImagingResultUnavailableReason,
  type InvestigationGenerationErrorCode,
  type PathologyPreparationErrorCode,
  type PathologyResultUnavailableReason,
  type PatientPersonaErrorCode,
  type ScenarioDataErrorCode,
  type ScenarioEpochResetPayload,
  type ScenarioErrorCode,
  type ScenarioInstalledPayload,
  type ScenarioState,
  type SyntheticCaseStartedPayload,
  type SyntheticCaseVisitErrorCode,
  type VirtualPatientErrorCode,
} from './ports.ts'

// ── Domain Exports ──────────────────────────────────────────────────────────
export {
  DEFAULT_FROZEN_BENCHMARK_CASE_PACKS,
  aggregateBenchmarkArmMetrics,
  assertSkillPatchSafetyBoundaries,
  computeBenchmarkComparisonSummary,
  defaultScoreAgentOutput,
  evaluateHeadlessCandidatePatch,
  evaluateSkillRegressionGate,
  scoreBenchmarkCase,
  scoreThreeArmBenchmark,
  synthesizeHeadlessThreeArmEvidence,
  type ClinicalBenchmarkAgentOutputScorer,
  type FrozenHeadlessCaseDescriptor,
  type HeadlessCandidatePatchInput,
  type HeadlessPatchEvaluationResult,
  type SkillPatchBoundaryInput,
} from './domain/clinical-benchmark-scorer.ts'
export { canonicalJsonHash } from './domain/canonical-json.ts'
export {
  CASE_TRUTH_STAGES,
  EXAMINATION_CONCLUSION_SYSTEM,
  EXAMINATION_ECG_SYSTEM,
  EXAMINATION_EXAM_CODE_EXTENSION_URL,
  EXAMINATION_SERVICE_SYSTEM,
  EXAMINATION_TTE_SYSTEM,
  TRUTH_STAGE_EXTENSION_URL,
  buildTruthStagePriority,
  readExtensionCode,
  readTruthStage,
  selectStageBucket,
  type CaseTruthStage,
} from './domain/truth-stage.ts'
export {
  ScenarioGenerationProviderError,
  sourceArtifactHash,
  type CaseSourceKeepCriteria,
  type ScenarioGenerationProvider,
  type SourcePatientArtifact,
  type SourcePatientCorpus,
} from './domain/case-source-types.ts'
export {
  hasValidResidentIdChecksum,
  withResidentIdChecksum,
} from './domain/synthetic-resident-id.ts'
export {
  CLINICAL_TERM_ZH_DICTIONARY,
  CN_REGION_TEMPLATES,
  buildLocalizedDisplayOverrides,
  generateSyntheticResidentId,
  isValidSyntheticResidentId,
  localizeClinicalLabel,
  localizeVirtualPatientIdentity,
  type CnRegionTemplate,
  type LocalizeVirtualPatientIdentityInput,
} from './domain/cn-identity-localizer.ts'
export {
  FIELD_DERIVATION_EXTENSION_URL,
  UNCONFIGURED_EXAM_POLICY_EXTENSION_URL,
  VIRTUAL_PATIENT_NATURE_EXTENSION_URL,
  assertNotUsableAsObservedResearchCohort,
  buildVirtualPatientFhirBundle,
  checkVirtualPatientExamSupport,
  checkVirtualPatientPersonaLeaks,
  compileVirtualPatientCase,
  computeVirtualPatientCoverage,
  deriveVirtualPatientNature,
  draftVirtualPatientOverlay,
  readUnconfiguredExamPolicy,
  redactVirtualPatientForRole,
  type CompiledVirtualPatientBundle,
  type CompiledVirtualPatientResult,
} from './domain/virtual-patient-compiler.ts'
export {
  SyntheaLocalizationValidationError,
  localizedSyntheaPatientIdentity,
} from './domain/synthea-localized-identity.ts'
export { createSyntheticPatientProfiles } from './domain/synthetic-patient-profile.ts'
export {
  assertNoDiagnosisLeak,
  hasHiddenDiagnosisLeak,
  hiddenDiagnosisTokens,
  normalized,
  personaConceptValues,
  personaLeaksDiagnosis,
  type PersonaResource,
} from './domain/persona-leak-guard.ts'
export {
  GoldenCaseCompiler,
  caseSourceFormatSchema,
  caseSourceProvenanceSchema,
  compileGoldenCase,
  compileGoldenCasePack,
  compileSyntheaIndexCase,
  defaultGoldenCaseCompiler,
  goldenCaseOriginSchema,
  goldenCaseSourceInputSchema,
  type CaseSourceFormat,
  type CaseSourceProvenance,
  type CompiledGoldenCase,
  type CompiledGoldenCaseExternalHistory,
  type CompiledGoldenCasePack,
  type CompiledGoldenCaseResource,
  type CompiledGoldenCaseTruth,
  type CompiledSyntheaIndexCase,
  type GoldenCaseCompileErrorCode,
  type GoldenCaseOrigin,
  type GoldenCaseSourceInput,
  type GoldenCaseVisibleHistoryItem,
  type SyntheaVisibleHistoryItem,
} from './domain/golden-case-compiler.ts'
export {
  PCI_CASE_SOURCE_PACKAGE,
  buildFixedPciCaseSource,
} from './domain/pci-case-source.ts'
export { pciDataPackage } from './domain/pci-data.ts'
export { pciPatientPersonaTemplate } from './domain/pci-patient-persona.ts'
export {
  pciEquivalentGroups,
  pciSelectionAlternatives,
  pciSelectionEvidence,
  pciSelectionEvidencePackage,
} from './domain/pci-selection-evidence.ts'
export {
  authoredAngiographyTruthSchema,
  authoredAngiographyVesselSchema,
  authoredCaseDefinitionSchema,
  authoredCasePackDefinitionSchema,
  authoredCodingSchema,
  authoredConditionSchema,
  authoredEcgTruthSchema,
  authoredLabObservationSchema,
  authoredTteTruthSchema,
  authoredVisibleHistoryEventSchema,
  buildAuthoredCaseProfile,
  compileAuthoredCase,
  compileAuthoredCasePack,
  type AuthoredCaseDefinition,
  type AuthoredCaseDefinitionInput,
  type AuthoredCasePackDefinition,
  type AuthoredCasePackDefinitionInput,
  type AuthoredEcgTruth,
  type AuthoredLabObservation,
  type AuthoredTteTruth,
  type CompiledAuthoredCase,
  type CompiledAuthoredCasePack,
} from './domain/authored-case-pack-compiler.ts'
export {
  cardiorenalAuthoredCasePackDefinition,
  compiledCardiorenalAuthoredCasePack,
} from './domain/cardiorenal-authored-case-pack.ts'
export {
  compiledDsapExtraGoldenCasePack,
  dsapExtraGoldenCasePackDefinition,
  listFrozenDsapGoldenCases,
} from './domain/dsap-golden-case-pack.ts'
export { syntheticNhsaMedicationProductSnapshot } from './domain/medication-product-snapshot.ts'
export {
  syntheticNhcMedicalServiceSnapshot,
  syntheticWstValueSetSnapshot,
} from './domain/medical-service-snapshot.ts'
export {
  investigationLoincCoding,
  isKnownLoincCoding,
  isKnownObservationMappingCode,
  isKnownUcumUnit,
  referenceCodingPackageSchema,
  resolveObservationMapping,
  resolveUcumUnit,
  syntheticInvestigationReferenceRange,
  ucumUnit,
} from './domain/reference-coding-package.ts'
export {
  imagingExamCodes,
  imagingMatchingCatalogHash,
  matchCaseImaging,
  type ImagingMatchingCatalog,
  type SourceResource,
} from './domain/imaging-preparation.ts'
export {
  indexVisitStart,
  matchCasePathology,
  pathologyMatchingCatalogHash,
  pathologySourceProcedures,
  type PathologyMatchingCatalog,
} from './domain/pathology-preparation.ts'

// ── Infra Repositories (strictly 22 `case-simulation`-owned tables) ─────────
export {
  ScenarioRepository,
  type ScenarioDefinitionSeedRow,
  type ScenarioEpochStateWithDefinitionRow,
} from './infra/scenario-repository.ts'
export {
  SyntheticCaseRepository,
  SyntheticCaseRepositoryError,
  type InpatientCaseReplayRow,
  type SyntheticCaseMaterializationBinding,
  type SyntheticCaseTruth,
} from './infra/synthetic-case-repository.ts'
export {
  SyntheticPatientProfileRepository,
  type SyntheticPatientProfileRepositoryDeps,
} from './infra/synthetic-patient-profile-repository.ts'
export {
  PatientPersonaRepository,
  type ClaimedPatientPersonaJob,
} from './infra/persona-repository.ts'
export {
  ImagingPreparationRepository,
  InvestigationResultRepository,
  PathologyPreparationRepository,
  type PathologyPreparationRepositoryDeps,
} from './infra/preparation-repository.ts'
export {
  ScenarioGenerationJobRepository,
  type ClaimedScenarioGenerationJob,
} from './infra/scenario-generation-job-repository.ts'
export { DsapRepository } from './infra/dsap-repository.ts'
export {
  VirtualPatientRepository,
  type ListVirtualPatientsFilter,
} from './infra/virtual-patient-repository.ts'
export { ClinicalBenchmarkRepository } from './infra/clinical-benchmark-repository.ts'

// ── Application Services & Outbox Handlers ──────────────────────────────────
export {
  CaseSourceResolutionService,
  type CaseSourceResolutionDeps,
  type ResolvedClinicalRequestSource,
} from './application/case-source-resolution.ts'
export {
  ScenarioService,
  type ReplaySyntheticCasesInput,
  type ScenarioServiceOptions,
} from './application/scenario-service.ts'
export { PciCaseSource } from './application/pci-case-source-service.ts'
export { AuthoredCasePackService } from './application/authored-case-pack-service.ts'
export {
  CasePackMaterializerService,
  materializeCasePackRequestSchema,
  materializedCasePackResultSchema,
  type InstalledCasePackResolver,
  type MaterializeCasePackRequest,
  type MaterializedCasePackResult,
  type ResolvedInstalledCasePack,
} from './application/case-pack-materializer-service.ts'
export {
  ScenarioDataService,
  type ScenarioGenerationTargets,
} from './application/scenario-data-service.ts'
export { SyntheticCaseVisitService } from './application/synthetic-case-visit-service.ts'
export {
  PatientPersonaService,
  generatePatientPersona,
  type PatientPersonaServiceOptions,
} from './application/patient-persona-service.ts'
export {
  InvestigationService,
  investigationFailure,
  type InvestigationServiceOptions,
} from './application/investigation-service.ts'
export {
  ExaminationResultResolver,
  type ExaminationResultResolverDeps,
} from './application/examination-result-resolver.ts'
export { ImagingPreparationService } from './application/imaging-preparation-service.ts'
export { ImagingResultResolver } from './application/imaging-result-resolver.ts'
export { PathologyPreparationService } from './application/pathology-preparation-service.ts'
export { PathologyResultResolver } from './application/pathology-result-resolver.ts'
export {
  SIMULATION_OUTBOX_HANDLER_KINDS,
  registerSimulationOutboxHandlers,
  type SimulationOutboxHandlerDeps,
  type SimulationOutboxHandlerKind,
} from './application/simulation-outbox-handlers.ts'
export {
  CaseSimulationService,
  type CaseSimulationServiceDeps,
} from './application/case-simulation-service.ts'
export {
  VirtualPatientService,
  type VirtualPatientServiceDeps,
} from './application/virtual-patient-service.ts'
export {
  ClinicalBenchmarkService,
  type ClinicalBenchmarkServiceDeps,
  type ClinicalBenchmarkServiceOptions,
  type ClinicalBenchmarkTrajectoryReader,
} from './application/clinical-benchmark-service.ts'

// ── DSAP Runtime, Fact Ledger, Ingestion, Knowledge & Exam Services ─────────
export {
  ClinicalFactLedgerError,
  ClinicalFactLedgerService,
  buildFactQueryFromHttp,
  parseClinicalFactLedgerFilterParams,
  type ActivePackPromptsResolver,
  type ClinicalFactLedgerQueryOptions,
  type ClinicalFactLedgerReadPort,
  type ClinicalFactLedgerServiceOptions,
} from './application/clinical-fact-ledger-service.ts'
export {
  LocalSourceIngestionError,
  LocalSourceIngestionService,
  type LocalSourceIngestionReadPort,
  type LocalSourceIngestionServiceOptions,
} from './application/local-source-ingestion-service.ts'
export {
  KnowledgePipelineError,
  KnowledgePipelineService,
  type KnowledgePipelineReadPort,
  type KnowledgePipelineServiceOptions,
} from './application/knowledge-pipeline-service.ts'
export {
  KnowledgeSemanticError,
  KnowledgeSemanticService,
} from './application/knowledge-semantic-service.ts'
export {
  DiseasePackRegistry,
  DiseasePackRuntimeError,
  DiseasePackRuntimeService,
  computeDiseasePackFingerprint,
  discoverDefaultDiseasePackDirs,
  resolveServerPackageAsset,
  type DiseasePackRuntimeReadPort,
  type DiseasePackRuntimeServiceOptions,
} from './application/disease-pack-runtime-service.ts'
export {
  ClinicalPromptCardError,
  ClinicalPromptCardService,
  parsePromptReadQuery,
  type ClinicalPromptCardReadPort,
  type ClinicalPromptCardServiceOptions,
} from './application/clinical-prompt-card-service.ts'
export {
  DiseasePackExamGateError,
  DiseasePackExamService,
  type DiseasePackExamReadPort,
  type DiseasePackExamServiceOptions,
  type EphemeralExamHarness,
  type EphemeralExamHarnessFactory,
  type EphemeralExamHarnessOptions,
  type EphemeralExamHarnessSubject,
  type EphemeralExamHarnessSubjectOptions,
} from './application/disease-pack-exam-service.ts'
export {
  runDsapGoldenBaseline,
  type DsapGoldenBaselineRuntime,
  type DsapGoldenBaselineRuntimeFactory,
  type DsapGoldenBaselineRuntimeOptions,
  type DsapGoldenBaselineSnapshot,
  type RunDsapGoldenBaselineOptions,
} from './application/dsap-golden-baseline-runner.ts'

// ── HTTP Router & Module Registration ───────────────────────────────────────
export {
  createCaseSimulationDsapRouter,
  type CaseSimulationDsapRouterDeps,
  type CaseSimulationDsapRouterPort,
} from './http/dsap-routes.ts'
export {
  createCaseSimulationRouter,
  type CaseSimulationRouterDeps,
} from './http/routes.ts'
export {
  createVirtualPatientRouter,
  type VirtualPatientRouterDeps,
} from './http/virtual-patient-routes.ts'
export {
  createClinicalBenchmarkRouter,
  type ClinicalBenchmarkRouterDeps,
} from './http/clinical-benchmark-routes.ts'
export {
  caseSimulationModule,
  createCaseSimulationModule,
  type CreateCaseSimulationModuleOptions,
} from './module.ts'
