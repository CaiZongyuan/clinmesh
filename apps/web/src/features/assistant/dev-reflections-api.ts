import {
  agentDevReflectionSettingsSchema,
  listAgentDevReflectionsResponseSchema,
  resolveAgentDevReflectionResponseSchema,
  type ResolveAgentDevReflectionRequest,
  type UpdateAgentDevReflectionSettingsRequest,
} from '@clinmesh/contracts/agent-sessions'
import { z } from 'zod'
import { apiGet, apiMutation } from '../../shell/api-client.ts'

export const devReflectionQueryKeys = {
  root: () => ['dev-reflections'] as const,
  list: (statusFilter: 'all' | 'pending' | 'saved' | 'dismissed') =>
    ['dev-reflections', statusFilter] as const,
} as const

const devReflectionSettingsEnvelopeSchema = z.object({
  settings: agentDevReflectionSettingsSchema,
}).strict()

export function listAgentDevReflections(
  status: 'all' | 'pending' | 'saved' | 'dismissed' = 'all',
  signal?: AbortSignal,
) {
  const suffix = status === 'all' ? '' : `?status=${encodeURIComponent(status)}`
  return apiGet(`/api/agents/dev-reflections${suffix}`, listAgentDevReflectionsResponseSchema, signal)
}

export function updateAgentDevReflectionSettings(input: UpdateAgentDevReflectionSettingsRequest) {
  return apiMutation(
    '/api/agents/dev-reflections/settings',
    devReflectionSettingsEnvelopeSchema,
    input,
    { method: 'PATCH' },
  )
}

export function resetAgentDevReflectionSettings() {
  return apiMutation(
    '/api/agents/dev-reflections/settings/reset',
    devReflectionSettingsEnvelopeSchema,
    {},
  )
}

export function resolveAgentDevReflection(
  sessionId: string,
  reflectionId: string,
  input: ResolveAgentDevReflectionRequest,
) {
  return apiMutation(
    `/api/agents/sessions/${encodeURIComponent(sessionId)}/dev-reflections/${encodeURIComponent(reflectionId)}`,
    resolveAgentDevReflectionResponseSchema,
    input,
  )
}
