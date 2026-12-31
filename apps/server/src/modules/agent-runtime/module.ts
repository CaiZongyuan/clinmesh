import { AmbientRunRepository } from './infra/ambient-run-repository.ts'
import type { ModelPricingConfig } from '@clinmesh/contracts/model-pricing'
import type { ModelUsagePolicyConfig } from '@clinmesh/contracts/model-usage'
import {
  ClinMeshProviderRegistry,
  type CustomMockResponder,
} from '../../infrastructure/agents/byok-provider-resolver.ts'
import {
  createByokSsrfGuard,
  parseAllowPrivateHostsEnv,
  type ByokSsrfGuard,
} from '../../infrastructure/agents/byok-ssrf-guard.ts'
import type { LocalCliProviderDiscoveryOptions } from '../../infrastructure/agents/local-cli-providers.ts'
import {
  GLM_THINKING_MODEL_PATTERN,
  OpenAIChatCompletionsClient,
  type JsonChatCompletionsProvider,
} from '../../infrastructure/ai/openai-chat-completions.ts'
import { bindCustomPrevisitPatient, createPrevisitMultiStepRuntimeProvider } from '../../infrastructure/ai/previsit-multistep-model.ts'
import {
  applySqliteSynchronousMode,
  type SqliteSynchronousMode,
} from '../../infrastructure/sqlite/database.ts'
import { OutboxRepository } from '../../infrastructure/sqlite/outbox-repository.ts'
import {
  DEFAULT_AI_TIMEOUT_MS,
  KERNEL_MODEL_EXECUTION_PORT,
  PREVISIT_SERVICE_MODEL_RESOLVER_PORT,
  ModuleDisabledError,
  assertLiveModuleCredentialsReady,
  computeRecommendationTimeoutMs,
  createAttachablePort,
  createDisabledPortProxy,
  getTablesByOwner,
  type DeploymentPolicyGuard,
  type KernelModelExecutionPort,
  type ModuleDefinition,
  type PrevisitMultiStepProvider,
  type PrevisitRuntimeLlmTarget,
  type PrevisitServiceModelResolverPort,
  type ServerCredentialStorePort,
} from '../../kernel/index.ts'
import {
  BILLING_SCOPE_LOOKUP_PORT,
  type BillingScopeLookupPort,
} from '../billing/ports.ts'
import {
  CLINICAL_EVIDENCE_OUTPATIENT_CONTEXT_PORT,
  CLINICAL_EVIDENCE_PORT,
  VISIT_FACTS_PORT,
  OUTPATIENT_SUBJECT_RESOLVER_PORT,
  type ClinicalEvidenceFactLedgerPort,
  type ClinicalEvidenceOutpatientContext,
  type ClinicalEvidencePort,
} from '../clinical-evidence/ports.ts'
import { CDS_PORT, type CdsPort } from '../cds/ports.ts'
import { CLINICAL_PROPOSAL_PORT, type ClinicalProposalPort } from '../clinical-proposal/ports.ts'
import {
  DIAGNOSTICS_REPORT_PUBLISHED_HOOK,
  DIAGNOSTICS_REPORT_VIEWED_HOOK,
  DIAGNOSTICS_SCOPE_LOOKUP_PORT,
  type DiagnosticsScopeLookupPort,
} from '../diagnostics/ports.ts'
import { HOSPITAL_CATALOG_PORT } from '../hospital-catalog/ports.ts'
import { ACCESS_JUDGMENT_PORT, IDENTITY_PORT } from '../identity/ports.ts'
import { INPATIENT_SCOPE_LOOKUP_PORT, type InpatientScopeLookupPort } from '../inpatient/ports.ts'
import {
  OUTPATIENT_CONSULTATION_DIALOGUE_PORT,
  OUTPATIENT_PORT,
  OUTPATIENT_SCOPE_LOOKUP_PORT,
  PATIENT_PERSONA_RESPONDER_PORT,
  type OutpatientConsultationDialoguePort,
  type OutpatientPort,
  type OutpatientScopeLookupPort,
  type PatientPersonaResponderPort,
} from '../outpatient/ports.ts'
import { PHARMACY_SCOPE_LOOKUP_PORT, type PharmacyScopeLookupPort } from '../pharmacy/ports.ts'
import { LONGITUDINAL_SCOPE_LOOKUP_PORT, type LongitudinalScopeLookupPort } from '../longitudinal-care/ports.ts'
import { createVisibleCaseReader } from './application/agent-clinical-reader.ts'
import type { DevReflectionConfig } from './application/agent-dev-reflection.ts'
import { AgentOutputScorerService } from './application/agent-output-scorer-service.ts'
import { AgentRuntimeService } from './application/agent-runtime-service.ts'
import { collectConsultationFacts } from './application/consultation-facts.ts'
import { AmbientTriggerService } from './application/ambient-trigger-service.ts'
import { createAgentScopeResolverFromPorts } from './application/agent-scope-resolver.ts'
import {
  AgentSessionService,
  type CodemodeRuntimeLoader,
} from './application/agent-session-service.ts'
import { ArtifactService } from './application/artifact-service.ts'
import { AskPatient } from './application/ask-patient.ts'
import { ConsultationDialogueService } from './application/consultation-dialogue-service.ts'
import { GenerationModelBinding } from './application/generation-model-binding.ts'
import {
  ModelTaskRecovery,
  modelControlWaitingCount,
} from './application/model-task-recovery.ts'
import { ModelUsageService } from './application/model-usage-service.ts'
import { createAgentRuntimeRouter } from './http/routes.ts'
import { ArtifactRepository } from './infra/artifact-repository.ts'
import { ModelReplyWaitRepository } from './infra/model-reply-wait-repository.ts'
import { ModelTaskRepository } from './infra/model-task-repository.ts'
import {
  AGENT_OUTPUT_TELEMETRY_PORT,
  AGENT_RUNTIME_PORT,
  modelTaskOutcomeUnknown,
  ModelUsageControlError,
  modelUsageControlFailure,
  type AgentOutputTelemetryPort,
  type AgentRuntimePort,
  type ModelTaskWaitingReadPort,
  type ModelUsageScopeReadPort,
} from './ports.ts'

