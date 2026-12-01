import { existsSync, globSync, readFileSync, statSync } from 'node:fs'
import { resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  FORBIDDEN_OUTPUT_PATTERNS,
  FORBIDDEN_PUBLIC_PREFIXES,
  PUBLIC_DOC_PAGES,
  isForbiddenPublicSource,
} from '../public-manifest.ts'

const repoRoot = resolve(import.meta.dirname, '../../..')
const distRoot = resolve(repoRoot, 'apps/docs/.dist')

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
  const requiredFiles = [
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
  for (const rel of requiredFiles) {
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
  const forbiddenDistDirs = ['memory', 'research', 'postmortem', 'decisions/proposed', 'decisions/rejected', 'data', 'imaging-assets', 'pathology-assets', 'prototype']
  for (const dir of forbiddenDistDirs) {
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
    if (rel.includes('search_index')) {
      for (const prefix of FORBIDDEN_PUBLIC_PREFIXES) {
        if (prefix.startsWith('docs/decisions/') && content.includes(prefix)) {
          errors.push(`${rel}: forbidden private decision path indexed (${prefix})`)
        }
      }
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
