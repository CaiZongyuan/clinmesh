import { registerClockCalibration } from './infra/clock-calibration.ts'
import type { Server as HttpServer } from 'node:http'
import { ambientSegmentReference } from '@clinmesh/contracts/clinical-proposal'
import { AGENT_RUNTIME_PORT, type AgentRuntimePort } from '../agent-runtime/ports.ts'
import { CLINICAL_PROPOSAL_PORT, type ClinicalProposalPort } from '../clinical-proposal/ports.ts'
import { CLINICAL_REPORTED_FACTS_PORT } from '../clinical-evidence/ports.ts'
import { AmbientRepository } from './infra/ambient-repository.ts'
import {
  PREVISIT_SERVICE_MODEL_RESOLVER_PORT,
  assertLiveModuleCredentialsReady,
  type ActorContext,
  type DeploymentPolicyGuard,
  type ModuleDefinition,
  type PrevisitRuntimeVoiceTarget,
  type PrevisitServiceModelResolverPort,
  type ServerCredentialStorePort,
} from '../../kernel/index.ts'
import { IDENTITY_PORT, PATIENT_CHANNEL_PORT, type IdentityPort, type PatientChannelPort } from '../identity/ports.ts'
import { OUTPATIENT_SCOPE_LOOKUP_PORT } from '../outpatient/ports.ts'
import { AmbientScribeService } from './application/ambient-scribe.ts'
import { VoiceService, type VoiceServiceOptions } from './application/voice-service.ts'
import { attachVoiceSttWebSocket, createVoiceRouter } from './http/routes.ts'
import { VOICE_PORT, type VoicePort } from './ports.ts'

export interface CreateVoiceSelfAssembleOptions extends VoiceServiceOptions {
  readonly voice?: undefined
  readonly onAttach?: (port: VoicePort) => void
  readonly onDetach?: () => void
}

export interface CreateVoiceInjectedOptions {
  readonly voice: VoicePort
  readonly config?: undefined
  readonly limits?: undefined
  readonly connectUpstream?: undefined
  readonly sttProvider?: undefined
  readonly ttsProvider?: undefined
  readonly deploymentPolicy?: DeploymentPolicyGuard | undefined
  readonly credentials?: ServerCredentialStorePort | undefined
  readonly now?: undefined
  readonly onAttach?: (port: VoicePort) => void
  readonly onDetach?: () => void
}

export type CreateVoiceModuleOptions = CreateVoiceSelfAssembleOptions | CreateVoiceInjectedOptions

const VOICE_MODULE_METADATA = {
  id: 'voice',
  registerClockCalibration,
  layer: 4,
  tier: 'optional',
  worlds: ['sandbox', 'live'],
  requires: ['identity'],
  ownedTables: ['ambient_scribe_session', 'ambient_scribe_segment'],
  providesPorts: [VOICE_PORT],
  consumesPorts: [IDENTITY_PORT],
} as const satisfies Omit<ModuleDefinition, 'register'>

function createAmbientReviewReader(ambient: AmbientScribeService) {
  return {
    readAmbientScribe: (actor: ActorContext, caseId: string) => {
      try {
        return ambient.readForEncounterReview(actor, caseId)
      } catch (error) {
        const status = error && typeof error === 'object' && 'status' in error && typeof error.status === 'number'
          ? error.status
          : undefined
        if (status !== 403 && status !== 404) {
          console.warn('[voice] readForEncounterReview failed:', error instanceof Error ? error.name : 'UNKNOWN')
        }
        return undefined
      }
    },
    onAmbientSegmentSaved: (listener: (payload: { readonly actor: ActorContext; readonly caseId: string }) => void) =>
      ambient.onSegmentSaved(listener),
  }
}

