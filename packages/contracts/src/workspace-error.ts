import { z } from 'zod'

// Only allow Vite fingerprints and source coordinates, never raw URLs or component props.
export const assetHashSchema = z.base64url().length(8)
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
    '/settings/developer/components', '/settings/developer/reflections', '/settings/developer/canvas',
    '/settings/developer/open-artifact', 'unknown',
  ]),
  build: assetHashSchema.nullable(),
  componentStack: z.array(workspaceFrameSchema).max(24),
  stack: z.array(workspaceFrameSchema).max(24),
})
