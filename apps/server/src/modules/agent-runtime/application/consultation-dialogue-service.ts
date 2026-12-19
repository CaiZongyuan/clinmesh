import type { AskPatient } from './ask-patient.ts'
import { strictOutputSchema } from '../../../infrastructure/ai/strict-output.ts'
import { respondAsSimulatedPatient } from './simulated-patient.ts'
import {
  actorKindSchema,
  consultationTurnSchema,
  consultationReplyErrorCodeSchema,
  retryConsultationReplyResponseSchema,
  consultationQuestionResponseSchema,
} from '@clinmesh/contracts/his'
import { isLegacyPatientPersonaContent, type PatientPersonaContent } from '@clinmesh/contracts/scenario'
import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { classifyLlmError, parseLlmHeaders, type ResolvedTurnConfig } from '../../../infrastructure/agents/byok-provider-resolver.ts'
import { ByokSsrfError } from '../../../infrastructure/agents/byok-ssrf-guard.ts'
import { ChatCompletionsError, type JsonChatCompletionsProvider } from '../../../infrastructure/ai/openai-chat-completions.ts'
import {
  CommandReceiptNotFoundError,
  DeploymentPolicyError,
  type ActorContext,
  type ClinMeshDatabase,
  type CommandExecutor,
  type FhirRepository,
} from '../../../kernel/index.ts'
import {
  WorkflowError,
  type ConsultationReplyAttempt,
  type OutpatientPort,
  type PatientPersonaResponderPort,
} from '../../outpatient/index.ts'
import { ModelReplyWaitRepository } from '../infra/model-reply-wait-repository.ts'
import {
  ConsultationDialogueError,
  modelTaskOutcomeUnknown,
  modelUsageControlFailure,
} from '../ports.ts'
import type { AgentSessionService } from './agent-session-service.ts'
import type { GenerationModelBinding } from './generation-model-binding.ts'

export { ConsultationDialogueError }

export type ConsultationDialogueOutpatientPort = Pick<
  OutpatientPort,
  | 'acceptConsultationReplyAttempt'
  | 'appendDoctorConsultationTurn'
  | 'appendPatientConsultationTurn'
  | 'authorizeConsultation'
  | 'humanRoleplay'
  | 'priorConsultationAttempt'
  | 'casePersonaBinding'
  | 'doctorCaseDetail'
  | 'finishConsultationReplyAttempt'
  | 'lastUnansweredDoctorTurn'
  | 'patientTurnAfter'
>

const resumeInputSchema = z.object({
  context: z.object({ actorId: z.string(), actorKind: actorKindSchema.optional(), workspaceId: z.string(), epoch: z.string(), scenarioRunId: z.string(), roleCode: z.string(),
    practitionerId: z.string().optional(), practitionerRoleId: z.string().optional(), organizationId: z.string().optional(),
    locationId: z.string().optional(), agentGrantId: z.string().optional(),
    agentGrantPurpose: z.enum(['assist', 'evaluation']).optional(),
    autoProposalId: z.string().optional(), delegatingActorId: z.string().nullable().optional(),
    delegatedSessionId: z.string().nullable().optional() }).strict(),
  encounterId: z.string(), doctorSequence: z.number().int(), doctorTurnId: z.string(), intentKey: z.string(),
  operation: z.enum(['ask', 'retry']), previouslyAccepted: z.boolean(), idempotencyKey: z.string(),
}).strict()

export const replyOutputSchema = z.object({
  reply: z.string().trim().min(1).max(600),
}).strict()

const dialogueContextTurnLimit = 40

const experiencedSpecimenSchema = z.object({
  collection: z.object({ collectedDateTime: z.string() }).optional(),
  type: z.object({ text: z.string().optional() }).optional(),
})

function parsePatientAgentReply(rawText: string, allowPlainTextFallback: boolean): string {
  const trimmed = rawText.trim()
  const unfenced = trimmed.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim()
  try {
    const parsed: unknown = JSON.parse(unfenced)
    const validated = replyOutputSchema.safeParse(parsed)
    if (validated.success) return validated.data.reply
  } catch {
    if (!allowPlainTextFallback) throw new SyntaxError('Patient reply JSON was invalid')
  }
  if (!allowPlainTextFallback) {
    throw new z.ZodError([])
  }
  if (unfenced.length === 0) {
    throw new ConsultationDialogueError('AI_RESPONSE_INVALID', 'The patient reply was empty')
  }
  return unfenced.slice(0, 600)
}

function mapPiDurableErrorToDialogueError(errorMessage: string): ConsultationDialogueError {
  const classified = classifyLlmError(errorMessage)
  if (classified.code === 'LLM_PROVIDER_UNCONFIGURED') {
    return new ConsultationDialogueError(
      'LLM_PROVIDER_UNCONFIGURED',
      '未配置患者代理模型 API Key。请前往“设置 -> 模型与服务商”配置密钥或开启演示 / Mock 模式。',
      'failed',
    )
  }
  if (classified.code === 'LLM_AUTH_FAILED') {
    return new ConsultationDialogueError('AI_AUTH_FAILED', classified.message, 'failed')
  }
  if (classified.code === 'LLM_TIMEOUT') {
    return new ConsultationDialogueError('AI_TIMEOUT', classified.message, 'unknown')
  }
  return new ConsultationDialogueError('AI_REQUEST_FAILED', classified.message, 'failed')
}

