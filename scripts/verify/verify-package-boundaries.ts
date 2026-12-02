import { globSync, readFileSync } from 'node:fs'
import { builtinModules } from 'node:module'
import { resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { findHardcodedPackIdViolations } from './verify-no-hardcoded-pack-ids.ts'

const defaultRoot = resolve(import.meta.dirname, '../..')

const platformRuntimeImport = /(?:\bfrom\s+|\bimport\s*(?:\(\s*)?)['"](?:@hono\/[^'"]+|hono(?:\/[^'"]+)?|react(?:-dom|-native)?(?:\/[^'"]+)?|@libsql\/client|better-sqlite3|bun:sqlite|drizzle-orm\/(?:better-sqlite3|bun-sqlite|libsql|sqlite-core)|node:sqlite|sqlite3?|node:process|process)['"]/
const environmentAccess = /\b(?:(?:Bun|Deno|process)\.env|import\.meta\.env)\b/
const bareNodeBuiltins = [
  ...new Set(
    builtinModules
      .map(name => name.replace(/^node:/, ''))
      .filter(name => name.length > 0 && !name.startsWith('_'))
      .map(name => name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')),
  ),
]
const nodeBuiltinImport = new RegExp(
  `(?:\\bfrom\\s+|\\bimport\\s*(?:\\(\\s*)?)['"](?:node:[^'"]+|(?:${bareNodeBuiltins.join('|')}))['"]`,
)

export interface PackageBoundaryRule {
  readonly scope: string
  readonly forbidden: RegExp
  readonly message: string
  readonly exclude?: readonly string[] | undefined
}

export const PACKAGE_BOUNDARY_RULES: readonly PackageBoundaryRule[] = [
  {
    scope: '{apps/server/src/domain,packages/contracts,packages/core,packages/ontology}/**/*.{ts,tsx}',
    forbidden: new RegExp(`(?:${platformRuntimeImport.source}|${environmentAccess.source})`),
    message: 'server domain, contracts, core, and ontology must not depend on Hono, React, SQLite drivers, or environment variables',
  },
  {
    scope: '{apps/server/src/domain,packages/contracts/src,packages/core/src,packages/ontology/src}/**/*.{ts,tsx}',
    exclude: [
      'packages/ontology/src/node.ts',
      '**/*.test.{ts,tsx}',
      '**/*.spec.{ts,tsx}',
    ],
    forbidden: nodeBuiltinImport,
    message: 'platform-agnostic core src/** must not import node:* modules (use explicit @clinmesh/ontology/node subpath for Node I/O)',
  },
  {
    scope: 'packages/contracts/**/*.{ts,tsx}',
    forbidden: /(?:from\s+['"](?:react|react-dom|react-native|electron)|\b(?:window|document|localStorage)\s*(?:\.|\[|\()|\bprocess\.env\b)/,
    message: 'contracts must stay independent of React and platform globals',
  },
  {
    scope: 'packages/core/**/*.{ts,tsx}',
    forbidden: /(?:from\s+['"](?:react-dom|react-native|electron)|\b(?:window|document|localStorage)\s*(?:\.|\[|\()|\bprocess\.env\b)/,
    message: 'core must stay independent of DOM, Electron, React Native, storage, and environment globals',
  },
  {
    scope: 'packages/ui/**/*.{ts,tsx}',
    forbidden: /from\s+['"]@clinmesh\/core(?:\/|['"])/,
    message: 'ui primitives must not depend on business core',
  },
]

export function verifyPackageBoundaries(repoRoot = defaultRoot): string[] {
  const errors: string[] = []
  for (const rule of PACKAGE_BOUNDARY_RULES) {
    const matched = globSync(rule.scope, {
      cwd: repoRoot,
      ...(rule.exclude ? { exclude: [...rule.exclude] } : {}),
    })
      .map(item => item.split(sep).join('/'))
      .sort()
    for (const path of matched) {
      const content = readFileSync(resolve(repoRoot, path), 'utf8')
      if (rule.forbidden.test(content)) errors.push(`${path}: ${rule.message}`)
    }
  }
  for (const violation of findHardcodedPackIdViolations(repoRoot)) {
    errors.push(`${violation.path}:${violation.line}: forbidden hardcoded disease pack or topic ID '${violation.packId}'`)
  }
  return errors
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const errors = verifyPackageBoundaries()
  if (errors.length === 0) {
    console.log('verify-package-boundaries: package dependency rules satisfied.')
  } else {
    console.error('verify-package-boundaries: violations found:')
    for (const error of errors) console.error(`  ${error}`)
    process.exitCode = 1
  }
}
