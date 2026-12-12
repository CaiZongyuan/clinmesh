import type {
  DecisionRecord,
  DecisionSections,
  DecisionsProjection,
} from '../../scripts/extractors/extract-decisions.ts'

interface CompactDecision extends Pick<DecisionRecord,
  'path' | 'category' | 'title' | 'portalRoute' | 'portalTitle' | 'githubRefs' | 'chars'
> {
  readonly sections: Partial<Record<keyof DecisionSections, [summary: string, ...points: string[]]>>
  readonly paths: number[]
  readonly modules: number[]
  readonly contracts: number[]
  readonly refs: [target: number, section: string][]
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

export function compactDecisions({ decisions, ...summary }: DecisionsProjection): CompactDecisionsProjection {
  const paths = [...new Set(decisions.flatMap(d => d.paths))]
  const pathIndex = indexOf(paths)
  const moduleIndex = indexOf(summary.modules.map(m => m.id))
  const decisionIndex = indexOf(decisions.map(d => d.id))
  return {
    ...summary,
    paths,
    decisions: decisions.map((d): CompactDecision => ({
      path: d.path,
      category: d.category,
      title: d.title,
      ...(d.portalRoute !== undefined ? { portalRoute: d.portalRoute, portalTitle: d.portalTitle } : {}),
      sections: Object.fromEntries(Object.entries(d.sections).map(([key, { summary, points }]) =>
        [key, [summary, ...points]],
      )),
      paths: d.paths.map(pathIndex),
      modules: d.modules.map(moduleIndex),
      contracts: d.contracts.map(moduleIndex),
      githubRefs: d.githubRefs,
      refs: d.refs.map(ref => [decisionIndex(ref.to), ref.section]),
      chars: d.chars,
    })),
  }
}

export function expandDecisions({ paths, decisions, ...summary }: CompactDecisionsProjection): DecisionsProjection {
  const ids = decisions.map(({ path }) => path.slice(path.lastIndexOf('/') + 1, -'.md'.length))
  const moduleId = (index: number) => summary.modules[index]!.id
  return {
    ...summary,
    decisions: decisions.map((d, index): DecisionRecord => ({
      ...d,
      id: ids[index]!,
      date: ids[index]!.slice(0, 10),
      month: ids[index]!.slice(0, 7),
      status: 'implemented',
      sections: Object.fromEntries(Object.entries(d.sections).map(([key, [summary, ...points]]) =>
        [key, { summary, points }],
      )),
      paths: d.paths.map(i => paths[i]!),
      modules: d.modules.map(moduleId),
      contracts: d.contracts.map(moduleId),
      issues: [...new Set(d.githubRefs.map(ref => ref.number))],
      refs: d.refs.map(([target, section]) => ({ to: ids[target]!, section })),
    })),
  }
}
