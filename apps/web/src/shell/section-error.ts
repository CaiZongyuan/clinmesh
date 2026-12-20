import { assetHashSchema, workspaceErrorSchema, workspaceFrameSchema } from '@clinmesh/contracts/workspace-error'
import { resolveApiPath } from './api-transport.ts'
import { buildPractitionerRoleHeader } from './page-practitioner-role.ts'

const importFailure = 'Failed to fetch dynamically imported module'
const cssFailure = 'Unable to preload CSS'
const reloadKey = 'clinmesh.workspace-reload:v1'

function assetHash(path: string) {
  if (!path.endsWith('.js') || path.at(-12) !== '-') return null
  return assetHashSchema.safeParse(path.slice(-11, -3)).data ?? null
}

function buildVersion() {
  const entry = document.querySelector<HTMLScriptElement>('script[type="module"][src*="/assets/main-"]')
  return entry ? assetHash(entry.src) : null
}

function frames(stack?: string | null) {
  if (!stack) return []
  const result = []
  const prefix = window.location.origin + '/assets/'
  for (const frame of stack.split('\n', 80)) {
    const offset = frame.lastIndexOf(prefix)
    if (offset < 0) continue
    const [path, line, column] = frame.slice(offset + prefix.length).split(')')[0]!.split(':')
    const parsed = workspaceFrameSchema.safeParse({
      chunk: assetHash(path ?? ''), line: Number(line), column: Number(column),
    })
    if (parsed.success) result.push(parsed.data)
    if (result.length === 24) break
  }
  return result
}

export function moduleFailure(error: unknown) {
  if (!(error instanceof Error) || typeof error.message !== 'string') return null
  if (error instanceof TypeError && (
    error.message.startsWith(importFailure + ':')
    || error.message.startsWith('error loading dynamically imported module:')
    || error.message === 'Importing a module script failed.'
  )) return importFailure
  return error.message.startsWith(cssFailure + ' for ') ? cssFailure : null
}

export async function reportSectionError(error: unknown, componentStack?: string | null) {
  const cause = error instanceof Error ? error : undefined
  const { type, route, message } = workspaceErrorSchema.shape
  const report = workspaceErrorSchema.parse({
    type: type.safeParse(cause?.name).data ?? 'UnknownError',
    message: moduleFailure(error) ?? message.options.find(text => cause?.message.startsWith(text)) ?? 'Render error',
    route: route.safeParse(location.pathname).data ?? 'unknown',
    build: buildVersion(),
    componentStack: frames(componentStack),
    stack: frames(cause?.stack),
  })
  await fetch(resolveApiPath('/api/his/v1/workspace/errors', 'POST'), {
    method: 'POST', keepalive: true, referrerPolicy: 'no-referrer',
    headers: { 'content-type': 'application/json', ...buildPractitionerRoleHeader() },
    body: JSON.stringify(report),
  })
}

export function reloadOnce() {
  try {
    const version = buildVersion() ?? 'unknown'
    if (sessionStorage.getItem(reloadKey) === version) return
    sessionStorage.setItem(reloadKey, version)
  } catch {
    // Without a persistent guard only an explicit user retry is safe.
    return
  }
  location.reload()
}
