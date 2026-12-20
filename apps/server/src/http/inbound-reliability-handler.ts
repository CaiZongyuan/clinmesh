import {
  inboundBackfillTriggerRequestSchema,
  inboundBackfillTriggerResponseSchema,
  inboundDeadLetterDiscardRequestSchema,
  inboundDeadLetterDiscardResponseSchema,
  inboundDeadLetterRetryRequestSchema,
  inboundDeadLetterRetryResponseSchema,
  inboundDeadLettersListInputSchema,
  inboundDeadLettersListResponseSchema,
  inboundSourcesListInputSchema,
  inboundSourcesListResponseSchema,
} from '@clinmesh/contracts/inbound-reliability'
import type { Context } from 'hono'
import { z } from 'zod'
import {
  CommandConflictError,
  InboundReliabilityError,
  WorkspaceContextError,
  resolveActorKind,
  type InboundReliabilityPort,
} from '../kernel/index.ts'
import { IdentityError } from '../modules/identity/index.ts'
import type { IdentityPort } from '../modules/identity/ports.ts'
import {
  apiErrorBody,
  invalidInputResponse,
  requestIdempotencyKey,
} from './http-helpers.ts'

const deadLetterIdParamSchema = z.string().trim().min(1).max(128)

function parseOptionalNonNegativeIntQuery(raw: string | undefined): number | undefined {
  if (raw === undefined || raw === '') return undefined
  if (!/^\d+$/.test(raw)) {
    throw new z.ZodError([{
      code: 'custom',
      message: 'Expected non-negative integer query parameter',
      path: [],
    }])
  }
  return Number(raw)
}

function handleInboundReliabilityHttpError(context: Context, error: unknown, invalidInputMessage?: string) {
  if (error instanceof SyntaxError || error instanceof z.ZodError) {
    return invalidInputResponse(context, invalidInputMessage)
  }
  if (error instanceof IdentityError) {
    return context.json(apiErrorBody(context, error.code, error.message), error.status)
  }
  if (error instanceof InboundReliabilityError) {
    return context.json(apiErrorBody(context, error.code, error.message), error.status)
  }
  if (error instanceof CommandConflictError || error instanceof WorkspaceContextError) {
    return context.json(apiErrorBody(context, error.code, error.message), 409)
  }
  throw error
}

export interface InboundReliabilityHandlers {
  readonly listSources: (context: Context) => Promise<Response>
  readonly listDeadLetters: (context: Context) => Promise<Response>
  readonly triggerBackfill: (context: Context) => Promise<Response>
  readonly retryDeadLetter: (context: Context) => Promise<Response>
  readonly discardDeadLetter: (context: Context) => Promise<Response>
}