export class ConsultationDialogueService {
  readonly askPatient: AskPatient | undefined
  readonly #commands: CommandExecutor
  readonly #fhir: FhirRepository
  #personaResponder: PatientPersonaResponderPort | undefined
  readonly #resolvePersonaResponder: (() => PatientPersonaResponderPort | undefined) | undefined
  readonly #model: string | undefined
  readonly #models: GenerationModelBinding | undefined
  readonly #provider: JsonChatCompletionsProvider | undefined
  readonly #agentSessions: AgentSessionService | undefined
  readonly #workflow: ConsultationDialogueOutpatientPort
  readonly #patientSessions = new Map<string, Promise<void>>()
  readonly #cancellations = new Map<string, AbortController>()
  readonly #inflight = new Map<string, Promise<ReturnType<ConsultationDialogueOutpatientPort['appendPatientConsultationTurn']>['data']>>()
  readonly #waits: ModelReplyWaitRepository
  readonly #shutdown = new AbortController()
  readonly #database: ClinMeshDatabase
  readonly #canResume: (workspaceId: string, taskId: string) => boolean
  readonly #contextStatus: (context: ActorContext) => string

  constructor(input: {
    askPatient?: AskPatient
    database: ClinMeshDatabase
    personaResponder?: PatientPersonaResponderPort | (() => PatientPersonaResponderPort | undefined) | undefined
    commands: CommandExecutor
    fhir: FhirRepository
    model?: string
    models?: GenerationModelBinding
    provider?: JsonChatCompletionsProvider
    agentSessions?: AgentSessionService
    workflow: ConsultationDialogueOutpatientPort
    canResume?: (workspaceId: string, taskId: string) => boolean
    contextStatus?: (context: ActorContext) => string
  }) {
    this.askPatient = input.askPatient
    this.#database = input.database
    this.#canResume = input.canResume ?? (() => true)
    this.#contextStatus = input.contextStatus ?? (() => 'active')
    this.#commands = input.commands
    this.#fhir = input.fhir
    if (typeof input.personaResponder === 'function') {
      this.#resolvePersonaResponder = input.personaResponder
    } else {
      this.#personaResponder = input.personaResponder
    }
    this.#model = input.model
    this.#models = input.models
    this.#provider = input.provider
    this.#agentSessions = input.agentSessions
    this.#workflow = input.workflow
    this.#waits = new ModelReplyWaitRepository(input.database)
  }

