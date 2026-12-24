import type {
  DecisionCategory,
  DecisionGitHubRef,
  DecisionRecord,
  DecisionSection,
  DecisionSections,
  DecisionsProjection,
} from '../../scripts/extractors/extract-decisions.ts'

const IMPLEMENTED_DECISIONS_PREFIX = 'docs/decisions/implemented/'
const ISSUE_URL_PREFIX = 'https://github.com/CaiZongyuan/clinmesh/issues/'
const PR_URL_PREFIX = 'https://github.com/CaiZongyuan/clinmesh/pull/'
const SECTION_KEYS = ['problem', 'decision', 'alternatives', 'consequences'] as const

type CompactGitHubRef = number | DecisionGitHubRef
type CompactSectionEntry = 0 | string | readonly [summary: string, ...points: string[]]
type CompactPathEntry = string | readonly [dirIndex: number, fileName: string]
type CompactPortalEntry = readonly [route: string] | readonly [route: string, title: string]

/**
 * 紧凑无损行元组：
 * [0] id（规范路径）或 path（含 `/`）
 * [1] category 索引
 * [2] title
 * [3] chars
 * [4] sections（按 problem/decision/alternatives/consequences 顺序裁剪尾部空槽；无要点时存纯字符串）
 * [5] paths 索引数组或 0
 * [6] modules 索引数组或 0
 * [7] contracts 索引数组或 0
 * [8] githubRefs 或 0
 * [9] 扁平化 refs（[targetIdx, refSectionIdx, ...]）或 0
 * [10] portal（[route, title?]）或 0
 * 尾部连续 0 槽位自动省略。
 */
type CompactDecisionRow = readonly [
  idOrPath: string,
  categoryIndex: number,
  title: string,
  chars: number,
  sections: readonly CompactSectionEntry[],
  paths?: readonly number[] | 0,
  modules?: readonly number[] | 0,
  contracts?: readonly number[] | 0,
  githubRefs?: readonly CompactGitHubRef[] | 0,
  refs?: readonly number[] | 0,
  portal?: CompactPortalEntry | 0,
]

export interface CompactDecisionsProjection extends Omit<DecisionsProjection, 'decisions'> {
  readonly categories: readonly DecisionCategory[]
  readonly refSections: readonly string[]
  readonly pathDirs: readonly string[]
  readonly paths: readonly CompactPathEntry[]
  readonly decisions: readonly CompactDecisionRow[]
}

