export {
  CDS_GUIDELINE_TOPIC_PORT,
  CDS_PORT,
  CdsDomainError,
  ClinicalQualityError,
  ClinicalQualityReadError,
  type CdsClinicalDataPort,
  type CdsDomainErrorStatus,
  type CdsGuidelineCorpusPort,
  type CdsGuidelineTopicPort,
  type CdsInpatientAdmissionBinding,
  type CdsInpatientAngiographyReport,
  type CdsInpatientDataPort,
  type CdsInpatientPciSelectionDraft,
  type CdsInpatientPciSelectionParameters,
  type CdsInpatientPciSelectionView,
  type CdsInpatientSurgeryExecutionItem,
  type CdsInpatientSurgeryRequestItem,
  type CdsInpatientSurgerySummary,
  type CdsInpatientVitalSignsInsertInput,
  type CdsMedicationCatalogEntry,
  type CdsMedicationCatalogPort,
  type CdsOutpatientCaseBinding,
  type CdsOutpatientCaseSnapshotFacts,
  type CdsOutpatientDataPort,
  type CdsOutpatientTriageSnapshot,
  type CdsPort,
  type CdsReadInpatientQualityInput,
  type CdsReadOutpatientQualityInput,
  type GuidelineTopicSourceReadResult,
  type InpatientFullClinicalData,
  type OutpatientRiskAssessmentData,
  type QualityMedicationCandidate,
} from './ports.ts'
export {
  guidelineCorpusStatistics,
  guidelinePassagePolicyRevision,
  guidelineSourceLineage,
  isGuidelinePassageUsable,
  isGuidelineSourceUsable,
  localEvaluationSourcePrefix,
  matchesGuidelineLineagePopulation,
  matchesGuidelinePopulation,
  type GuidelineDeploymentPolicy,
  type GuidelineDocument,
  type GuidelinePassage,
  type GuidelinePatientPopulation,
  type GuidelineSearchResult,
  type GuidelineSourceDefinition,
  type GuidelineSourcePopulation,
  type GuidelineSourceStatus,
} from './domain/guideline-corpus-policy.ts'
export {
  clampNullableText,
  clampStringList,
  clampTopicMissingList,
  collectPciSelectionMissingItems,
  computeGuidelineTopicFingerprint,
  evaluateTopicPatientIndicators,
  getGuidelineTopicDefinition,
  legacyPciStentTopicFingerprintIfUnchanged,
  listGuidelineTopicDefinitions,
  matchApplicableGuidelineTopicIds,
  normalizeGuidelineFragmentText,
  sanitizeIndicator,
  scrubNegatedGuidelineTopicCorpus,
  summarizeCoronaryAngiographyVessels,
  toGuidelineTopicSummary,
  type GuidelineTopicDefinition,
  type GuidelineTopicReferenceSpec,
  type SupplementaryClinicalIndicators,
} from './domain/guideline-topic-rules.ts'
export {
  ageAt,
  buildRiskObservationComponents,
  buildVitalObservationComponents,
  businessDate,
  completedAgeYears,
  resolvePatientGuidelinePopulation,
} from './domain/clinical-score-helpers.ts'
export {
  CdsRepository,
  type InsertQualityOverrideRow,
  type InsertRiskAssessmentRow,
  type StoredQualityOverrideRow,
  type StoredRiskAssessmentRow,
} from './infra/cds-repository.ts'
export {
  buildGuidelineTopicRead,
  buildSynchronousTopicBundle,
  extractSupplementaryIndicators,
  readGuidelineTopicSource,
} from './application/guideline-topic-service.ts'
export {
  ClinicalScoreService,
  type ClinicalScoreServiceOptions,
} from './application/clinical-score-service.ts'
export {
  ClinicalQualityService,
  type ClinicalQualityServiceOptions,
} from './application/clinical-quality-service.ts'
export {
  InpatientGuidelineAdvice,
  type InpatientGuidelineAdviceOptions,
} from './application/inpatient-guideline-advice.ts'
export {
  CdsService,
  createCdsGuidelineTopicPort,
  type CdsServiceOptions,
} from './application/cds-service.ts'
export {
  createCdsRouter,
  type CdsRouterDeps,
} from './http/routes.ts'
export {
  cdsModule,
  createCdsModule,
  type CreateCdsModuleOptions,
} from './module.ts'