export interface AgentRuntimeAiConfig {
  readonly apiKey: string
  readonly baseUrl: string
  readonly briefModel?: string | undefined
  readonly catalogEnrichmentModel?: string | undefined
  readonly consultationModel?: string | undefined
  readonly investigationModel?: string | undefined
  readonly maxResponseBytes?: number | undefined
  readonly timeoutMs?: number | undefined
}

export interface CreateAgentRuntimeModuleOptions {
  /** Optional injected implementation for unit tests; omitted for normal 3-phase self-assembly. */
  readonly agentRuntime?: AgentRuntimePort | undefined
  readonly closeOnShutdown?: boolean | undefined
  readonly ai?: AgentRuntimeAiConfig | undefined
  readonly chatCompletionsProvider?: JsonChatCompletionsProvider | undefined
  readonly previsitMultiStepProvider?: PrevisitMultiStepProvider | undefined
  readonly patientPersonaModel?: string | undefined
  readonly consultationModel?: string | undefined
  readonly investigationModel?: string | undefined
  readonly modelUsageControl?: ModelUsagePolicyConfig | undefined
  readonly modelPricing?: ModelPricingConfig | undefined
  readonly mockResponder?: CustomMockResponder | undefined
  readonly mockTokensPerSecond?: number | undefined
  readonly localProviders?: LocalCliProviderDiscoveryOptions | undefined
  readonly llmAllowPrivateHosts?: readonly string[] | undefined
  readonly deploymentPolicy?: DeploymentPolicyGuard | undefined
  readonly credentials?: ServerCredentialStorePort | undefined
  readonly trustedOrigins?: readonly string[] | undefined
  readonly devReflection?: DevReflectionConfig | undefined
  readonly codemodeRuntimeLoader?: CodemodeRuntimeLoader | undefined
  readonly sessionDatabasePath?: string | undefined
  readonly databaseSynchronous?: SqliteSynchronousMode | undefined
  readonly generationAbortController?: AbortController | undefined
  readonly reportRuntimeError?: ((input: { readonly error: unknown; readonly scope: string }) => void) | undefined
}

const AGENT_RUNTIME_OWNED_TABLES = getTablesByOwner('agent-runtime')

const AGENT_RUNTIME_MODULE_METADATA = {
  id: 'agent-runtime',
  layer: 4,
  tier: 'domain',
  worlds: ['sandbox', 'live'],
  requires: ['identity', 'hospital-catalog'],
  optionalConsumes: [
    'clinical-evidence',
    'clinical-proposal',
    'cds',
    'diagnostics',
    'pharmacy',
    'billing',
    'outpatient',
    'inpatient',
    'longitudinal-care',
    'lakehouse',
  ],
  ownedTables: AGENT_RUNTIME_OWNED_TABLES,
  providesPorts: [
    AGENT_RUNTIME_PORT,
    KERNEL_MODEL_EXECUTION_PORT,
    OUTPATIENT_CONSULTATION_DIALOGUE_PORT,
  ],
  consumesPorts: [IDENTITY_PORT, HOSPITAL_CATALOG_PORT],
  subscribesHooks: [DIAGNOSTICS_REPORT_PUBLISHED_HOOK, DIAGNOSTICS_REPORT_VIEWED_HOOK],
} as const satisfies Omit<ModuleDefinition, 'register'>

function createDisabledPortPlaceholder<T extends object>(portId: string, moduleId: string): T {
  return createDisabledPortProxy<T>(portId, moduleId)
}

