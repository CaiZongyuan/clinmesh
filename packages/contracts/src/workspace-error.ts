import { z } from 'zod'

// Only allow Vite fingerprints and source coordinates, never raw URLs or component props.
export const WEB_BUILD_VERSION_HEADER = 'X-ClinMesh-Web-Build' as const
export const assetHashSchema = z.base64url().length(8)

export function parseAssetHashFromPath(path: string): string | null {
  if (!path.endsWith('.js') || path.at(-12) !== '-') return null
  return assetHashSchema.safeParse(path.slice(-11, -3)).data ?? null
}
export const workspaceFrameSchema = z.strictObject({
  chunk: assetHashSchema,
  line: z.int().positive().max(10_000_000),
  column: z.int().positive().max(10_000_000),
})
export const workspaceErrorSchema = z.strictObject({
  type: z.enum(['Error', 'TypeError', 'RangeError', 'ReferenceError', 'SyntaxError', 'URIError', 'AggregateError', 'UnknownError']),
  message: z.enum([
    'Failed to fetch dynamically imported module', 'Unable to preload CSS',
    'Cannot read properties of undefined', 'Cannot read properties of null',
    'Maximum call stack size exceeded', 'Minified React error', 'Render error',
  ]),
  route: z.enum([
    '/', '/scenario-data', '/registration', '/triage', '/consultation', '/care-operations',
    '/billing', '/pharmacy', '/inpatient', '/chat', '/agents', '/research', '/settings',
    '/settings/shortcuts', '/settings/models', '/settings/model-usage', '/settings/modules',
    '/settings/agent-write-approval', '/settings/staff', '/settings/remotes',
    'unknown',
  ]),
  build: assetHashSchema.nullable(),
  componentStack: z.array(workspaceFrameSchema).max(24),
  stack: z.array(workspaceFrameSchema).max(24),
})
