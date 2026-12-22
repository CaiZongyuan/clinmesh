import type {
  DecisionGitHubRef,
  DecisionRecord,
  DecisionSections,
  DecisionsProjection,
} from '../../scripts/extractors/extract-decisions.ts'

const IMPLEMENTED_DECISIONS_PREFIX = 'docs/decisions/implemented/'
const ISSUE_URL_PREFIX = 'https://github.com/CaiZongyuan/clinmesh/issues/'
const PR_URL_PREFIX = 'https://github.com/CaiZongyuan/clinmesh/pull/'

type CompactGitHubRef = number | DecisionGitHubRef

interface CompactDecision extends Pick<DecisionRecord,
  'category' | 'title' | 'portalRoute' | 'portalTitle' | 'chars'
> {
  readonly id?: string
  readonly path?: string
  readonly sections: Partial<Record<keyof DecisionSections, [summary: string, ...points: string[]]>>
  readonly paths?: number[]
  readonly modules?: number[]
  readonly contracts?: number[]
  readonly githubRefs?: CompactGitHubRef[]
  readonly refs?: [target: number, section: string][]
}

export interface CompactDecisionsProjection extends Omit<DecisionsProjection, 'decisions'> {
  readonly paths: string[]
  readonly decisions: CompactDecision[]
}

function indexOf(values: readonly string[]) {
  const indices = new Map(values.map((value, index) => [value, index]))
  return (value: string): number => {
    const index = indices.get(value)
    if (index === undefined) throw new Error(`Unknown decision projection reference: ${value}`)
    return index
  }
}

function compactGitHubRef(ref: DecisionGitHubRef): CompactGitHubRef {
  if (ref.kind === 'issue' && ref.number > 0 && ref.url === `${ISSUE_URL_PREFIX}${ref.number}`) {
    return ref.number
  }
  if (ref.kind === 'pr' && ref.number > 0 && ref.url === `${PR_URL_PREFIX}${ref.number}`) {
    return -ref.number
  }
  return ref
}

function expandGitHubRef(ref: CompactGitHubRef): DecisionGitHubRef {
  if (typeof ref === 'number') {
    return ref > 0
      ? { kind: 'issue', number: ref, url: `${ISSUE_URL_PREFIX}${ref}` }
      : { kind: 'pr', number: -ref, url: `${PR_URL_PREFIX}${-ref}` }
  }
  return ref
}

export function compactDecisions({ decisions, ...summary }: DecisionsProjection): CompactDecisionsProjection {
  const paths = [...new Set(decisions.flatMap(d => d.paths))]
  const pathIndex = indexOf(paths)
  const moduleIndex = indexOf(summary.modules.map(m => m.id))
  const decisionIndex = indexOf(decisions.map(d => d.id))
  return {
    ...summary,
    paths,
    decisions: decisions.map((d): CompactDecision => {
      const canonicalPath = `${IMPLEMENTED_DECISIONS_PREFIX}${d.category}/${d.id}.md`
      const compactPaths = d.paths.map(pathIndex)
      const compactModules = d.modules.map(moduleIndex)
      const compactContracts = d.contracts.map(moduleIndex)
      const compactGithubRefs = d.githubRefs.map(compactGitHubRef)
      const compactRefs: [target: number, section: string][] = d.refs.map(ref => [decisionIndex(ref.to), ref.section])
      return {
        ...(d.path === canonicalPath ? { id: d.id } : { path: d.path }),
        category: d.category,
        title: d.title,
        ...(d.portalRoute !== undefined ? { portalRoute: d.portalRoute, portalTitle: d.portalTitle } : {}),
        sections: Object.fromEntries(Object.entries(d.sections).map(([key, { summary, points }]) =>
          [key, [summary, ...points]],
        )),
        ...(compactPaths.length > 0 ? { paths: compactPaths } : {}),
        ...(compactModules.length > 0 ? { modules: compactModules } : {}),
        ...(compactContracts.length > 0 ? { contracts: compactContracts } : {}),
        ...(compactGithubRefs.length > 0 ? { githubRefs: compactGithubRefs } : {}),
        ...(compactRefs.length > 0 ? { refs: compactRefs } : {}),
        chars: d.chars,
      }
    }),
  }
}

export function expandDecisions({ paths, decisions, ...summary }: CompactDecisionsProjection): DecisionsProjection {
  const resolved = decisions.map(d => {
    const path = d.path ?? `${IMPLEMENTED_DECISIONS_PREFIX}${d.category}/${d.id!}.md`
    const id = d.id ?? path.slice(path.lastIndexOf('/') + 1, -'.md'.length)
    return { id, path }
  })
  const moduleId = (index: number) => summary.modules[index]!.id
  return {
    ...summary,
    decisions: decisions.map((d, index): DecisionRecord => {
      const { id, path } = resolved[index]!
      const githubRefs = (d.githubRefs ?? []).map(expandGitHubRef)
      return {
        id,
        path,
        date: id.slice(0, 10),
        month: id.slice(0, 7),
        category: d.category,
        status: 'implemented',
        title: d.title,
        ...(d.portalRoute !== undefined ? { portalRoute: d.portalRoute, portalTitle: d.portalTitle } : {}),
        sections: Object.fromEntries(Object.entries(d.sections).map(([key, [summary, ...points]]) =>
          [key, { summary, points }],
        )),
        paths: (d.paths ?? []).map(i => paths[i]!),
        modules: (d.modules ?? []).map(moduleId),
        contracts: (d.contracts ?? []).map(moduleId),
        githubRefs,
        issues: [...new Set(githubRefs.map(ref => ref.number))],
        refs: (d.refs ?? []).map(([target, section]) => ({ to: resolved[target]!.id, section })),
        chars: d.chars,
      }
    }),
  }
}