  get configured(): boolean {
    return (this.#provider !== undefined && this.#model !== undefined) || this.#agentSessions !== undefined
  }

  attachPersonaResponder(responder: PatientPersonaResponderPort | undefined): void {
    this.#personaResponder = responder
  }

  async close(): Promise<void> {
    this.#shutdown.abort()
    await Promise.allSettled(this.#inflight.values())
  }

  /** Only proven, pre-dispatch control refusals are candidates for automatic continuation. */
  async resumePending(): Promise<void> {
    if (this.#shutdown.signal.aborted) return
    // Page across the original queue, including refused rows, without chasing new arrivals.
    const end = this.#waits.maxPosition()
    let position = 0
    while (position < end && !this.#shutdown.signal.aborted) {
      const rows = this.#waits.listPage(position, end, 100)
      if (rows.length === 0) break
      for (const row of rows) {
        position = row.position
        const parsed = resumeInputSchema.parse(JSON.parse(row.input_json))
        const {
          actorKind,
          agentGrantId,
          agentGrantPurpose,
          autoProposalId,
          delegatedSessionId,
          delegatingActorId,
          locationId,
          organizationId,
          practitionerId,
          practitionerRoleId,
          ...required
        } = parsed.context
        const context: ActorContext = {
          ...required,
          ...(actorKind === undefined ? {} : { actorKind }),
          ...(agentGrantId === undefined ? {} : { agentGrantId }),
          ...(agentGrantPurpose === undefined ? {} : { agentGrantPurpose }),
          ...(autoProposalId === undefined ? {} : { autoProposalId }),
          ...(delegatedSessionId === undefined ? {} : { delegatedSessionId }),
          ...(delegatingActorId === undefined ? {} : { delegatingActorId }),
          ...(locationId === undefined ? {} : { locationId }),
          ...(organizationId === undefined ? {} : { organizationId }),
          ...(practitionerId === undefined ? {} : { practitionerId }),
          ...(practitionerRoleId === undefined ? {} : { practitionerRoleId }),
        }
        const input = { ...parsed, context }
        if (Date.parse(row.deadline_at) <= Date.now() || this.#contextStatus(context) !== 'active') {
          this.#workflow.finishConsultationReplyAttempt(context, row.attempt_id, 'failed', 'AI_TIMEOUT')
          this.#deleteWait(context, row.attempt_id)
          continue
        }
        try {
          const answered = this.#workflow.patientTurnAfter(context, input.encounterId, input.doctorSequence)
          if (answered !== undefined && answered.turn.source === 'patient-agent') {
            this.#workflow.finishConsultationReplyAttempt(context, row.attempt_id, 'succeeded', null)
            this.#deleteWait(context, row.attempt_id)
            continue
          }
          this.#workflow.authorizeConsultation(context, input.encounterId, input.doctorSequence, row.attempt_id)
        } catch (error) {
          if (!(error instanceof WorkflowError)) throw error
          this.#workflow.finishConsultationReplyAttempt(context, row.attempt_id, 'failed', 'CONSULTATION_REPLY_UNAVAILABLE')
          this.#deleteWait(context, row.attempt_id)
          continue
        }
        if (!this.#canResume(row.workspace_id, row.attempt_id) || this.#inflight.has(row.attempt_id)) continue
        const attempt: ConsultationReplyAttempt = {
          attempt_id: row.attempt_id,
          doctor_turn_id: input.doctorTurnId,
          encounter_id: input.encounterId,
          status: 'executing',
          started_at: new Date().toISOString(),
          deadline_at: row.deadline_at,
          error_code: 'MODEL_CONTROL_BLOCKED',
        }
        await this.#startPatientTurn(input, attempt, undefined).catch(() => undefined)
      }
    }
  }

  #deleteWait(context: ActorContext, attemptId: string): void {
    this.#waits.delete(context.workspaceId, context.epoch, attemptId)
  }

  #previouslyAccepted(context: ActorContext, operation: string, key: string): boolean {
    try {
      this.#commands.readReceipt(context, operation, key)
      return true
    } catch (error) {
      if (error instanceof CommandReceiptNotFoundError) return false
      throw error
    }
  }

  cancelAttempt(attemptId: string) {
    this.#cancellations.get(attemptId)?.abort()
  }

  async ask(input: {
    context: ActorContext
    encounterId: string
    expectedVersions: Record<string, string>
    expectedConsultationVersion: number
    idempotencyKey: string
    message: string
    llmHeaders?: Headers
  }): Promise<z.infer<typeof consultationQuestionResponseSchema>> {
    if (this.#shutdown.signal.aborted) throw this.#attemptError('CONSULTATION_REPLY_UNKNOWN')
    const caseId = this.#workflow.authorizeConsultation(input.context, input.encounterId)
    this.askPatient?.assertActive(input.context, input.encounterId)
    const doctorTurnKey = `${input.idempotencyKey}:doctor-turn`
    const previouslyAccepted = this.#previouslyAccepted(input.context, 'consultation.doctor-turn.append', doctorTurnKey)
    const human = this.#workflow.humanRoleplay(input.context, caseId)
    if (!human && !previouslyAccepted) {
      const binding = this.#workflow.casePersonaBinding(input.context, caseId)
      if (binding !== undefined && isLegacyPatientPersonaContent(binding.content)) {
        throw new ConsultationDialogueError('CONSULTATION_PERSONA_OUTDATED', 'Regenerate the legacy persona before starting a free dialogue consultation')
      }
      this.#agentSessions?.providers.assertClientLlmEndpointOverrides(parseLlmHeaders(input.llmHeaders), input.context.actorId)
    }
    const doctorTurn = this.#workflow.appendDoctorConsultationTurn({
      context: input.context,
      encounterId: input.encounterId,
      expectedConsultationVersion: input.expectedConsultationVersion,
      expectedVersions: input.expectedVersions,
      idempotencyKey: doctorTurnKey,
      message: input.message,
    })
    const completed = previouslyAccepted && this.#previouslyAccepted(input.context, 'consultation.ask-question', input.idempotencyKey)
    const prior = previouslyAccepted && !completed
      ? this.#workflow.priorConsultationAttempt(input.context, 'ask', input.idempotencyKey)
      : undefined
    const existingReply = completed
      ? undefined
      : this.#workflow.patientTurnAfter(input.context, input.encounterId, doctorTurn.data.turn.sequence)
    const simulatedReply = existingReply?.turn.source === 'patient-agent' ? existingReply : undefined
    if (previouslyAccepted && !completed && (
      (human && (prior?.status !== 'succeeded' || simulatedReply === undefined))
      || (simulatedReply === undefined && prior !== undefined && (prior.status === 'failed' || prior.status === 'unknown'))
    )) {
      throw this.#attemptError(prior?.error_code ?? 'CONSULTATION_REPLY_UNKNOWN')
    }
    const answered = completed
      ? undefined
      : simulatedReply ?? (human ? undefined : await this.#generatePatientTurn({
        context: input.context,
        encounterId: input.encounterId,
        doctorSequence: doctorTurn.data.turn.sequence,
        doctorTurnId: doctorTurn.data.turn.id,
        intentKey: input.idempotencyKey,
        operation: 'ask',
        previouslyAccepted,
        idempotencyKey: `reply:${doctorTurn.data.turn.id}`,
      }, input.llmHeaders))
    this.#workflow.authorizeConsultation(input.context, input.encounterId)
    return this.#commands.execute({
      context: input.context,
      dataSchema: consultationQuestionResponseSchema.shape.data,
      expectedVersions: {},
      idempotencyKey: input.idempotencyKey,
      input: {
        encounterId: input.encounterId, expectedVersions: input.expectedVersions,
        expectedConsultationVersion: input.expectedConsultationVersion, message: input.message,
      },
      operation: 'consultation.ask-question',
    }, () => ({
      data: !answered ? { caseId, consultationVersion: doctorTurn.data.consultationVersion,
        doctorTurn: doctorTurn.data.turn, pending: true as const } : { caseId: doctorTurn.data.caseId, consultationVersion: answered.consultationVersion,
        doctorTurn: doctorTurn.data.turn, patientTurn: answered.turn },
      effects: [],
    }))
  }

  async retryReply(input: {
    context: ActorContext
    encounterId: string
    expectedConsultationVersion: number
    idempotencyKey: string
    llmHeaders?: Headers
  }): Promise<z.infer<typeof retryConsultationReplyResponseSchema>> {
    if (this.#shutdown.signal.aborted) throw this.#attemptError('CONSULTATION_REPLY_UNKNOWN')
    const caseId = this.#workflow.authorizeConsultation(input.context, input.encounterId)
    const human = this.#workflow.humanRoleplay(input.context, caseId)
    const previouslyAccepted = this.#previouslyAccepted(input.context, 'consultation.reply.accept', input.idempotencyKey)
    if (!previouslyAccepted) {
      if (human) throw new WorkflowError('WORKFLOW_CONFLICT', '等待患者回答')
      this.#agentSessions?.providers.assertClientLlmEndpointOverrides(parseLlmHeaders(input.llmHeaders), input.context.actorId)
    }
    const accepted = this.#commands.execute({
      context: input.context,
      dataSchema: z.object({ caseId: z.string(), turn: consultationTurnSchema }),
      expectedVersions: {},
      idempotencyKey: input.idempotencyKey,
      input: { encounterId: input.encounterId, expectedConsultationVersion: input.expectedConsultationVersion },
      operation: 'consultation.reply.accept',
    }, () => {
      const pending = this.#workflow.lastUnansweredDoctorTurn(input.context, input.encounterId)
      if (pending === undefined || pending.consultationVersion !== input.expectedConsultationVersion) {
        throw new ConsultationDialogueError('CONSULTATION_REPLY_PENDING', 'Refresh the consultation before retrying the unanswered message')
      }
      return { data: { caseId: pending.caseId, turn: pending.turn }, effects: [] }
    })
    const completed = previouslyAccepted && this.#previouslyAccepted(input.context, 'consultation.reply.retry', input.idempotencyKey)
    if (completed) {
      this.#workflow.authorizeConsultation(input.context, input.encounterId)
      return this.#commands.execute({
        context: input.context,
        dataSchema: retryConsultationReplyResponseSchema.shape.data,
        expectedVersions: {}, idempotencyKey: input.idempotencyKey,
        input: { encounterId: input.encounterId, expectedConsultationVersion: input.expectedConsultationVersion },
        operation: 'consultation.reply.retry',
      }, () => {
        throw this.#attemptError('CONSULTATION_REPLY_UNKNOWN')
      })
    }
    const prior = previouslyAccepted
      ? this.#workflow.priorConsultationAttempt(input.context, 'retry', input.idempotencyKey)
      : undefined
    const existingReply = this.#workflow.patientTurnAfter(input.context, input.encounterId, accepted.data.turn.sequence)
    const simulatedReply = existingReply?.turn.source === 'patient-agent' ? existingReply : undefined
    if (previouslyAccepted && (
      (human && (prior?.status !== 'succeeded' || simulatedReply === undefined))
      || (prior !== undefined && (prior.status === 'failed' || prior.status === 'unknown'))
    )) {
      throw this.#attemptError(prior?.error_code ?? 'CONSULTATION_REPLY_UNKNOWN')
    }
    const answered = simulatedReply
      ?? (await this.#generatePatientTurn({
        context: input.context, encounterId: input.encounterId,
        doctorSequence: accepted.data.turn.sequence, idempotencyKey: `reply:${accepted.data.turn.id}`,
        doctorTurnId: accepted.data.turn.id, intentKey: input.idempotencyKey, operation: 'retry', previouslyAccepted,
      }, input.llmHeaders))
    this.#workflow.authorizeConsultation(input.context, input.encounterId)
    return this.#commands.execute({
      context: input.context,
      dataSchema: retryConsultationReplyResponseSchema.shape.data,
      expectedVersions: {}, idempotencyKey: input.idempotencyKey,
      input: { encounterId: input.encounterId, expectedConsultationVersion: input.expectedConsultationVersion },
      operation: 'consultation.reply.retry',
    }, () => ({
      data: { caseId: accepted.data.caseId, consultationVersion: answered.consultationVersion, patientTurn: answered.turn },
      effects: [],
    }))
  }

  async #generatePatientTurn(
    input: {
      context: ActorContext
      encounterId: string
      doctorSequence: number
      idempotencyKey: string
      doctorTurnId: string
      intentKey: string
      operation: 'ask' | 'retry'
      previouslyAccepted: boolean
    },
    llmHeaders: Headers | undefined,
  ) {
    const { attempt, start } = this.#workflow.acceptConsultationReplyAttempt({
      context: input.context, operation: input.operation, idempotencyKey: input.intentKey,
      encounterId: input.encounterId, doctorTurnId: input.doctorTurnId, previouslyAccepted: input.previouslyAccepted,
    })
    const running = this.#inflight.get(attempt.attempt_id)
    if (running !== undefined) return running
    if (!start) {
      throw this.#attemptError(attempt.error_code ?? 'CONSULTATION_REPLY_UNKNOWN')
    }
    return this.#startPatientTurn(input, attempt, llmHeaders)
  }

  #startPatientTurn(
    input: z.infer<typeof resumeInputSchema> & { context: ActorContext },
    attempt: ConsultationReplyAttempt,
    llmHeaders: Headers | undefined,
  ) {
    const cancellation = new AbortController()
    this.#cancellations.set(attempt.attempt_id, cancellation)
    const signal = AbortSignal.any([
      cancellation.signal, this.#shutdown.signal, AbortSignal.timeout(Math.max(0, Date.parse(attempt.deadline_at) - Date.now())),
    ])
    // pi-durable rejects overlapping submissions for the same encounter. A switch
    // retires the old attempt immediately but its provider can still be unwinding.
    const key = JSON.stringify([input.context.workspaceId, input.context.epoch, input.encounterId])
    const prior = this.#patientSessions.get(key)
    const execute = () => this.#executePatientTurn(input, attempt, signal, llmHeaders)
    const execution = (prior ? this.#untilAborted(signal, () => prior).then(execute) : execute())
      .then(result => {
        this.#workflow.finishConsultationReplyAttempt(input.context, attempt.attempt_id, 'succeeded', null)
        this.#deleteWait(input.context, attempt.attempt_id)
        return result
      }, error => {
        const code = error instanceof ConsultationDialogueError
          ? consultationReplyErrorCodeSchema.safeParse(error.code) : undefined
        const safeCode = code?.success === true ? code.data : 'CONSULTATION_REPLY_UNAVAILABLE'
        if (safeCode === 'MODEL_CONTROL_BLOCKED') {
          // Never serialize BYOK llmHeaders into model_reply_wait SQLite storage.
          const sanitizedResumeInput = resumeInputSchema.parse({
            context: input.context,
            encounterId: input.encounterId,
            doctorSequence: input.doctorSequence,
            doctorTurnId: input.doctorTurnId,
            intentKey: input.intentKey,
            operation: input.operation,
            previouslyAccepted: input.previouslyAccepted,
            idempotencyKey: input.idempotencyKey,
          })
          try {
            this.#database.driver.transaction(() => {
              this.#workflow.finishConsultationReplyAttempt(input.context, attempt.attempt_id, 'blocked', safeCode)
              this.#waits.insertIfAbsent({
                workspaceId: input.context.workspaceId,
                epoch: input.context.epoch,
                attemptId: attempt.attempt_id,
                deadlineAt: attempt.deadline_at,
                inputJson: JSON.stringify(sanitizedResumeInput),
              })
            })()
          } catch (persistenceError) {
            // Retire an existing waiter with the attempt so recovery cannot restart an unknown reply.
            this.#database.driver.transaction(() => {
              this.#deleteWait(input.context, attempt.attempt_id)
              this.#workflow.finishConsultationReplyAttempt(input.context, attempt.attempt_id, 'unknown', 'CONSULTATION_REPLY_UNKNOWN')
            })()
            throw persistenceError
          }
          throw error
        }
        this.#deleteWait(input.context, attempt.attempt_id)
        if (error instanceof DeploymentPolicyError || error instanceof ByokSsrfError) {
          this.#workflow.finishConsultationReplyAttempt(input.context, attempt.attempt_id, 'failed', safeCode)
          throw error
        }
        const unknown = signal.aborted || !(error instanceof ConsultationDialogueError) || error.replyOutcome === 'unknown'
        this.#workflow.finishConsultationReplyAttempt(input.context, attempt.attempt_id, unknown ? 'unknown' : 'failed', safeCode)
        throw error instanceof ConsultationDialogueError ? error : this.#attemptError(safeCode)
      }).finally(() => {
        this.#cancellations.delete(attempt.attempt_id)
        this.#inflight.delete(attempt.attempt_id)
      })
    const settled = execution.then(() => undefined, () => undefined)
    this.#patientSessions.set(key, settled)
    void settled.then(() => {
      if (this.#patientSessions.get(key) === settled) this.#patientSessions.delete(key)
    })
    this.#inflight.set(attempt.attempt_id, execution)
    return execution
  }

  #attemptError(code: z.infer<typeof consultationReplyErrorCodeSchema>) {
    if (code === 'LLM_PROVIDER_UNCONFIGURED') {
      return new ConsultationDialogueError(
        'LLM_PROVIDER_UNCONFIGURED',
        '未配置患者代理模型 API Key。请前往“设置 -> 模型与服务商”配置密钥或开启演示 / Mock 模式。',
        'failed',
      )
    }
    return new ConsultationDialogueError(code, code === 'MODEL_CONTROL_BLOCKED'
      ? 'The patient reply is waiting for model control recovery' : code === 'CONSULTATION_REPLY_UNKNOWN'
      ? 'The patient reply outcome is unknown; explicitly retry to start a new reply'
      : 'Patient reply generation failed; explicitly retry to start a new reply')
  }

  async #executePatientTurn(
    input: {
      context: ActorContext
      encounterId: string
      doctorSequence: number
      idempotencyKey: string
    },
    attempt: ConsultationReplyAttempt,
    signal: AbortSignal,
    llmHeaders: Headers | undefined,
  ) {
    this.askPatient?.assertActive(input.context, input.encounterId)
    const caseId = this.#workflow.authorizeConsultation(input.context, input.encounterId, input.doctorSequence, attempt.attempt_id)
    const binding = this.#workflow.casePersonaBinding(input.context, caseId)
    if (binding === undefined) {
      throw new ConsultationDialogueError(
        'CONSULTATION_CASE_NOT_FOUND',
        'The case has no Patient Persona bound to this consultation',
      )
    }
    if (isLegacyPatientPersonaContent(binding.content)) {
      throw new ConsultationDialogueError(
        'CONSULTATION_PERSONA_OUTDATED',
        'The bound Patient Persona predates free dialogue; regenerate the persona or reset the case',
      )
    }

    const parsedHeaders = parseLlmHeaders(llmHeaders)
    const hasExplicitModelOverride = parsedHeaders.mode === 'mock'
      || parsedHeaders.provider === 'mock'
      || parsedHeaders.apiKey !== undefined
      || (parsedHeaders.mode === 'local' && parsedHeaders.localProviderId !== undefined)
    // The injected provider always uses its configured endpoint.
    const hasLegacyInjectedProvider = !hasExplicitModelOverride
      && this.#provider !== undefined
      && this.#model !== undefined
    const directTurnConfig: ResolvedTurnConfig | null = hasLegacyInjectedProvider
      ? null
      : (this.#agentSessions?.providers.resolveTurnConfig(
          'patient',
          llmHeaders,
          {
            actorId: input.context.actorId,
            ...(this.#model === undefined ? {} : { defaultModelOverride: this.#model }),
          },
        ) ?? null)

    if (!hasLegacyInjectedProvider && directTurnConfig === null) {
      throw new ConsultationDialogueError(
        'LLM_PROVIDER_UNCONFIGURED',
        '未配置患者代理模型 API Key。请前往“设置 -> 模型与服务商”配置密钥或开启演示 / Mock 模式。',
        'failed',
      )
    }

    let reply: string
    const persona = binding.content
    try {
      let modelForInjected: string | undefined
      if (hasLegacyInjectedProvider) {
        this.#agentSessions?.providers.assertClientLlmEndpointOverrides(parsedHeaders, input.context.actorId)
        const defaultModel = this.#model!
        const taskId = `dialogue:${input.context.epoch}:${input.encounterId}:${input.doctorSequence}:${attempt.attempt_id}`
        modelForInjected = await this.#untilAborted(signal, () => this.#models?.bind(input.context.workspaceId, taskId, defaultModel, signal)
          ?? Promise.resolve(defaultModel))
        signal.throwIfAborted()
      }
      reply = await this.#composeReply({
        context: input.context,
        caseId,
        syntheticCaseId: binding.syntheticCaseId,
        persona,
        signal,
        doctorSequence: input.doctorSequence,
        attemptId: attempt.attempt_id,
        directTurnConfig,
        modelForInjected,
      })
    } catch (error) {
      if (error instanceof ConsultationDialogueError || error instanceof DeploymentPolicyError || error instanceof ByokSsrfError) {
        throw error
      }
      if (!modelTaskOutcomeUnknown(error) && modelUsageControlFailure(error) !== undefined) {
        throw new ConsultationDialogueError('MODEL_CONTROL_BLOCKED', 'The saved doctor question is waiting for model control recovery')
      }
      if (modelTaskOutcomeUnknown(error)) {
        let cause: unknown = error
        const seen = new Set<unknown>()
        while (cause instanceof Error && !seen.has(cause)) {
          if (cause instanceof ChatCompletionsError) throw new ConsultationDialogueError(cause.code, 'Patient reply generation outcome is unknown', 'unknown')
          seen.add(cause)
          cause = cause.cause
        }
      }
      if (error instanceof ChatCompletionsError) {
        const unknown = error.code === 'AI_TIMEOUT' || (error.code === 'AI_REQUEST_FAILED' && error.httpStatus === undefined)
        throw new ConsultationDialogueError(error.code, 'Patient reply generation failed; check the ClinMesh model settings and retry',
          unknown ? 'unknown' : 'failed')
      }
      if (error instanceof SyntaxError || error instanceof z.ZodError) {
        throw new ConsultationDialogueError('AI_RESPONSE_INVALID', 'The patient reply did not match the required response format')
      }
      throw new ConsultationDialogueError(
        'CONSULTATION_REPLY_UNKNOWN',
        'The patient reply outcome is unknown; explicitly retry to start a new reply',
      )
    }
    signal.throwIfAborted()
    this.#workflow.authorizeConsultation(input.context, input.encounterId, input.doctorSequence, attempt.attempt_id)
    this.askPatient?.assertActive(input.context, input.encounterId)
    return this.#workflow.appendPatientConsultationTurn({
      context: input.context,
      encounterId: input.encounterId,
      doctorSequence: input.doctorSequence,
      idempotencyKey: input.idempotencyKey,
      message: reply,
      attemptId: attempt.attempt_id,
      personaRevision: binding.revision,
    }).data
  }

  async #untilAborted<T>(signal: AbortSignal, run: () => Promise<T>): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const abort = () => reject(this.#attemptError(this.#shutdown.signal.aborted ? 'CONSULTATION_REPLY_UNKNOWN' : 'AI_TIMEOUT'))
      if (signal.aborted) return abort()
      signal.addEventListener('abort', abort, { once: true })
      void run().then(resolve, reject).finally(() => signal.removeEventListener('abort', abort))
    })
  }

  /**
   * Builds the strictly isolated Patient Agent context payload: contains ONLY Patient Persona,
   * visible prior history, consultation dialogue, and patient-experienced facts.
   * Never includes Case Truth hidden diagnoses/unrevealed labs or Clinician Assistant history.
   */
  #buildIsolatedPatientPayload(
    context: ActorContext,
    caseId: string,
    persona: PatientPersonaContent,
  ) {
    const detail = this.#workflow.doctorCaseDetail(context, caseId)
    // 报告卡是医护工作台自动插入的事件。患者只听到实际说出口的内容。
    const turns = (detail.consultation?.turns ?? []).filter(turn => turn.kind === 'text').slice(-dialogueContextTurnLimit)
    const payload = {
      allergies: detail.allergies,
      dialogue: turns.map(turn => ({ speaker: turn.speaker, text: turn.messageText })),
      // 放射检查只告知“做过哪项检查、何时做的”；所见、印象和报告正文不进入患者模型。
      examinationExperiences: (detail.imagingRequests?.requests ?? []).flatMap(request => (
        request.report === undefined ? [] : [{ examinedAt: request.report.examinedAt, name: request.service.name }]
      )),
      // 签发和医生已阅都不能证明患者已知晓。已告知的内容通过对话进入上下文。
      heldReports: [],
      identity: {
        ...(detail.patient.address === undefined ? {} : { address: detail.patient.address }),
        birthDate: detail.patient.birthDate,
        gender: detail.patient.gender,
        name: detail.patient.name,
      },
      persona,
      // 切片会诊只告知“已受理”：患者知道自己交了既往手术的切片，报告、镜下所见和诊断不进入患者模型。
      slideConsultationsAccepted: (detail.pathologyRequests?.requests ?? []).flatMap(request => (
        request.status === 'issued' || request.status === 'cancelled' ? [] : [{ name: request.service.name }]
      )),
      specimenExperiences: (detail.laboratoryRequests?.requests ?? []).flatMap(request => {
        if (request.report === undefined) return []
        const specimen = experiencedSpecimenSchema.parse(
          this.#fhir.read(context, 'Specimen', request.report.specimenId),
        )
        return specimen.collection === undefined ? [] : [{
          collectedAt: specimen.collection.collectedDateTime,
          type: specimen.type?.text ?? '已采集标本',
        }]
      }),
      triageExperience: detail.triage === undefined ? undefined : {
        chiefComplaintToldByNurse: detail.triage.chiefComplaint,
        measuredVitals: {
          bloodPressureMmHg: detail.triage.bloodPressure,
          oxygenSaturationPct: detail.triage.oxygenSaturationPct,
          pulseBpm: detail.triage.pulseBpm,
          respirationBpm: detail.triage.respirationBpm,
          temperatureC: detail.triage.temperatureC,
        },
      },
    }
    return { detail, payload }
  }

  async #composeReply(input: {
    context: ActorContext
    caseId: string
    syntheticCaseId: string
    persona: PatientPersonaContent
    signal: AbortSignal
    doctorSequence: number
    attemptId: string
    directTurnConfig: ResolvedTurnConfig | null
    modelForInjected: string | undefined
  }): Promise<string> {
    const { context, caseId, syntheticCaseId, persona, signal, doctorSequence, attemptId } = input
    const { detail, payload: isolated } = this.#buildIsolatedPatientPayload(context, caseId, persona)

    const generate = async (
      systemPrompt: string,
      knownConditions: string[],
      usageKind: 'initial' | 'format-repair',
    ): Promise<string> => {
      this.#workflow.authorizeConsultation(context, detail.encounter.id, doctorSequence, attemptId)
      this.askPatient?.assertActive(context, detail.encounter.id)
      const payload = { ...isolated, knownConditions }
      const userPayloadJson = JSON.stringify(payload)
      const requestId = `patient:${attemptId}:${usageKind}:${randomUUID()}`

      if (input.directTurnConfig !== null && this.#agentSessions !== undefined) {
        const result = await this.#untilAborted(signal, () => this.#agentSessions!.executePatientAgentTurn({
          scope: {
            workspaceId: context.workspaceId,
            epoch: context.epoch,
            encounterId: detail.encounter.id,
            caseId,
            patientId: detail.patient.id,
          },
          systemPrompt,
          userPayloadJson,
          requestId,
          turnConfig: input.directTurnConfig!,
          usageKind,
          usageContext: {
            workspaceId: context.workspaceId,
            epoch: context.epoch,
            actorId: context.actorId,
            ...(context.practitionerRoleId === undefined ? {} : { practitionerRoleId: context.practitionerRoleId }),
            taskId: attemptId,
            caseId,
            encounterId: detail.encounter.id,
            stage: input.directTurnConfig!.isByok ? 'byok:reply' : 'reply',
            trigger: 'manual',
            sources: [{ kind: 'turn', id: `${detail.encounter.id}:${doctorSequence}`, relationship: 'trigger' }],
          },
          signal,
        }))
        if (result.stopReason === 'error' || result.stopReason === 'aborted') {
          throw mapPiDurableErrorToDialogueError(result.errorMessage ?? 'Patient agent reply failed')
        }
        return parsePatientAgentReply(result.text, true)
      }

      // Route injected/legacy JsonChatCompletionsProvider through pi-durable Patient Agent session
      // while preserving exact error types, model usage accounting, and schema validation.
      const runInjected = async (): Promise<string> => {
        const result = await this.#provider!.completeJson({
          onBeforeRequest: () => {
            signal.throwIfAborted()
            this.askPatient?.assertActive(context, detail.encounter.id)
            this.#workflow.authorizeConsultation(context, detail.encounter.id, doctorSequence, attemptId)
          },
          usageKind,
          usageContext: {
            workspaceId: context.workspaceId, epoch: context.epoch, actorId: context.actorId,
            taskId: attemptId, caseId, encounterId: detail.encounter.id, stage: 'reply', trigger: 'manual',
            sources: [{ kind: 'turn', id: `${detail.encounter.id}:${doctorSequence}`, relationship: 'trigger' }],
          },
          signal,
          jsonSchema: strictOutputSchema(replyOutputSchema) as Record<string, unknown>,
          model: input.modelForInjected!,
          schemaName: 'patient_dialogue_reply',
          systemPrompt,
          userPayload: payload,
          validate: value => replyOutputSchema.safeParse(value).success,
        })
        return result.content
      }

      if (this.#agentSessions === undefined) {
        const content = await this.#untilAborted(signal, runInjected)
        return parsePatientAgentReply(content, false)
      }

      let capturedError: unknown
      const turnConfig = this.#agentSessions.providers.resolveTurnConfig('patient', undefined, {
        defaultModelOverride: input.modelForInjected!,
        injectedInvocation: async () => {
          try {
            return await runInjected()
          } catch (error) {
            capturedError = error
            throw error
          }
        },
      })
      if (turnConfig === null) {
        throw new ConsultationDialogueError('LLM_PROVIDER_UNCONFIGURED', 'Patient dialogue generation is not configured')
      }

      const result = await this.#untilAborted(signal, () => this.#agentSessions!.executePatientAgentTurn({
        scope: {
          workspaceId: context.workspaceId,
          epoch: context.epoch,
          encounterId: detail.encounter.id,
          caseId,
          patientId: detail.patient.id,
        },
        systemPrompt,
        userPayloadJson,
        requestId,
        turnConfig,
        signal,
      }))
      if (capturedError !== undefined) throw capturedError
      if (result.stopReason === 'error' || result.stopReason === 'aborted') {
        throw mapPiDurableErrorToDialogueError(result.errorMessage ?? 'Patient agent reply failed')
      }
      return parsePatientAgentReply(result.text, false)
    }

    return respondAsSimulatedPatient({
      visit: detail.clinicalHistory?.visitKind === 'follow-up' ? 'follow-up' : 'initial',
      visible: detail.priorFacts, generate,
      leaks: reply => this.#leaksHiddenDiagnosis(context, syntheticCaseId, reply),
    })
  }

  #leaksHiddenDiagnosis(context: ActorContext, syntheticCaseId: string, reply: string): boolean {
    const responder = this.#personaResponder ?? this.#resolvePersonaResponder?.()
    if (responder === undefined) return false
    return responder.leaksHiddenDiagnosis(context, syntheticCaseId, reply)
  }
}
