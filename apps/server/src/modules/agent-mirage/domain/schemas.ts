import { z } from 'zod'

export const MAX_MIRAGE_COMMAND_LENGTH = 4_096

export type AgentMirageErrorStatus = 400 | 401 | 403 | 404 | 409 | 500 | 503

export class AgentMirageError extends Error {
  readonly code: string
  readonly status: AgentMirageErrorStatus
  readonly details?: Record<string, unknown>

  constructor(
    code: string,
    message: string,
    status: AgentMirageErrorStatus,
    details?: Record<string, unknown>,
  ) {
    super(message)
    this.name = 'AgentMirageError'
    this.code = code
    this.status = status
    if (details !== undefined) this.details = details
  }
}

export const agentMirageExecRequestSchema = z.object({
  command: z
    .string()
    .trim()
    .min(1, 'Mirage shell command must not be empty')
    .max(MAX_MIRAGE_COMMAND_LENGTH, `Mirage shell command must not exceed ${MAX_MIRAGE_COMMAND_LENGTH} characters`)
    .refine(
      value => !value.includes('\0'),
      'Mirage shell command must not contain NUL bytes',
    ),
  encounterId: z.string().trim().min(1).max(128).optional(),
  caseId: z.string().trim().min(1).max(128).optional(),
  approvalToken: z.string().trim().min(16).max(256).optional(),
}).strict()

export type AgentMirageExecRequest = z.infer<typeof agentMirageExecRequestSchema>

export const agentMirageApprovalRequestSchema = z.object({
  operationId: z.string().trim().min(1).max(128),
  params: z.record(z.string(), z.unknown()).optional(),
  query: z.record(z.string(), z.unknown()).optional(),
  body: z.record(z.string(), z.unknown()).optional(),
  reason: z.string().trim().min(1).max(512).optional(),
}).strict()

export type AgentMirageApprovalRequest = z.infer<typeof agentMirageApprovalRequestSchema>
