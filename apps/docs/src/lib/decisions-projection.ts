import type {
  DecisionCategory,
  DecisionRecord,
  DecisionSections,
  DecisionsProjection,
} from '../../scripts/extractors/extract-decisions.ts'

const IMPLEMENTED_PREFIX = 'docs/decisions/implemented/'

type CompactSectionKey = 'p' | 'd' | 'a' | 'c'

const SECTION_TO_COMPACT: Record<keyof DecisionSections, CompactSectionKey> = {
  problem: 'p',
  decision: 'd',
  alternatives: 'a',
  consequences: 'c',
}

const COMPACT_TO_SECTION: Record<CompactSectionKey, keyof DecisionSections> = {
  p: 'problem',
  d: 'decision',
  a: 'alternatives',
  c: 'consequences',
}

/** Wire-compact shape for `.generated/data/decisions.json` to stay within the 500 KiB timeline payload budget. */
interface CompactDecision {
  readonly p: string // `${category}/${id}` (prefix `docs/decisions/implemented/` & `.md` omitted)
  readonly t: string // title
  readonly pr?: string // portalRoute
  readonly pt?: string // portalTitle
  readonly s: Partial<Record<CompactSectionKey, [summary: string, ...points: string[]]>> // sections (p/d/a/c)
  readonly f?: number[] // paths indices (omitted when empty)
  readonly m?: number[] // modules indices (omitted when empty)
  readonly k?: number[] // contracts indices (omitted when empty)
  readonly g?: DecisionRecord['githubRefs'] // githubRefs (omitted when empty)
  readonly r?: [target: number, section: string][] // refs (omitted when empty)
  readonly n: number // chars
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
    decisions: decisions.map((d): CompactDecision => {
      const expectedPath = `${IMPLEMENTED_PREFIX}${d.category}/${d.id}.md`
      if (d.path !== expectedPath) {
        throw new Error(`Unexpected implemented decision path: ${d.path}`)
      }
      const sections: Partial<Record<CompactSectionKey, [summary: string, ...points: string[]]>> = {}
      for (const [key, value] of Object.entries(d.sections) as [keyof DecisionSections, DecisionSections[keyof DecisionSections]][]) {
        if (value !== undefined) {
          sections[SECTION_TO_COMPACT[key]] = [value.summary, ...value.points]
        }
      }
      return {
        p: `${d.category}/${d.id}`,
        t: d.title,
        ...(d.portalRoute !== undefined ? { pr: d.portalRoute, pt: d.portalTitle } : {}),
        s: sections,
        ...(d.paths.length > 0 ? { f: d.paths.map(pathIndex) } : {}),
        ...(d.modules.length > 0 ? { m: d.modules.map(moduleIndex) } : {}),
        ...(d.contracts.length > 0 ? { k: d.contracts.map(moduleIndex) } : {}),
        ...(d.githubRefs.length > 0 ? { g: d.githubRefs } : {}),
        ...(d.refs.length > 0 ? { r: d.refs.map(ref => [decisionIndex(ref.to), ref.section]) } : {}),
        n: d.chars,
      }
    }),
  }
}

export function expandDecisions({ paths, decisions, ...summary }: CompactDecisionsProjection): DecisionsProjection {
  const parsed = decisions.map(({ p }) => {
    const slash = p.indexOf('/')
    return {
      category: p.slice(0, slash) as DecisionCategory,
      id: p.slice(slash + 1),
    }
  })
  const moduleId = (index: number) => summary.modules[index]!.id
  return {
    ...summary,
    decisions: decisions.map((d, index): DecisionRecord => {
      const { category, id } = parsed[index]!
      const githubRefs = d.g ?? []
      const sections: DecisionSections = Object.fromEntries(
        (Object.entries(d.s) as [CompactSectionKey, [string, ...string[]] | undefined][])
          .flatMap(([key, tuple]) => {
            if (tuple === undefined) return []
            const [summaryText, ...points] = tuple
            return [[COMPACT_TO_SECTION[key], { summary: summaryText, points }]]
          }),
      )
      return {
        id,
        path: `${IMPLEMENTED_PREFIX}${d.p}.md`,
        category,
        date: id.slice(0, 10),
        month: id.slice(0, 7),
        title: d.t,
        status: 'implemented',
        ...(d.pr !== undefined ? { portalRoute: d.pr, portalTitle: d.pt } : {}),
        sections,
        paths: (d.f ?? []).map(i => paths[i]!),
        modules: (d.m ?? []).map(moduleId),
        contracts: (d.k ?? []).map(moduleId),
        githubRefs,
        issues: [...new Set(githubRefs.map(ref => ref.number))],
        refs: (d.r ?? []).map(([target, section]) => ({ to: parsed[target]!.id, section })),
        chars: d.n,
      }
    }),
  }
}
