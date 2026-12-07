import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import type { ClinicalPlaybookSummary } from '@clinmesh/contracts/applications'
import {
  ALL_PLATFORM_SKILL_IDS,
  type PlatformSkillId,
} from '@clinmesh/contracts/platform-skills'
import {
  parsePlatformSkillDocument,
  PlatformSkillRegistry,
  type ParsedPlatformSkill,
} from '../domain/platform-skill-parser.ts'

const KNOWN_SKILL_ID_SET = new Set<string>(ALL_PLATFORM_SKILL_IDS)

function resolveDefaultSkillsDirectory(): string {
  const candidates = [
    // From apps/server/src/modules/agent-runtime/infra -> repo root apps/cli/skills
    resolve(import.meta.dirname, '../../../../../cli/skills'),
    // From bundled dist output or workspace CWD
    resolve(process.cwd(), 'apps/cli/skills'),
    resolve(process.cwd(), '../cli/skills'),
  ]
  for (const dir of candidates) {
    if (existsSync(dir)) return dir
  }
  return candidates[0]!
}

export function loadPlatformSkillRegistryFromDir(skillsDir: string): PlatformSkillRegistry {
  if (!existsSync(skillsDir)) {
    return new PlatformSkillRegistry([])
  }
  const entries = readdirSync(skillsDir, { withFileTypes: true })
  const parsed: ParsedPlatformSkill[] = []

  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    if (!KNOWN_SKILL_ID_SET.has(entry.name)) continue
    const skillDir = resolve(skillsDir, entry.name)
    const skillMdPath = resolve(skillDir, 'SKILL.md')
    if (!existsSync(skillMdPath)) continue

    const markdown = readFileSync(skillMdPath, 'utf8')
    const referenceFiles: Record<string, string> = {}
    const refsDir = resolve(skillDir, 'references')
    if (existsSync(refsDir)) {
      for (const refEntry of readdirSync(refsDir, { withFileTypes: true })) {
        if (!refEntry.isFile() || !refEntry.name.endsWith('.md')) continue
        const relPath = `references/${refEntry.name}`
        referenceFiles[relPath] = readFileSync(resolve(refsDir, refEntry.name), 'utf8')
      }
    }

    parsed.push(parsePlatformSkillDocument({
      skillId: entry.name as PlatformSkillId,
      markdown,
      referenceFiles,
    }))
  }

  return new PlatformSkillRegistry(parsed)
}

let cachedRegistry: PlatformSkillRegistry | undefined
let cachedPlaybooks: readonly ClinicalPlaybookSummary[] | undefined
let cachedPlaybookMap: ReadonlyMap<string, ClinicalPlaybookSummary> | undefined

export function getDefaultPlatformSkillRegistry(): PlatformSkillRegistry {
  if (cachedRegistry === undefined) {
    cachedRegistry = loadPlatformSkillRegistryFromDir(resolveDefaultSkillsDirectory())
  }
  return cachedRegistry
}

export function resetPlatformSkillRegistryCache(): void {
  cachedRegistry = undefined
  cachedPlaybooks = undefined
  cachedPlaybookMap = undefined
}

export function listRuntimeClinicalPlaybooks(): readonly ClinicalPlaybookSummary[] {
  if (cachedPlaybooks === undefined) {
    cachedPlaybooks = getDefaultPlatformSkillRegistry().projectLegacyPlaybooks()
    cachedPlaybookMap = new Map(cachedPlaybooks.map(p => [p.id, p]))
  }
  return cachedPlaybooks
}

export function getRuntimeClinicalPlaybookById(id: string): ClinicalPlaybookSummary | undefined {
  if (cachedPlaybookMap === undefined) {
    listRuntimeClinicalPlaybooks()
  }
  return cachedPlaybookMap!.get(id)
}