export function createInboundReliabilityHandlers(
  identity: IdentityPort,
  inboundReliability: InboundReliabilityPort,
): InboundReliabilityHandlers {
  return {
    async listSources(context: Context): Promise<Response> {
      try {
        const actor = await identity.resolveRequestActor(
          context.req.raw.headers,
          context.req.raw.method,
          context.req.path,
        )
        const rawQuery = context.req.query()
        const query = inboundSourcesListInputSchema.parse({
          ...(rawQuery.portKey === undefined || rawQuery.portKey === '' ? {} : { portKey: rawQuery.portKey }),
          ...(rawQuery.sourceSystem === undefined || rawQuery.sourceSystem === ''
            ? {}
            : { sourceSystem: rawQuery.sourceSystem }),
        })
        return context.json(inboundSourcesListResponseSchema.parse(
          inboundReliability.listSources(
            { workspaceId: actor.workspaceId, epoch: actor.epoch },
            query,
          ),
        ))
      } catch (error) {
        return handleInboundReliabilityHttpError(context, error, 'The inbound sources query is invalid')
      }
    },

    async listDeadLetters(context: Context): Promise<Response> {
      try {
        const actor = await identity.resolveRequestActor(
          context.req.raw.headers,
          context.req.raw.method,
          context.req.path,
        )
        const rawQuery = context.req.query()
        const limit = parseOptionalNonNegativeIntQuery(rawQuery.limit)
        const offset = parseOptionalNonNegativeIntQuery(rawQuery.offset)
        const query = inboundDeadLettersListInputSchema.parse({
          ...(rawQuery.portKey === undefined || rawQuery.portKey === '' ? {} : { portKey: rawQuery.portKey }),
          ...(rawQuery.sourceSystem === undefined || rawQuery.sourceSystem === ''
            ? {}
            : { sourceSystem: rawQuery.sourceSystem }),
          ...(rawQuery.status === undefined || rawQuery.status === '' ? {} : { status: rawQuery.status }),
          ...(limit === undefined ? {} : { limit }),
          ...(offset === undefined ? {} : { offset }),
        })
        return context.json(inboundDeadLettersListResponseSchema.parse(
          inboundReliability.listDeadLetters(
            { workspaceId: actor.workspaceId, epoch: actor.epoch },
            query,
          ),
        ))
      } catch (error) {
        return handleInboundReliabilityHttpError(context, error, 'The inbound dead-letter query is invalid')
      }
    },

    async triggerBackfill(context: Context): Promise<Response> {
      try {
        identity.assertTrustedMutation(context.req.raw.headers)
        const actor = await identity.resolveRequestActor(
          context.req.raw.headers,
          context.req.raw.method,
          context.req.path,
        )
        const idempotencyKey = requestIdempotencyKey(context)
        const body = inboundBackfillTriggerRequestSchema.parse(await context.req.json())
        const result = await inboundReliability.triggerBackfill({
          context: actor,
          portKey: body.input.portKey,
          sourceSystem: body.input.sourceSystem,
          ...(body.input.fromSequence === undefined ? {} : { fromSequence: body.input.fromSequence }),
          ...(body.input.toSequence === undefined ? {} : { toSequence: body.input.toSequence }),
          ...(body.input.sourceId === undefined ? {} : { sourceId: body.input.sourceId }),
          ...(body.input.reason === undefined ? {} : { reason: body.input.reason }),
          idempotencyKey,
        })
        return context.json(inboundBackfillTriggerResponseSchema.parse(result))
      } catch (error) {
        return handleInboundReliabilityHttpError(context, error, 'The inbound backfill request is invalid')
      }
    },

    async retryDeadLetter(context: Context): Promise<Response> {
      try {
        identity.assertTrustedMutation(context.req.raw.headers)
        const actor = await identity.resolveRequestActor(
          context.req.raw.headers,
          context.req.raw.method,
          context.req.path,
        )
        const idempotencyKey = requestIdempotencyKey(context)
        const deadLetterId = deadLetterIdParamSchema.parse(context.req.param('deadLetterId'))
        const body = inboundDeadLetterRetryRequestSchema.parse(await context.req.json())
        const result = await inboundReliability.retryDeadLetter({
          context: actor,
          deadLetterId,
          ...(body.input.sourceId === undefined ? {} : { sourceId: body.input.sourceId }),
          ...(body.input.note === undefined ? {} : { note: body.input.note }),
          idempotencyKey,
        })
        return context.json(inboundDeadLetterRetryResponseSchema.parse(result))
      } catch (error) {
        return handleInboundReliabilityHttpError(context, error, 'The dead-letter retry request is invalid')
      }
    },

    async discardDeadLetter(context: Context): Promise<Response> {
      try {
        identity.assertTrustedMutation(context.req.raw.headers)
        const actor = await identity.resolveRequestActor(
          context.req.raw.headers,
          context.req.raw.method,
          context.req.path,
        )
        if (resolveActorKind(actor) !== 'human') {
          throw new InboundReliabilityError(
            'OPERATION_IDENTITY_NOT_ALLOWED',
            'Operation inbound.dead-letter.discard requires a human administrator (agents and system principals are forbidden)',
            403,
          )
        }
        const idempotencyKey = requestIdempotencyKey(context)
        const deadLetterId = deadLetterIdParamSchema.parse(context.req.param('deadLetterId'))
        const body = inboundDeadLetterDiscardRequestSchema.parse(await context.req.json())
        const result = inboundReliability.discardDeadLetter({
          context: actor,
          deadLetterId,
          resolutionNote: body.input.resolutionNote,
          idempotencyKey,
        })
        return context.json(inboundDeadLetterDiscardResponseSchema.parse(result))
      } catch (error) {
        return handleInboundReliabilityHttpError(context, error, 'The dead-letter discard request is invalid')
      }
    },
  }
}