function bindVoicePort(
  voice: VoicePort,
  deploymentPolicy?: DeploymentPolicyGuard,
  ambient?: AmbientScribeService,
  patientChannel?: PatientChannelPort,
  resolvePrevisitVoice?: (workspaceId: string, capability: 'stt' | 'tts') => PrevisitRuntimeVoiceTarget,
): VoicePort {
  if (voice.attachSttWebSocket !== undefined) return voice
  return {
    limiter: voice.limiter,
    getConfig: overrides => voice.getConfig(overrides),
    synthesize: (request, overrides, signal) => voice.synthesize(request, overrides, signal),
    ...(voice.transcribeFile ? { transcribeFile: voice.transcribeFile.bind(voice) } : {}),
    openSttSession: input => voice.openSttSession(input),
    attachSttWebSocket: (server: HttpServer, identity: IdentityPort) => (
      attachVoiceSttWebSocket(server, { identity, voice, patientChannel, deploymentPolicy, ambient, resolvePrevisitVoice })
    ),
    ...(ambient ? createAmbientReviewReader(ambient) : {}),
  }
}

export function createVoiceModule(options: CreateVoiceModuleOptions = {}): ModuleDefinition {
  return {
    ...VOICE_MODULE_METADATA,
    register(context) {
      const identity = context.ports.resolve(IDENTITY_PORT)
      const patientChannel = context.ports.tryResolve?.(PATIENT_CHANNEL_PORT)
      const rawVoice = options.voice ?? new VoiceService({
        config: options.config,
        limits: options.limits,
        connectUpstream: options.connectUpstream,
        sttProvider: options.sttProvider,
        ttsProvider: options.ttsProvider,
        deploymentPolicy: options.deploymentPolicy ?? context.deploymentPolicy,
        credentials: options.credentials ?? context.credentials,
        now: options.now,
      })
      let previsitVoiceResolver: PrevisitServiceModelResolverPort | undefined
      const resolvePrevisitVoice = (workspaceId: string, capability: 'stt' | 'tts'): PrevisitRuntimeVoiceTarget =>
        previsitVoiceResolver?.resolveRuntimeVoice(workspaceId, capability) ?? { mode: 'inherit' }
      const ambient = context.unitOfWork && new AmbientScribeService(context.unitOfWork, (actor, caseId) =>
        context.ports.tryResolve(OUTPATIENT_SCOPE_LOOKUP_PORT)?.isActiveResponsibleCase(actor, caseId) === true)
      const boundVoice = bindVoicePort(rawVoice, options.deploymentPolicy ?? context.deploymentPolicy, ambient, patientChannel, resolvePrevisitVoice)
      context.ports.register(VOICE_PORT, boundVoice, { providerModuleId: 'voice' })

      context.mountRoutes('/', createVoiceRouter({
        identity,
        voice: boundVoice,
        patientChannel,
        ambient,
        resolvePrevisitVoice,
      }))
      options.onAttach?.(boundVoice)

      let closed = false
      let proposal: ClinicalProposalPort | undefined
      let agentRuntime: AgentRuntimePort | undefined
      return {
        link({ ports, unitOfWork }) {
          previsitVoiceResolver = ports.tryResolve(PREVISIT_SERVICE_MODEL_RESOLVER_PORT)
          proposal = ports.tryResolve(CLINICAL_PROPOSAL_PORT)
          agentRuntime = ports.tryResolve(AGENT_RUNTIME_PORT)
          if (ambient && agentRuntime?.attachAmbientVoiceReader) {
            agentRuntime.attachAmbientVoiceReader(createAmbientReviewReader(ambient))
          }
          const facts = ports.tryResolve(CLINICAL_REPORTED_FACTS_PORT)
          const cases = ports.tryResolve(OUTPATIENT_SCOPE_LOOKUP_PORT)
          if (!unitOfWork || !facts || !cases) return
          const repository = new AmbientRepository(unitOfWork.database.driver)
          proposal?.attachAmbientSource?.({
            resolve(actor, subject, locator) {
              if (cases.findCaseScopeByCaseId(actor, subject.subjectId)?.patientId !== subject.patientId
                || !cases.isActiveResponsibleCase(actor, subject.subjectId)) return undefined
              return repository.resolve(actor, subject.subjectId, locator)
            },
            register(actor, subject, source) {
              return repository.registerOnce(actor, source, () => {
                const fact = facts.registerInCurrentTransaction(actor, {
                  patientId: subject.patientId, subjectId: subject.subjectId, subjectKind: 'outpatient',
                  sourceSystemId: 'clinmesh-ambient-scribe', sourceReference: ambientSegmentReference(source),
                  sourceVersion: source.streamId, sourceItemKey: 'transcript', institutionScope: 'local',
                  category: source.examLane ? 'examination' : 'bedside-questionnaire', presence: 'present',
                  itemCode: { system: 'urn:clinmesh:ambient-scribe', code: source.examLane ? 'exam' : 'history',
                    display: source.examLane ? '口述查体' : '听写陈述' },
                  value: { rawText: source.text, normalizedValue: null },
                  effectiveAt: new Date(unitOfWork.businessClock.tryNow(actor)!).toISOString(),
                })
                return { factId: fact.reportedFactId, sourceReference: fact.sourceReference, sourceVersion: fact.sourceVersion }
              })
            },
          })
        },
        start(startContext) {
          assertLiveModuleCredentialsReady({
            moduleId: 'voice',
            featureName: 'voice module',
            policyKey: 'cloud-and-browser-voice',
            startContext,
            credentials: options.credentials,
            deploymentPolicy: options.deploymentPolicy,
          })
        },
        healthCheck: () => {
          const config = boundVoice.getConfig()
          return {
            ok: true,
            message: 'Voice optional module ready',
            details: {
              sttProvider: config.sttProvider,
              ttsProvider: config.ttsProvider,
              sttAvailable: config.sttAvailable,
              ttsAvailable: config.ttsAvailable,
            },
          }
        },
        close: () => {
          if (closed) return
          closed = true
          previsitVoiceResolver = undefined
          proposal?.attachAmbientSource?.(undefined)
          agentRuntime?.attachAmbientVoiceReader?.(undefined)
          options.onDetach?.()
        },
      }
    },
  }
}