export function createAgentRuntimeModule(
  options: CreateAgentRuntimeModuleOptions = {},
): ModuleDefinition {
  const closeOnShutdown = options.closeOnShutdown ?? true

  if (options.agentRuntime !== undefined) {
    const injected = options.agentRuntime
    return {
      ...AGENT_RUNTIME_MODULE_METADATA,
      providesPorts: [AGENT_RUNTIME_PORT],
      async register(context) {
        const identity = context.ports.resolve(IDENTITY_PORT)
        context.ports.resolve(HOSPITAL_CATALOG_PORT)
        context.ports.register(AGENT_RUNTIME_PORT, injected, {
          providerModuleId: 'agent-runtime',
        })
        context.mountRoutes('/', createAgentRuntimeRouter({
          identity,
          agentRuntime: injected,
          ...(options.deploymentPolicy ?? context.deploymentPolicy
            ? { deploymentPolicy: options.deploymentPolicy ?? context.deploymentPolicy }
            : {}),
        }))
        return {
          link(linkContext) {
            injected.agentSessions.setActiveAssemblyFilter?.({
              enabledModules: linkContext.bootedModules,
              worldMode: linkContext.worldMode,
            })
          },
          healthCheck: () => ({
            ok: true,
            message: 'Agent runtime module ready',
            details: {
              ownedTableCount: AGENT_RUNTIME_OWNED_TABLES.length,
              artifactsEnabled: injected.artifacts !== undefined,
              openArtifactEnabled: injected.openArtifact !== undefined,
              modelUsageEnabled: injected.modelUsage !== undefined,
            },
          }),
          shutdown: async () => {
            if (closeOnShutdown) {
              await injected.close()
            }
          },
        }
      },
    }
  }

  return {
    ...AGENT_RUNTIME_MODULE_METADATA,
    async register(context) {
      const identity = context.ports.resolve(IDENTITY_PORT)
      context.ports.resolve(HOSPITAL_CATALOG_PORT)

      const unitOfWork = context.unitOfWork
      if (unitOfWork === undefined) {
        throw new Error('agent-runtime module self-assembly requires kernel unitOfWork')
      }

      const { database, fhir: rootFhir, commands, workspaces, businessClock } = unitOfWork
      const fhir = rootFhir.forModule('agent-runtime')
      const deploymentPolicy = options.deploymentPolicy ?? context.deploymentPolicy
      const credentials = options.credentials ?? context.credentials
      const telemetry = context.telemetry
      const reportError = options.reportRuntimeError ?? (() => {})
      const generationAbort = options.generationAbortController ?? new AbortController()
      const outboxRepo = new OutboxRepository(database)
      const modelTaskRepo = new ModelTaskRepository(database)
      const modelReplyWaitRepo = new ModelReplyWaitRepository(database)

      // Peer scope lookup refs bound in Phase 2 `link()` (zero cross-module raw SQL)
      let outpatientScopeRef: OutpatientScopeLookupPort | undefined
      let inpatientScopeRef: InpatientScopeLookupPort | undefined
      let diagnosticsScopeRef: DiagnosticsScopeLookupPort | undefined
      let pharmacyScopeRef: PharmacyScopeLookupPort | undefined
      let billingScopeRef: BillingScopeLookupPort | undefined
      let longitudinalScopeRef: LongitudinalScopeLookupPort | undefined
      let personaResponderRef: PatientPersonaResponderPort | undefined
      let telemetryRef: AgentOutputTelemetryPort | undefined
      let previsitModelResolverRef: PrevisitServiceModelResolverPort | undefined
      let outpatientPortRef: OutpatientPort | undefined
      let clinicalProposalPortRef: ClinicalProposalPort | undefined
      let clinicalEvidencePortRef: ClinicalEvidencePort | undefined
      let cdsPortRef: CdsPort | undefined
      const ambientUnsubscribers: Array<() => void> = []

      const personaWaitingReaders: Array<(workspaceId: string) => readonly string[]> = []
      const publicationWaitingReaders: Array<(workspaceId: string, epoch: string) => readonly string[]> = []

      const modelUsageScopeReader: ModelUsageScopeReadPort = {
        findActiveAdmissionScope(workspaceId, epoch, admissionId) {
          const workspace = workspaces.getWorkspaceState(workspaceId)
          if (workspace === undefined || workspace.activeEpoch !== epoch) return undefined
          return inpatientScopeRef?.findAdmissionScope({ workspaceId, epoch }, admissionId)
        },
        listResponsibleOutpatientCaseIds(scope, practitionerRoleId) {
          return outpatientScopeRef?.listResponsibleCaseIds(scope, practitionerRoleId) ?? []
        },
        listVisibleInpatientAdmissionIds(scope, filter) {
          return inpatientScopeRef?.listAdmissionIdsForScope(scope, filter) ?? []
        },
      }

      const modelUsage = new ModelUsageService(
        database,
        commands,
        options.modelUsageControl,
        options.modelPricing,
        modelUsageScopeReader,
      )

      const serverChatGuard: ByokSsrfGuard | undefined = options.chatCompletionsProvider === undefined && options.ai !== undefined
        ? createByokSsrfGuard({
            allowPrivateHosts: options.llmAllowPrivateHosts ?? parseAllowPrivateHostsEnv(process.env.CLINMESH_LLM_ALLOW_PRIVATE_HOSTS),
            isRegisteredDestination: url => deploymentPolicy?.isRegisteredEndpoint('llm', url.href) === true,
            assertDestinationAllowed: url => {
              if (deploymentPolicy?.worldMode === 'live') {
                deploymentPolicy.assertServerLlmEndpointAllowed(url.href, options.ai!.baseUrl)
              } else {
                deploymentPolicy?.assertLlmEndpointAllowed({ baseUrl: url.href })
              }
            },
            followRedirects: false,
          })
        : undefined

      const unaccountedChatCompletions: JsonChatCompletionsProvider | undefined = options.chatCompletionsProvider
        ?? (options.ai === undefined
          ? undefined
          : new OpenAIChatCompletionsClient({
              apiKey: options.ai.apiKey,
              baseUrl: options.ai.baseUrl,
              ...(serverChatGuard === undefined ? {} : { fetch: serverChatGuard.fetch }),
              ...(deploymentPolicy === undefined
                ? {}
                : {
                    assertEndpointAllowed: (targetUrl?: URL) => {
                      deploymentPolicy.assertLlmEndpointAllowed({
                        baseUrl: targetUrl === undefined ? options.ai!.baseUrl : targetUrl.toString(),
                      })
                    },
                  }),
              ...(options.ai.maxResponseBytes === undefined ? {} : { maxResponseBytes: options.ai.maxResponseBytes }),
              ...(options.ai.timeoutMs === undefined ? {} : { timeoutMs: options.ai.timeoutMs }),
            }))

      const chatCompletions: JsonChatCompletionsProvider | undefined = unaccountedChatCompletions === undefined
        ? undefined
        : {
            ...(unaccountedChatCompletions.supportsUsageAccounting === undefined
              ? {}
              : { supportsUsageAccounting: unaccountedChatCompletions.supportsUsageAccounting }),
            ...(unaccountedChatCompletions.supportsRequestControl === undefined
              ? {}
              : { supportsRequestControl: unaccountedChatCompletions.supportsRequestControl }),
            ...(unaccountedChatCompletions.resolveModel === undefined
              ? {}
              : { resolveModel: (model, signal) => unaccountedChatCompletions.resolveModel!(model, signal) }),
            completeJson: input => modelUsage.run(
              input.usageContext?.workspaceId ?? 'workspace-demo',
              input.signal,
              async (signal) => {
                const inferenceSpan = telemetry?.startAgentInferenceSpan({
                  provider: 'openai-compatible',
                  requestModel: input.model,
                  ...(input.usageContext?.workspaceId === undefined ? {} : { workspaceId: input.usageContext.workspaceId }),
                  ...(input.usageContext?.epoch === undefined ? {} : { epoch: input.usageContext.epoch }),
                })
                try {
                  const response = await unaccountedChatCompletions.completeJson({ ...input, signal, usageRecorder: modelUsage })
                  inferenceSpan?.finish({
                    outcome: 'succeeded',
                    responseModel: response.model,
                    finishReason: 'stop',
                  })
                  return response
                } catch (error) {
                  inferenceSpan?.finish({
                    outcome: signal.aborted ? 'cancelled' : 'failed',
                    error,
                  })
                  throw error
                }
              },
            ),
          }

      const modelTasks = new ModelTaskRecovery(database, modelUsage)
      const recoverableChatCompletions = chatCompletions === undefined ? undefined : modelTasks.provider(chatCompletions)
      const models = new GenerationModelBinding(database, chatCompletions)

      const aiTimeoutMs = options.ai?.timeoutMs ?? DEFAULT_AI_TIMEOUT_MS
      const recommendationTimeoutMs = computeRecommendationTimeoutMs(aiTimeoutMs)
      const patientPersonaModel = options.patientPersonaModel ?? options.ai?.briefModel
      const consultationModel = options.consultationModel ?? options.ai?.consultationModel
      const investigationModel = options.investigationModel ?? options.ai?.investigationModel
      const recommendationModel = consultationModel ?? investigationModel ?? patientPersonaModel

      const modelTaskWaitingReader: ModelTaskWaitingReadPort = {
        getActiveEpoch: workspaceId => workspaces.getWorkspaceState(workspaceId)?.activeEpoch ?? undefined,
        listActivePersonaJobIds: workspaceId => personaWaitingReaders.flatMap(reader => reader(workspaceId)),
        listActivePublicationJobIds: (workspaceId, epoch) =>
          publicationWaitingReaders.flatMap(reader => reader(workspaceId, epoch)),
        listFailedOrClaimedOutboxEventIds: (workspaceId, epoch) =>
          outboxRepo.listFailedOrClaimedEventIds(workspaceId, epoch),
      }
      modelUsage.setWaitingCount(workspaceId => (
        modelControlWaitingCount(database, workspaceId, modelTaskWaitingReader)
      ))

      const serverDefaultModel = options.ai?.consultationModel ?? options.ai?.briefModel ?? options.ai?.investigationModel
      const providerRegistry = new ClinMeshProviderRegistry({
        ...(options.ai === undefined || serverDefaultModel === undefined
          ? {}
          : {
              serverDefault: {
                provider: 'openai-compatible',
                baseUrl: options.ai.baseUrl,
                apiKey: options.ai.apiKey,
                defaultModel: serverDefaultModel,
                ...(options.ai.consultationModel === undefined ? {} : { consultationModel: options.ai.consultationModel, patientModel: options.ai.consultationModel }),
                timeoutMs: options.ai.timeoutMs ?? 60_000,
                maxResponseBytes: options.ai.maxResponseBytes ?? 1_048_576,
              },
            }),
        ...(recoverableChatCompletions === undefined ? {} : { injectedChatCompletions: recoverableChatCompletions }),
        ...(options.mockResponder === undefined ? {} : { mockResponder: options.mockResponder }),
        ...(options.mockTokensPerSecond === undefined ? {} : { mockTokensPerSecond: options.mockTokensPerSecond }),
        ...(options.localProviders === undefined ? {} : { localProviders: options.localProviders }),
        ...(options.llmAllowPrivateHosts === undefined ? {} : { allowPrivateHosts: options.llmAllowPrivateHosts }),
        ...(deploymentPolicy === undefined ? {} : { deploymentPolicy }),
        ...(credentials === undefined ? {} : { credentials }),
        modelUsage,
        ...(telemetry === undefined ? {} : { telemetry }),
      })

      const scopeResolver = createAgentScopeResolverFromPorts({
        fhir,
        commands,
        getOutpatient: () => outpatientScopeRef,
        getInpatient: () => inpatientScopeRef,
        getDiagnostics: () => diagnosticsScopeRef,
        getPharmacy: () => pharmacyScopeRef,
        getBilling: () => billingScopeRef,
        getLongitudinal: () => longitudinalScopeRef,
      })

      const artifacts = new ArtifactService(new ArtifactRepository(database), {
        accessJudgment: context.ports.tryResolve(ACCESS_JUDGMENT_PORT),
        scopeResolver,
      })

      const attachableOutpatient = createAttachablePort<OutpatientPort>(
        createDisabledPortPlaceholder<OutpatientPort>(OUTPATIENT_PORT.id, 'outpatient'),
      )
      let factLedgerAttached = false
      const attachableFactLedger = createAttachablePort<Pick<ClinicalEvidenceFactLedgerPort, 'buildInternalLedger'>>(
        createDisabledPortPlaceholder<Pick<ClinicalEvidenceFactLedgerPort, 'buildInternalLedger'>>(
          CLINICAL_EVIDENCE_PORT.id,
          'clinical-evidence',
        ),
      )
      const attachableOutpatientContext = createAttachablePort<
        Pick<ClinicalEvidenceOutpatientContext, 'assertCaseResponsibility' | 'requireDoctorCase' | 'virtualTime'>
      >({
        requireDoctorCase() {
          throw new ModuleDisabledError(
            CLINICAL_EVIDENCE_OUTPATIENT_CONTEXT_PORT.id,
            'outpatient',
            'Outpatient module is disabled',
          )
        },
        assertCaseResponsibility() {
          throw new ModuleDisabledError(
            CLINICAL_EVIDENCE_OUTPATIENT_CONTEXT_PORT.id,
            'outpatient',
            'Outpatient module is disabled',
          )
        },
        virtualTime: actor => businessClock.now(actor),
      })

      const visibleCaseReader = createVisibleCaseReader(
        (actor, caseId) => attachableOutpatient.port.doctorCaseDetail(actor, caseId),
        (workspaceId, epoch) => workspaces.getActiveScenarioRunId(workspaceId, epoch),
      )

      const askPatient = new AskPatient(identity, attachableOutpatient.port, (): ConsultationDialogueService => consultationDialogue)
      const agentSessions = await AgentSessionService.open({
        askPatient,
        accessJudgment: context.ports.tryResolve(ACCESS_JUDGMENT_PORT),
        database,
        ...(options.sessionDatabasePath === undefined ? {} : { sessionDatabasePath: options.sessionDatabasePath }),
        providers: providerRegistry,
        ...(deploymentPolicy === undefined ? {} : { deploymentPolicy }),
        modelUsage,
        ...(identity.hasStoredAssistantBinding === undefined
          ? {}
          : { verifyStoredAssistantBinding: input => identity.hasStoredAssistantBinding!(input) }),
        ...(identity.verifyDelegatedSession === undefined
          ? {}
          : { verifyDelegatedSession: input => identity.verifyDelegatedSession!(input) }),
        artifacts,
        visibleCaseReader,
        scopeResolver,
        ...(options.devReflection === undefined ? {} : { devReflection: options.devReflection }),
        ...(options.codemodeRuntimeLoader === undefined ? {} : { codemodeRuntimeLoader: options.codemodeRuntimeLoader }),
        ...(telemetry === undefined ? {} : { telemetry }),
        onReport: (_scope, error) => reportError({ error, scope: 'agent-runtime' }),
      })

      const onGenerationAbort = (): void => {
        agentSessions.beginClose()
      }
      if (generationAbort.signal.aborted) {
        agentSessions.beginClose()
      } else {
        generationAbort.signal.addEventListener('abort', onGenerationAbort, { once: true })
      }

      if (options.databaseSynchronous !== undefined && context.worldMode !== 'live') {
        // pi-durable's SqliteStorage configures WAL/NORMAL on open; restore explicit test-only synchronous mode.
        applySqliteSynchronousMode(database.driver, options.databaseSynchronous)
      }

      const consultationDialogue = new ConsultationDialogueService({
        askPatient,
        canResume: (workspaceId, taskId) => modelTasks.ready(workspaceId, taskId),
        contextStatus: actor => identity.modelTaskContextStatus(actor, ['consultation.ask-question', 'consultation.reply.retry']),
        database,
        models,
        personaResponder: () => personaResponderRef,
        commands,
        fhir,
        agentSessions,
        ...(consultationModel === undefined ? {} : { model: consultationModel }),
        ...(recoverableChatCompletions === undefined ? {} : { provider: recoverableChatCompletions }),
        workflow: attachableOutpatient.port,
      })

      const agentOutputScorer = new AgentOutputScorerService({
        accessJudgment: context.ports.tryResolve(ACCESS_JUDGMENT_PORT),
        commands,
        database,
        ensureScoringDependenciesReady: subjectKind => {
          if (!factLedgerAttached) {
            throw new ModuleDisabledError(
              CLINICAL_EVIDENCE_PORT.id,
              'clinical-evidence',
              'Clinical evidence module is disabled',
            )
          }
          if (subjectKind === 'outpatient' && outpatientScopeRef === undefined) {
            throw new ModuleDisabledError(
              OUTPATIENT_SCOPE_LOOKUP_PORT.id,
              'outpatient',
              'Outpatient module is disabled',
            )
          }
          if (subjectKind === 'inpatient' && inpatientScopeRef === undefined) {
            throw new ModuleDisabledError(
              INPATIENT_SCOPE_LOOKUP_PORT.id,
              'inpatient',
              'Inpatient module is disabled',
            )
          }
        },
        factLedger: attachableFactLedger.port,
        outpatientContext: attachableOutpatientContext.port,
        readPort: {
          findOutpatientCasePatientId: (scope, caseId) => {
            if (outpatientScopeRef === undefined) {
              throw new ModuleDisabledError(
                OUTPATIENT_SCOPE_LOOKUP_PORT.id,
                'outpatient',
                'Outpatient module is disabled',
              )
            }
            return outpatientScopeRef.findCaseScopeByCaseId(scope, caseId)?.patientId
          },
          findInpatientAdmissionScope(scope, admissionId) {
            if (inpatientScopeRef === undefined) {
              throw new ModuleDisabledError(
                INPATIENT_SCOPE_LOOKUP_PORT.id,
                'inpatient',
                'Inpatient module is disabled',
              )
            }
            const patientScope = inpatientScopeRef.findAdmissionPatientScope(scope, admissionId)
            const wardScope = inpatientScopeRef.findAdmissionScope(scope, admissionId)
            if (patientScope === undefined || wardScope === undefined) return undefined
            return {
              organization_id: wardScope.organizationId,
              patient_id: patientScope.patientId,
              ward_id: wardScope.wardId,
            }
          },
        },
        telemetry: () => telemetryRef,
      })

      const resolveIntakeTarget = (workspaceId: string): PrevisitRuntimeLlmTarget | undefined => {
        if (previsitModelResolverRef !== undefined) {
          return previsitModelResolverRef.resolveRuntimeLlm(workspaceId, 'intake')
        }
        const serverDefault = providerRegistry.getServerDefaultConfig()
        if (!serverDefault || serverDefault.apiKey.trim().length === 0) return undefined
        return {
          mode: 'live',
          provider: serverDefault.provider,
          modelId: serverDefault.consultationModel ?? serverDefault.defaultModel,
          baseUrl: serverDefault.baseUrl,
          apiKey: serverDefault.apiKey,
          timeoutMs: serverDefault.timeoutMs,
          maxResponseBytes: serverDefault.maxResponseBytes ?? 1_048_576,
          isServerDefault: true,
        }
      }

      const activePrevisitMultiStepProvider: PrevisitMultiStepProvider | undefined = options.previsitMultiStepProvider
        ?? (options.chatCompletionsProvider === undefined
          ? createPrevisitMultiStepRuntimeProvider({
              resolveTarget: resolveIntakeTarget,
              usage: modelUsage,
              resolveFetch: target => providerRegistry.getInferenceFetch(target.isServerDefault === true),
            })
          : undefined)

      const kernelModelExecutionPort: KernelModelExecutionPort = {
        bindPrevisitPatient(workspaceId) {
          const target = options.chatCompletionsProvider ? undefined : resolveIntakeTarget(workspaceId)
          if (target && (target.mode === 'mock' || !target.isServerDefault)) {
            return bindCustomPrevisitPatient(target, {
              usage: modelUsage,
              resolveFetch: () => providerRegistry.getInferenceFetch(false),
            })
          }
          if (!chatCompletions?.supportsUsageAccounting || (!target && !options.chatCompletionsProvider)) return
          const model = target?.modelId ?? recommendationModel ?? 'injected-consultation-model'
          return {
            model,
            async execute(input) {
              input.signal.throwIfAborted()
              const result = await chatCompletions.completeJson({
                ...input, model, schemaName: 'previsit_patient', maxAttempts: 1,
                reasoningEffort: GLM_THINKING_MODEL_PATTERN.test(model) ? 'none' : 'medium',
              })
              input.signal.throwIfAborted()
              return result.content
            },
          }
        },
        executePrevisitTurn: input => agentSessions.executePrevisitTurn(input),
        ...(activePrevisitMultiStepProvider !== undefined ? {
          previsitMultiStepProvider: activePrevisitMultiStepProvider,
          executePrevisitMultiStepTurn: input =>
            agentSessions.executePrevisitMultiStepTurn(input, activePrevisitMultiStepProvider),
        } : {}),
        hasPendingModelTaskStep: (workspaceId, taskId, epoch) =>
          modelTaskRepo.hasPendingStep(workspaceId, taskId, epoch),
        hasPendingModelReplyWait: (scope, attemptId) =>
          modelReplyWaitRepo.hasPending(scope.workspaceId, scope.epoch, attemptId),
        bindModel: (workspaceId, taskId, requestedModel, signal) =>
          models.bind(workspaceId, taskId, requestedModel, signal),
        deferOnError: (event, error, waitUntil) =>
          modelTasks.defer(event, error, waitUntil === 'runtime-restart' ? 'runtime-restart' : undefined),
        createMeteringUnavailableError: () => new ModelUsageControlError('MODEL_METERING_UNAVAILABLE', 'workspace'),
        isOutcomeUnknown: error => modelTaskOutcomeUnknown(error),
        usageControlFailure: error => modelUsageControlFailure(error),
        rawChatCompletions: chatCompletions,
        provider: recoverableChatCompletions,
        recoverableChatCompletions,
        model: recommendationModel,
        recommendationModel,
        investigationModel,
        patientPersonaModel,
        consultationModel,
        aiTimeoutMs,
        createRecommendationSignal: () => AbortSignal.any([generationAbort.signal, AbortSignal.timeout(recommendationTimeoutMs)]),
        createGenerationSignal: (timeoutMs = aiTimeoutMs) =>
          AbortSignal.any([generationAbort.signal, AbortSignal.timeout(timeoutMs)]),
        automaticRetries: workspaceId => modelUsage.automaticRetries(workspaceId),
        canResumeTask: (workspaceId, taskId) => modelTasks.claimable(workspaceId, taskId),
        registerPersonaWaitingReader(reader) {
          personaWaitingReaders.push(reader)
          return () => {
            const index = personaWaitingReaders.indexOf(reader)
            if (index >= 0) personaWaitingReaders.splice(index, 1)
          }
        },
        registerPublicationWaitingReader(reader) {
          publicationWaitingReaders.push(reader)
          return () => {
            const index = publicationWaitingReaders.indexOf(reader)
            if (index >= 0) publicationWaitingReaders.splice(index, 1)
          }
        },
        subscribeModelUsage: listener => modelUsage.subscribe(listener),
        wakePendingModelTasks: () => modelTasks.wake(),
        compactModelUsage: () => {
          modelUsage.compactUsage()
        },
      }

      const ambientRuns = new AmbientRunRepository(database)
      const ambientTrigger = new AmbientTriggerService({
        runs: ambientRuns,
        executeAmbientTurn: input => agentSessions.executeAmbientTurn(input),
        async collectFacts(actor, caseId, detail, signal, collectOptions) {
          const resolver = context.ports.tryResolve(OUTPATIENT_SUBJECT_RESOLVER_PORT)
          const facts = context.ports.tryResolve(VISIT_FACTS_PORT)
          if (resolver && facts) {
            return collectConsultationFacts(this, commands, resolver, facts, actor, caseId, detail, signal, {
              turnStates: ambientRuns,
              isManualRetry: collectOptions?.isManualRetry,
              targetTurnId: collectOptions?.targetTurnId,
              nowIso: collectOptions?.nowIso,
            })
          }
          return undefined
        },
        readVisitFacts(actor, caseId) {
          if (!outpatientPortRef || !clinicalEvidencePortRef) return undefined
          const subject = context.ports.tryResolve(OUTPATIENT_SUBJECT_RESOLVER_PORT)?.resolveOutpatientSubject(actor, caseId)
          if (!subject?.registrationId) return undefined
          return context.ports.tryResolve(VISIT_FACTS_PORT)?.read(actor, {
            patientId: subject.patientId, visitId: subject.registrationId,
          })
        },
        modelExecution: kernelModelExecutionPort,
        now: scope => {
          const clockIso = scope ? businessClock.tryNow(scope) : undefined
          return clockIso ? new Date(clockIso) : new Date()
        },
        resolveOutpatient: () => outpatientPortRef,
        resolveClinicalProposal: () => clinicalProposalPortRef,
        resolveClinicalEvidence: () => clinicalEvidencePortRef,
        resolveCds: () => cdsPortRef,
        resolveVoice: () => undefined,
        resolveResponsibleDoctor: (scope, caseId) => {
          const roleId = outpatientPortRef?.resolveResponsibleDoctorRoleId?.(scope, caseId)
          if (!roleId) return undefined
          return identity.responsibleDoctor(scope, roleId, null)
        },
        readAssistantWorkLog: async (actor, encounterId, caseId) => {
          try {
            const sessionActor = actor.actorKind === 'agent'
              && actor.delegatedSessionId
              && actor.delegatingActorId
              ? { ...actor, actorId: actor.delegatingActorId }
              : actor
            const sessions = await agentSessions.listClinicianSessions(sessionActor, { encounterId })
            const runs = []
            for (const summary of sessions.slice(0, 5)) {
              const sessionDetail = await agentSessions.getClinicianSession(sessionActor, summary.sessionId)
              const assistantMessages = sessionDetail.messages.filter(m => m.role === 'assistant').slice(-6)
              for (const message of assistantMessages) {
                const toolCalls = message.blocks
                  .filter(block => block.type === 'tool-call')
                  .map(block => ({
                    name: block.name,
                    status: block.status === 'done'
                      ? ('done' as const)
                      : (block.status === 'error' || block.isError ? ('error' as const) : ('running' as const)),
                    summary: (block.output ?? '').slice(0, 140) || (block.isError ? '工具执行失败' : '已调用工具'),
                  }))
                const textSummary = message.blocks
                  .filter(block => block.type === 'text')
                  .map(block => block.text.trim())
                  .filter(Boolean)
                  .join(' ')
                  .slice(0, 160)
                runs.push({
                  runId: `assistant:${summary.sessionId}:${message.id}`.slice(0, 128),
                  caseId,
                  source: 'assistant-chat' as const,
                  triggerKind: 'consultation-answer' as const,
                  triggerLabel: '临床助手对话',
                  status: message.streaming
                    ? ('running' as const)
                    : message.errorMessage
                      ? ('failed' as const)
                      : ('completed' as const),
                  startedAt: message.createdAt,
                  ...(!message.streaming ? { finishedAt: message.createdAt } : {}),
                  summary: textSummary || (toolCalls.length > 0 ? `临床助手调用 ${toolCalls.length} 项工具` : '临床助手对话回复'),
                  affectedFields: [],
                  toolCalls,
                  ...(message.errorMessage ? { errorMessage: message.errorMessage.slice(0, 500) } : {}),
                  canRetry: false,
                })
              }
            }
            return runs
          } catch {
            return []
          }
        },
      })

      const agentRuntime = new AgentRuntimeService({
        agentSessions,
        agentOutputScorer,
        artifacts,
        modelUsage,
        modelUsageMeter: modelUsage,
        consultationDialogue,
        visibleCaseReader,
        ambientTrigger,
      })

      const consultationDialoguePort: OutpatientConsultationDialoguePort = {
        ask: input => consultationDialogue.ask(input),
        cancelAttempt: id => consultationDialogue.cancelAttempt(id),
        retryReply: input => consultationDialogue.retryReply(input),
      }

      context.ports.register(AGENT_RUNTIME_PORT, agentRuntime, { providerModuleId: 'agent-runtime' })
      context.ports.register(KERNEL_MODEL_EXECUTION_PORT, kernelModelExecutionPort, {
        providerModuleId: 'agent-runtime',
      })
      context.ports.register(OUTPATIENT_CONSULTATION_DIALOGUE_PORT, consultationDialoguePort, {
        providerModuleId: 'agent-runtime',
      })

      context.mountRoutes('/', createAgentRuntimeRouter({
        identity,
        agentRuntime,
        ...(deploymentPolicy === undefined ? {} : { deploymentPolicy }),
      }))

      return {
        link(linkContext) {
          agentSessions.setActiveAssemblyFilter({
            enabledModules: linkContext.bootedModules,
            worldMode: linkContext.worldMode,
          })
          attachableOutpatient.attach(linkContext.optionalPort(OUTPATIENT_PORT))
          const liveOutpatient = linkContext.isModuleEnabled('outpatient')
            ? linkContext.ports.tryResolve(OUTPATIENT_PORT)
            : undefined
          outpatientPortRef = liveOutpatient
          if (liveOutpatient?.onClinicalEvent) {
            ambientUnsubscribers.push(liveOutpatient.onClinicalEvent(event => {
              ambientTrigger.schedule(event.context, event.caseId, event.kind)
            }))
          }
          clinicalProposalPortRef = linkContext.isModuleEnabled('clinical-proposal')
            ? linkContext.ports.tryResolve(CLINICAL_PROPOSAL_PORT)
            : undefined
          clinicalProposalPortRef?.attachDraftSourceReader?.((actor, caseId, reference) =>
            ambientTrigger.readDraftSourceVersion(actor, caseId, reference))
          cdsPortRef = linkContext.isModuleEnabled('cds')
            ? linkContext.ports.tryResolve(CDS_PORT)
            : undefined
          const proposal = clinicalProposalPortRef
          if (proposal && liveOutpatient) cdsPortRef?.attachAdviceHost?.({
            proposal,
            diagnoses: actor => liveOutpatient.clinicalCatalog(actor).diagnoses,
            readContext(actor, caseId) {
              const complaint = proposal.readDraftChiefComplaint(actor, caseId)
              const detail = liveOutpatient.readAdviceContext(actor, caseId)
              return { ...detail, chiefComplaint: complaint ?? detail.chiefComplaint }
            },
          })
          if (linkContext.isModuleEnabled('clinical-evidence')) {
            const ce = linkContext.ports.tryResolve(CLINICAL_EVIDENCE_PORT)
            clinicalEvidencePortRef = ce
            if (ce !== undefined) {
              attachableFactLedger.attach(ce.factLedger)
              factLedgerAttached = true
              if (ce.onExternalDocumentChanged) {
                ambientUnsubscribers.push(ce.onExternalDocumentChanged(payload => {
                  ambientTrigger.recordExternalDocumentEvent(payload)
                }))
              }
            }
          }
          const inTransactionHooks = linkContext.kernel.inTransactionHooks
          if (inTransactionHooks !== undefined && linkContext.isModuleEnabled('diagnostics')) {
            ambientUnsubscribers.push(
              inTransactionHooks.register(DIAGNOSTICS_REPORT_PUBLISHED_HOOK, {
                subscriberModuleId: 'agent-runtime',
                handler: payload => {
                  queueMicrotask(() => {
                    ambientTrigger.schedule(payload.context, payload.caseId, 'report-published')
                  })
                },
              }),
              inTransactionHooks.register(DIAGNOSTICS_REPORT_VIEWED_HOOK, {
                subscriberModuleId: 'agent-runtime',
                handler: (payload) => {
                  queueMicrotask(() => {
                    ambientTrigger.schedule(payload.context, payload.caseId, 'reports-viewed')
                  })
                },
              }),
            )
          }
          const outpatientCtx = linkContext.ports.tryResolve(CLINICAL_EVIDENCE_OUTPATIENT_CONTEXT_PORT)
          if (outpatientCtx !== undefined) {
            attachableOutpatientContext.attach(outpatientCtx)
          }
          outpatientScopeRef = linkContext.ports.tryResolve(OUTPATIENT_SCOPE_LOOKUP_PORT)
          inpatientScopeRef = linkContext.ports.tryResolve(INPATIENT_SCOPE_LOOKUP_PORT)
          diagnosticsScopeRef = linkContext.ports.tryResolve(DIAGNOSTICS_SCOPE_LOOKUP_PORT)
          pharmacyScopeRef = linkContext.ports.tryResolve(PHARMACY_SCOPE_LOOKUP_PORT)
          billingScopeRef = linkContext.ports.tryResolve(BILLING_SCOPE_LOOKUP_PORT)
          longitudinalScopeRef = linkContext.ports.tryResolve(LONGITUDINAL_SCOPE_LOOKUP_PORT)
          personaResponderRef = linkContext.ports.tryResolve(PATIENT_PERSONA_RESPONDER_PORT)
          telemetryRef = linkContext.ports.tryResolve(AGENT_OUTPUT_TELEMETRY_PORT)
          previsitModelResolverRef = linkContext.ports.tryResolve(PREVISIT_SERVICE_MODEL_RESOLVER_PORT)
          const accessJudgment = linkContext.ports.tryResolve(ACCESS_JUDGMENT_PORT)
          agentOutputScorer.attachAccessJudgment(accessJudgment)
          artifacts.attachAccessJudgment(accessJudgment)
          agentSessions.attachAccessJudgment(accessJudgment)
        },
        start(startContext) {
          assertLiveModuleCredentialsReady({
            moduleId: 'agent-runtime',
            featureName: 'agent-runtime module',
            policyKey: 'byok-model-keys',
            startContext,
            credentials: options.credentials,
            deploymentPolicy: options.deploymentPolicy,
          })
        },
        stop() {
          ambientTrigger.stopAll()
          generationAbort.abort()
        },
        healthCheck: () => ({
          ok: true,
          message: 'Agent runtime module ready',
          details: {
            ownedTableCount: AGENT_RUNTIME_OWNED_TABLES.length,
            artifactsEnabled: agentRuntime.artifacts !== undefined,
            openArtifactEnabled: agentRuntime.openArtifact !== undefined,
            modelUsageEnabled: agentRuntime.modelUsage !== undefined,
          },
        }),
        shutdown: async () => {
          generationAbort.abort()
          try {
            if (closeOnShutdown) {
              await agentRuntime.close()
            }
            await serverChatGuard?.close()
          } finally {
            generationAbort.signal.removeEventListener('abort', onGenerationAbort)
            ambientTrigger.stopAll()
            while (ambientUnsubscribers.length > 0) {
              ambientUnsubscribers.pop()?.()
            }
            outpatientPortRef = undefined
            clinicalProposalPortRef?.attachDraftSourceReader?.(undefined)
            clinicalProposalPortRef = undefined
            clinicalEvidencePortRef = undefined
            cdsPortRef = undefined
            attachableOutpatient.detach()
            attachableFactLedger.detach()
            factLedgerAttached = false
            attachableOutpatientContext.detach()
            outpatientScopeRef = undefined
            inpatientScopeRef = undefined
            diagnosticsScopeRef = undefined
            pharmacyScopeRef = undefined
            billingScopeRef = undefined
            longitudinalScopeRef = undefined
            personaResponderRef = undefined
            telemetryRef = undefined
            previsitModelResolverRef = undefined
            agentOutputScorer.attachAccessJudgment(undefined)
            artifacts.attachAccessJudgment(undefined)
            agentSessions.attachAccessJudgment(undefined)
          }
        },
      }
    },
  }
}

export const agentRuntimeModule: ModuleDefinition = createAgentRuntimeModule()