function indexOf<T extends string>(values: readonly T[]) {
  const indices = new Map(values.map((value, index) => [value, index]))
  return (value: T): number => {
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

function trimTrailingZeros<T>(values: (T | 0)[]): (T | 0)[] {
  let end = values.length
  while (end > 0 && values[end - 1] === 0) end -= 1
  return values.slice(0, end)
}

function compactSections(sections: DecisionSections): readonly CompactSectionEntry[] {
  const entries: CompactSectionEntry[] = SECTION_KEYS.map((key) => {
    const section = sections[key]
    if (section === undefined) return 0
    return section.points.length === 0 ? section.summary : [section.summary, ...section.points]
  })
  return trimTrailingZeros(entries)
}

function expandSections(entries: readonly CompactSectionEntry[]): DecisionSections {
  const result: { -readonly [K in keyof DecisionSections]?: DecisionSection } = {}
  for (let index = 0; index < SECTION_KEYS.length; index += 1) {
    const entry = entries[index]
    if (entry === undefined || entry === 0) continue
    const key = SECTION_KEYS[index]!
    result[key] = typeof entry === 'string'
      ? { summary: entry, points: [] }
      : { summary: entry[0], points: entry.slice(1) }
  }
  return result
}

function buildCompactDecisionRow(
  idOrPath: string,
  categoryIndex: number,
  title: string,
  chars: number,
  sections: readonly CompactSectionEntry[],
  paths: readonly number[] | 0,
  modules: readonly number[] | 0,
  contracts: readonly number[] | 0,
  githubRefs: readonly CompactGitHubRef[] | 0,
  refs: readonly number[] | 0,
  portal: CompactPortalEntry | 0,
): CompactDecisionRow {
  if (portal !== 0) {
    return [idOrPath, categoryIndex, title, chars, sections, paths, modules, contracts, githubRefs, refs, portal]
  }
  if (refs !== 0) {
    return [idOrPath, categoryIndex, title, chars, sections, paths, modules, contracts, githubRefs, refs]
  }
  if (githubRefs !== 0) {
    return [idOrPath, categoryIndex, title, chars, sections, paths, modules, contracts, githubRefs]
  }
  if (contracts !== 0) {
    return [idOrPath, categoryIndex, title, chars, sections, paths, modules, contracts]
  }
  if (modules !== 0) {
    return [idOrPath, categoryIndex, title, chars, sections, paths, modules]
  }
  if (paths !== 0) {
    return [idOrPath, categoryIndex, title, chars, sections, paths]
  }
  return [idOrPath, categoryIndex, title, chars, sections]
}

export function compactDecisions({ decisions, ...summary }: DecisionsProjection): CompactDecisionsProjection {
  const categories = [...new Set(decisions.map(d => d.category))]
  const refSections = [...new Set(decisions.flatMap(d => d.refs.map(ref => ref.section)))]
  const uniquePaths = [...new Set(decisions.flatMap(d => d.paths))]
  const pathDirs = [...new Set(
    uniquePaths
      .map(p => {
        const slash = p.lastIndexOf('/')
        return slash > 0 ? p.slice(0, slash) : ''
      })
      .filter(Boolean),
  )]

  const categoryIndex = indexOf(categories)
  const refSectionIndex = indexOf(refSections)
  const pathDirIndex = indexOf(pathDirs)
  const pathIndex = indexOf(uniquePaths)
  const moduleIndex = indexOf(summary.modules.map(m => m.id))
  const decisionIndex = indexOf(decisions.map(d => d.id))

  const paths: CompactPathEntry[] = uniquePaths.map((fullPath) => {
    const slash = fullPath.lastIndexOf('/')
    if (slash <= 0) return fullPath
    return [pathDirIndex(fullPath.slice(0, slash)), fullPath.slice(slash + 1)]
  })

  return {
    ...summary,
    categories,
    refSections,
    pathDirs,
    paths,
    decisions: decisions.map((d): CompactDecisionRow => {
      const canonicalPath = `${IMPLEMENTED_DECISIONS_PREFIX}${d.category}/${d.id}.md`
      const idOrPath = d.path === canonicalPath ? d.id : d.path
      const compactPaths = d.paths.map(pathIndex)
      const compactModules = d.modules.map(moduleIndex)
      const compactContracts = d.contracts.map(moduleIndex)
      const compactGithubRefs = d.githubRefs.map(compactGitHubRef)
      const compactRefs: number[] = []
      for (const ref of d.refs) {
        compactRefs.push(decisionIndex(ref.to), refSectionIndex(ref.section))
      }
      const portal: CompactPortalEntry | 0 = d.portalRoute !== undefined
        ? (d.portalTitle !== undefined ? [d.portalRoute, d.portalTitle] : [d.portalRoute])
        : 0

      return buildCompactDecisionRow(
        idOrPath,
        categoryIndex(d.category),
        d.title,
        d.chars,
        compactSections(d.sections),
        compactPaths.length > 0 ? compactPaths : 0,
        compactModules.length > 0 ? compactModules : 0,
        compactContracts.length > 0 ? compactContracts : 0,
        compactGithubRefs.length > 0 ? compactGithubRefs : 0,
        compactRefs.length > 0 ? compactRefs : 0,
        portal,
      )
    }),
  }
}

export function expandDecisions({
  categories,
  refSections,
  pathDirs,
  paths: compactPaths,
  decisions,
  ...summary
}: CompactDecisionsProjection): DecisionsProjection {
  const paths = compactPaths.map(entry =>
    typeof entry === 'string' ? entry : `${pathDirs[entry[0]]!}/${entry[1]}`,
  )
  const resolved = decisions.map((row) => {
    const idOrPath = row[0]
    const category = categories[row[1]]!
    const isFullPath = idOrPath.includes('/')
    const path = isFullPath ? idOrPath : `${IMPLEMENTED_DECISIONS_PREFIX}${category}/${idOrPath}.md`
    const id = isFullPath ? path.slice(path.lastIndexOf('/') + 1, -'.md'.length) : idOrPath
    return { id, path, category }
  })
  const moduleId = (index: number) => summary.modules[index]!.id

  return {
    ...summary,
    decisions: decisions.map((row, index): DecisionRecord => {
      const { id, path, category } = resolved[index]!
      const [, , title, chars, sections, pathIds, moduleIds, contractIds, rawGithubRefs, rawRefs, portal] = row
      const githubRefs = rawGithubRefs ? rawGithubRefs.map(expandGitHubRef) : []
      const refs: { readonly to: string; readonly section: string }[] = []
      if (rawRefs) {
        for (let i = 0; i < rawRefs.length; i += 2) {
          refs.push({
            to: resolved[rawRefs[i]!]!.id,
            section: refSections[rawRefs[i + 1]!]!,
          })
        }
      }
      return {
        id,
        path,
        date: id.slice(0, 10),
        month: id.slice(0, 7),
        category,
        status: 'implemented',
        title,
        ...(portal
          ? {
              portalRoute: portal[0],
              ...(portal[1] !== undefined ? { portalTitle: portal[1] } : {}),
            }
          : {}),
        sections: expandSections(sections),
        paths: pathIds ? pathIds.map(i => paths[i]!) : [],
        modules: moduleIds ? moduleIds.map(moduleId) : [],
        contracts: contractIds ? contractIds.map(moduleId) : [],
        githubRefs,
        issues: [...new Set(githubRefs.map(ref => ref.number))],
        refs,
        chars,
      }
    }),
  }
}
