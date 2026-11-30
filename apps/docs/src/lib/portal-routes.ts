/**
 * Canonical internal route and deep-link builders for the ClinMesh Docs Portal.
 * All links are base-relative (`/docs/...`, `/ontology/...`) so Rspress `Link`
 * prefixes `DOCS_BASE` (`/clinmesh/`) automatically.
 */

export const PORTAL_ROUTES = {
  landing: '/',
  docsHome: '/docs/',
  entityHub: '/docs/entities',
  glossary: '/docs/glossary',
  roadmap: '/docs/roadmap',
  workflows: '/workflows/',
  ontology: '/ontology/',
  ontologyActions: '/ontology/actions',
  ontologyModels: '/ontology/models',
  architecture: '/architecture/',
  commandMechanism: '/architecture/mechanisms/command-pipeline',
  decisions: '/architecture/decisions/',
  designSystem: '/ui/',
  agentOverview: '/agent/',
  operations: '/agent/operations',
  traces: '/agent/traces',
} as const

export function toEntityHubUrl(entityId: string): string {
  return `${PORTAL_ROUTES.entityHub}?entity=${encodeURIComponent(entityId)}`
}

export function toGlossaryTermUrl(termId: string): string {
  return `${PORTAL_ROUTES.glossary}?term=${encodeURIComponent(termId)}`
}

export function toOntologyObjectUrl(objectId: string, view?: 'lifecycle' | 'graph'): string {
  const params = new URLSearchParams({ object: objectId })
  if (view !== undefined) params.set('view', view)
  return `${PORTAL_ROUTES.ontology}?${params.toString()}`
}

export function toOperationUrl(operationId: string): string {
  return `${PORTAL_ROUTES.operations}?op=${encodeURIComponent(operationId)}`
}

export function toDecisionUrl(decisionId: string): string {
  return `${PORTAL_ROUTES.decisions}?adr=${encodeURIComponent(decisionId)}`
}

export function toActionPlaygroundUrl(params: { readonly fixture?: string; readonly operation?: string }): string {
  const query = new URLSearchParams()
  if (params.fixture !== undefined && params.fixture !== '') query.set('fixture', params.fixture)
  if (params.operation !== undefined && params.operation !== '') query.set('operation', params.operation)
  const qs = query.toString()
  return qs === '' ? PORTAL_ROUTES.ontologyActions : `${PORTAL_ROUTES.ontologyActions}?${qs}`
}

/**
 * Safely reads a URL query parameter on the client without breaking SSR/SSG.
 */
export function readClientQueryParam(name: string): string | null {
  if (typeof window === 'undefined') return null
  return new URLSearchParams(window.location.search).get(name)
}

/**
 * Updates a URL query parameter via `history.replaceState` without full reload.
 */
export function writeClientQueryParam(name: string, value: string | null): void {
  if (typeof window === 'undefined') return
  const url = new URL(window.location.href)
  if (value === null || value === '') {
    url.searchParams.delete(name)
  } else {
    url.searchParams.set(name, value)
  }
  window.history.replaceState(window.history.state, '', url)
}
