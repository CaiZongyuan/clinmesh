import { existsSync, readFileSync } from 'node:fs'
import { isAbsolute, relative, resolve } from 'node:path'
import {
  PUBLIC_DOC_PAGES,
  isForbiddenPublicSource,
  routeToUrlPath,
  type DocsNavSection,
} from '../../public-manifest.ts'

export interface PublicDocSourceEntry {
  readonly source: string
  readonly route: string
  readonly url: string
  readonly title: string
  readonly nav: DocsNavSection
  readonly group: string
  readonly order: number
  readonly status?: 'implemented' | 'planned'
  readonly exists: boolean
  readonly readingMinutes: number
}

export interface DocSourcesProjection {
  readonly productMarkdown: string
  readonly roadmapMarkdown: string
  readonly publicDocs: readonly PublicDocSourceEntry[]
  readonly publicRouteBySource: ReadonlyMap<string, string>
  readonly pathExists: (repoRelativePath: string) => boolean
}

const LINK_RE = /\[([^\]]+)\]\(([^)\s]+)\)/g

function normalizeRepoRelativePath(rawPath: string): string {
  return rawPath.replaceAll('\\', '/').replace(/^\.\//, '')
}

function isUnsafeOrForbiddenPath(cleanPath: string): boolean {
  return (
    cleanPath === ''
    || cleanPath === '..'
    || cleanPath.startsWith('/')
    || cleanPath.startsWith('../')
    || cleanPath.includes('/../')
    || cleanPath.endsWith('/..')
    || /^[A-Za-z]:/.test(cleanPath)
    || isForbiddenPublicSource(cleanPath)
  )
}

function estimateReadingMinutes(markdown: string): number {
  const plain = markdown.replace(/```[\s\S]*?```/g, '').replace(LINK_RE, '$1')
  return Math.max(2, Math.round(plain.length / 450))
}

/**
 * Single leaf extractor for public Markdown sources (`docs/PRODUCT.md`, `docs/ROADMAP.md`,
 * and `PUBLIC_DOC_PAGES` metadata/existence). Composite extractors (`extract-home.ts`,
 * `extract-roadmap.ts`) consume this payload directly with zero `node:fs` disk reads.
 */
export function extractDocSources(rootDir: string): DocSourcesProjection {
  const absRoot = resolve(rootDir)
  const contentCache = new Map<string, string | null>()
  const existsCache = new Map<string, boolean>()

  const resolveContainedPath = (clean: string): string | null => {
    const fullPath = resolve(absRoot, clean)
    const rel = relative(absRoot, fullPath)
    if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) return null
    return fullPath
  }

  const readPublicFileOnce = (repoPath: string): string | null => {
    const clean = normalizeRepoRelativePath(repoPath)
    if (isUnsafeOrForbiddenPath(clean)) {
      existsCache.set(clean, false)
      return null
    }
    if (contentCache.has(clean)) {
      return contentCache.get(clean) ?? null
    }
    const fullPath = resolveContainedPath(clean)
    if (fullPath === null || !existsSync(fullPath)) {
      existsCache.set(clean, false)
      contentCache.set(clean, null)
      return null
    }
    const content = readFileSync(fullPath, 'utf8').replace(/\r\n/g, '\n')
    existsCache.set(clean, true)
    contentCache.set(clean, content)
    return content
  }

  const publicDocs: PublicDocSourceEntry[] = []
  const publicRouteBySource = new Map<string, string>()

  for (const page of PUBLIC_DOC_PAGES) {
    if (isForbiddenPublicSource(page.source)) continue
    const url = routeToUrlPath(page.route)
    publicRouteBySource.set(page.source, url)
    const content = readPublicFileOnce(page.source)
    publicDocs.push({
      source: page.source,
      route: page.route,
      url,
      title: page.title,
      nav: page.nav,
      group: page.group,
      order: page.order,
      ...(page.status !== undefined ? { status: page.status } : {}),
      exists: content !== null,
      readingMinutes: estimateReadingMinutes(content ?? ''),
    })
  }

  const productMarkdown = readPublicFileOnce('docs/PRODUCT.md') ?? ''
  const roadmapMarkdown = readPublicFileOnce('docs/ROADMAP.md') ?? ''

  const pathExists = (repoRelativePath: string): boolean => {
    const clean = normalizeRepoRelativePath(repoRelativePath)
    if (isUnsafeOrForbiddenPath(clean)) return false
    const cached = existsCache.get(clean)
    if (cached !== undefined) return cached
    const fullPath = resolveContainedPath(clean)
    const exists = fullPath !== null && existsSync(fullPath)
    existsCache.set(clean, exists)
    return exists
  }

  return {
    productMarkdown,
    roadmapMarkdown,
    publicDocs,
    publicRouteBySource,
    pathExists,
  }
}