export const voiceModule: ModuleDefinition = {
  ...VOICE_MODULE_METADATA,
  register(context) {
    let previsitVoiceResolver: PrevisitServiceModelResolverPort | undefined
    const resolvePrevisitVoice = (workspaceId: string, capability: 'stt' | 'tts'): PrevisitRuntimeVoiceTarget =>
      previsitVoiceResolver?.resolveRuntimeVoice(workspaceId, capability) ?? { mode: 'inherit' }
    const identity = context.ports.resolve(IDENTITY_PORT)
    const patientChannel = context.ports.tryResolve(PATIENT_CHANNEL_PORT)
    const voice = context.ports.has(VOICE_PORT)
      ? context.ports.resolve(VOICE_PORT)
      : bindVoicePort(
          new VoiceService({ deploymentPolicy: context.deploymentPolicy, credentials: context.credentials }),
          context.deploymentPolicy,
          undefined,
          patientChannel,
          resolvePrevisitVoice,
        )
    if (!context.ports.has(VOICE_PORT)) {
      context.ports.register(VOICE_PORT, voice, { providerModuleId: 'voice' })
    }

    context.mountRoutes('/', createVoiceRouter({
      identity,
      voice,
      patientChannel,
      resolvePrevisitVoice,
    }))

    return {
      link({ ports }) {
        previsitVoiceResolver = ports.tryResolve(PREVISIT_SERVICE_MODEL_RESOLVER_PORT)
      },
      start(startContext) {
        assertLiveModuleCredentialsReady({
          moduleId: 'voice',
          featureName: 'voice module',
          policyKey: 'cloud-and-browser-voice',
          startContext,
        })
      },
      healthCheck: () => {
        const config = voice.getConfig()
        return {
          ok: true,
          message: 'Voice optional module ready',
          details: {
            sttProvider: config.sttProvider,
            ttsProvider: config.ttsProvider,
            sttAvailable: config.sttAvailable,
            ttsAvailable: config.ttsAvailable,
          },
        }
      },
    }
  },
}
