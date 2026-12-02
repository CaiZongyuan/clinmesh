import { existsSync, globSync, readFileSync, statSync } from 'node:fs'
import { resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { z } from 'zod'
import {
  FORBIDDEN_DIST_DIRS,
  FORBIDDEN_OUTPUT_PATTERNS,
  FORBIDDEN_PUBLIC_PREFIXES,
  FORBIDDEN_SEARCH_INDEX_EXTRA_PREFIXES,
  PUBLIC_DOC_PAGES,
  isForbiddenPublicSource,
  routeToUrlPath,
} from '../public-manifest.ts'

const repoRoot = resolve(import.meta.dirname, '../../..')
const distRoot = resolve(repoRoot, 'apps/docs/.dist')

export const REQUIRED_PORTAL_DIST_FILES: readonly string[] = [
  'index.html',
  'sandbox/index.html',
  'docs/index.html',
  'docs/entities.html',
  'docs/glossary.html',
  'docs/roadmap.html',
  'workflows/index.html',
  'ontology/index.html',
  'ontology/actions.html',
  'ontology/models.html',
  'architecture/index.html',
  'architecture/mechanisms/command-pipeline.html',
  'architecture/decisions/index.html',
  'ui/index.html',
  'agent/index.html',
  'agent/operations.html',
  'agent/traces.html',
]

const searchIndexEntrySchema = z.object({
  routePath: z.string().optional(),
  source: z.string().optional(),
  filePath: z.string().optional(),
  frontmatter: z.record(z.string(), z.unknown()).optional(),
}).passthrough()

const searchIndexArraySchema = z.array(searchIndexEntrySchema)

function normalizeSearchIndexPath(rawPath: string): string {
  let decoded = rawPath
  try {
    decoded = decodeURIComponent(rawPath)
  } catch {
    // Keep raw path when percent-encoding is malformed so traversal/leak checks still run.
  }
  return decoded
    .replaceAll('\\', '/')
    .replace(/[?#].*$/, '')
    .replace(/^\/clinmesh\//, '/')
    .replace(/^(?:\.\/|\/)+/, '')
    .toLowerCase()
}

function buildForbiddenIndexCandidates(): ReadonlyArray<{ readonly rawPrefix: string; readonly matchBase: string; readonly isDotEnv: boolean }> {
  const seen = new Set<string>()
  const candidates: Array<{ rawPrefix: string; matchBase: string; isDotEnv: boolean }> = []
  const add = (rawPrefix: string, candidate: string) => {
    const clean = candidate.replace(/\/+$/, '').toLowerCase()
    if (clean.length === 0 || seen.has(clean)) return
    seen.add(clean)
    candidates.push({ rawPrefix, matchBase: clean, isDotEnv: clean === '.env' })
  }

  for (const prefix of [...FORBIDDEN_PUBLIC_PREFIXES, ...FORBIDDEN_SEARCH_INDEX_EXTRA_PREFIXES]) {
    add(prefix, prefix)
    if (prefix.startsWith('docs/')) {
      const withoutDocs = prefix.slice('docs/'.length)
      add(prefix, withoutDocs)
      if (withoutDocs.startsWith('decisions/')) {
        add(prefix, `architecture/${withoutDocs}`)
      }
    }
  }
  return candidates
}

const FORBIDDEN_INDEX_CANDIDATES = buildForbiddenIndexCandidates()

const ALLOWLISTED_PUBLIC_ROUTES = new Set(
  PUBLIC_DOC_PAGES.map(page => normalizeSearchIndexPath(routeToUrlPath(page.route))),
)

export function findForbiddenSearchIndexPrefix(rawPath: string): string | null {
  const normalized = normalizeSearchIndexPath(rawPath)
  if (normalized.length === 0) return null
  if (ALLOWLISTED_PUBLIC_ROUTES.has(normalized)) return null
  for (const candidate of FORBIDDEN_INDEX_CANDIDATES) {
    const { matchBase, isDotEnv, rawPrefix } = candidate
    if (isDotEnv) {
      if (
        normalized === '.env'
        || normalized.startsWith('.env.')
        || normalized.startsWith('.env/')
        || normalized.includes('/.env')
      ) {
        return rawPrefix
      }
      continue
    }
    if (
      normalized === matchBase
      || normalized.startsWith(`${matchBase}/`)
      || normalized.includes(`/${matchBase}/`)
      || normalized.endsWith(`/${matchBase}`)
    ) {
      return rawPrefix
    }
  }
  return null
}

function inspectSearchIndexEntries(rel: string, content: string, errors: string[]): void {
  let rawJson: unknown
  try {
    rawJson = JSON.parse(content)
  } catch {
    errors.push(`${rel}: failed to parse Rspress search_index JSON`)
    return
  }
  const parsed = searchIndexArraySchema.safeParse(rawJson)
  if (!parsed.success) {
    errors.push(`${rel}: invalid Rspress search_index JSON structure`)
    return
  }
  for (let index = 0; index < parsed.data.length; index += 1) {
    const entry = parsed.data[index]!
    const frontmatterSource = typeof entry.frontmatter?.source === 'string'
      ? entry.frontmatter.source
      : undefined
    const pathFields: ReadonlyArray<readonly [string, string | undefined]> = [
      ['routePath', entry.routePath],
      ['source', entry.source],
      ['filePath', entry.filePath],
      ['frontmatter.source', frontmatterSource],
    ]
    for (const [field, value] of pathFields) {
      if (value === undefined || value.trim().length === 0) continue
      const matchedPrefix = findForbiddenSearchIndexPrefix(value)
      if (matchedPrefix !== null) {
        errors.push(`${rel}[${index}].${field}: forbidden private path indexed (${matchedPrefix} -> ${value})`)
      }
    }
  }
}

export function verifyDocsDist(targetDistRoot = distRoot): { filesChecked: number; errors: string[] } {
  const errors: string[] = []

  // 1. Ensure manifest itself contains no forbidden private sources
  for (const page of PUBLIC_DOC_PAGES) {
    if (isForbiddenPublicSource(page.source)) {
      errors.push(`public-manifest.ts: forbidden private source allowlisted: ${page.source}`)
    }
  }

  if (!existsSync(targetDistRoot)) {
    return { filesChecked: 0, errors: [...errors, `Missing build output directory: ${targetDistRoot}`] }
  }

  // 2. Verify required portal entry HTML routes exist
  for (const rel of REQUIRED_PORTAL_DIST_FILES) {
    const dirIndex = rel.endsWith('.html') && !rel.endsWith('index.html')
      ? `${rel.slice(0, -'.html'.length)}/index.html`
      : undefined
    const exists = existsSync(resolve(targetDistRoot, rel))
      || (dirIndex !== undefined && existsSync(resolve(targetDistRoot, dirIndex)))
    if (!exists) {
      errors.push(`Missing required static route output: ${rel}`)
    }
  }

  // 3. Ensure no forbidden private or throwaway prototype directory was emitted into .dist
  for (const dir of FORBIDDEN_DIST_DIRS) {
    if (existsSync(resolve(targetDistRoot, dir)) || existsSync(resolve(targetDistRoot, 'docs', dir))) {
      errors.push(`Forbidden private directory emitted in .dist: ${dir}`)
    }
  }

  const files = globSync(['**/*.{html,js,json,css,txt}'], {
    cwd: targetDistRoot,
  }).map(item => item.split(sep).join('/')).sort()

  if (!files.some(file => file.includes('search_index'))) {
    errors.push('Missing Rspress search index JSON in .dist output')
  }

  // 4. Scan built assets for secrets, local machine paths, or private leaks
  for (const rel of files) {
    const abs = resolve(targetDistRoot, rel)
    if (statSync(abs).size > 20 * 1024 * 1024) continue
    const content = readFileSync(abs, 'utf8')
    for (const rule of FORBIDDEN_OUTPUT_PATTERNS) {
      if (rule.pattern.test(content)) {
        errors.push(`${rel}: matched forbidden pattern [${rule.label}]`)
      }
    }
    if (rel.includes('search_index') && rel.endsWith('.json')) {
      inspectSearchIndexEntries(rel, content, errors)
    }
  }

  return { filesChecked: files.length, errors }
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { filesChecked, errors } = verifyDocsDist()
  if (errors.length === 0) {
    console.log(`verify-docs-dist: ${filesChecked} built asset(s) passed public allowlist & security checks.`)
  } else {
    console.error('verify-docs-dist: violations found:')
    for (const error of errors) console.error(`  ${error}`)
    process.exitCode = 1
  }
}
