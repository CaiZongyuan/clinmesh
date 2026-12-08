import { randomUUID } from 'node:crypto'
import { consultationReplyAttemptSchema, type consultationReplyErrorCodeSchema } from '@clinmesh/contracts/his'
import type { z } from 'zod'
import type { ActorContext, RepositoryContext } from '../../../kernel/index.ts'
import type {
  ConsultationReplyAttemptRow,
  OutpatientConsultationRepository,
} from '../infra/outpatient-consultation-repository.ts'
import type { ConsultationReplyAttempt, OutpatientExternalContextPort } from '../ports.ts'

export type { ConsultationReplyAttempt }

export type ConsultationReplyAttemptsContext = Pick<
  OutpatientExternalContextPort,
  'hasPendingModelReplyWait' | 'runImmediateTransaction'
>

/** Intent identity is separate from the trusted doctor turn that owns the execution. */
export class ConsultationReplyAttempts {
  readonly #consultations: OutpatientConsultationRepository
  readonly #externalContext: ConsultationReplyAttemptsContext

  constructor(
    consultations: OutpatientConsultationRepository,
    externalContext: ConsultationReplyAttemptsContext,
    options: { readonly reconcileOnConstruct?: boolean } = {},
  ) {
    this.#consultations = consultations
    this.#externalContext = externalContext
    if (options.reconcileOnConstruct !== false) {
      this.reconcileInterrupted()
    }
  }

  reconcileInterrupted(): void {
    // Saving the answer and completing the attempt are separate short transactions.
    this.#consultations.markAnsweredExecutingReplyAttemptsSucceeded()
    // There is no provider result lookup: interrupted executions cannot be resumed implicitly.
    for (const row of this.#consultations.listExecutingReplyAttempts()) {
      const scope = { workspaceId: row.workspace_id, epoch: row.epoch }
      if (row.error_code !== 'MODEL_CONTROL_BLOCKED' || !this.#externalContext.hasPendingModelReplyWait(scope, row.attempt_id)) {
        this.#consultations.markReplyAttemptUnknown(scope, row.attempt_id)
      }
    }
  }

  accept(input: {
    context: ActorContext
    operation: 'ask' | 'retry'
    idempotencyKey: string
    encounterId: string
    doctorTurnId: string
    previouslyAccepted: boolean
  }): { attempt: ConsultationReplyAttemptRow; start: boolean } {
    const { context } = input
    return this.#externalContext.runImmediateTransaction(() => {
      const existing = this.#consultations.findReplyAttemptByIntent(
        context,
        context.actorId,
        input.operation,
        input.idempotencyKey,
      )
      if (existing !== undefined) {
        if (existing.doctor_turn_id !== input.doctorTurnId || existing.encounter_id !== input.encounterId) {
          throw new Error('The reply intention has an inconsistent doctor turn')
        }
        return { attempt: existing, start: false }
      }
      let attempt = input.previouslyAccepted
        ? undefined
        : this.#consultations.findExecutingReplyAttemptForTurn(context, input.doctorTurnId)
      const start = attempt === undefined && !input.previouslyAccepted
      if (attempt === undefined) {
        const started = new Date()
        attempt = {
          attempt_id: randomUUID(),
          doctor_turn_id: input.doctorTurnId,
          encounter_id: input.encounterId,
          status: start ? 'executing' : 'unknown',
          started_at: started.toISOString(),
          deadline_at: new Date(started.getTime() + 30_000).toISOString(),
          error_code: start ? null : 'CONSULTATION_REPLY_UNKNOWN',
        }
        this.#consultations.insertReplyAttempt(context, attempt)
      }
      this.#consultations.insertReplyIntent(context, {
        actorId: context.actorId,
        operation: input.operation,
        idempotencyKey: input.idempotencyKey,
        attemptId: attempt.attempt_id,
      })
      return { attempt, start }
    })
  }

  finish(
    context: ActorContext,
    attemptId: string,
    status: 'succeeded' | 'failed' | 'unknown' | 'blocked',
    errorCode: z.infer<typeof consultationReplyErrorCodeSchema> | null,
  ): void {
    this.#consultations.finishReplyAttempt(context, attemptId, status, errorCode)
  }
}

export function consultationReplyProjectionFromRepo(
  consultations: OutpatientConsultationRepository,
  context: RepositoryContext,
  doctorTurnId: string,
) {
  const row = consultations.findLatestReplyAttemptForTurn(context, doctorTurnId)
  if (row === undefined) return undefined
  return consultationReplyAttemptSchema.parse({
    doctorTurnId: row.doctor_turn_id,
    status: row.error_code === 'MODEL_CONTROL_BLOCKED' && row.status === 'executing' ? 'blocked' : row.status,
    startedAt: row.started_at,
    deadlineAt: row.deadline_at,
    ...(row.error_code === null ? {} : { errorCode: row.error_code }),
  })
}
