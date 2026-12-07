import type { ClinicalPlaybookSummary } from '@clinmesh/contracts/applications'
import {
  LEGACY_PLAYBOOK_SKILL_PROJECTIONS,
  platformSkillFrontmatterSchema,
  type PlatformSkillDomain,
  type PlatformSkillFrontmatter,
  type PlatformSkillId,
  type PlatformSkillSummary,
  type ReadPlatformSkillResponse,
} from '@clinmesh/contracts/platform-skills'

export interface RawPlatformSkillInput {
  readonly skillId: string
  readonly markdown: string
  readonly referenceFiles?: Readonly<Record<string, string>> | undefined
}

export interface ParsedPlatformSkill {
  readonly skillId: PlatformSkillId
  readonly frontmatter: PlatformSkillFrontmatter
  readonly rawBody: string
  readonly sections: readonly { readonly heading: string; readonly content: string }[]
  readonly referenceFiles: Readonly<Record<string, string>>
}

function unquoteYamlScalar(raw: string): string {
  const trimmed = raw.trim()
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2)
    || (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2)
  ) {
    return trimmed.slice(1, -1)
  }
  return trimmed
}

/**
 * Minimal deterministic YAML frontmatter parser tailored to `PlatformSkillFrontmatter`
 * (supports top-level scalars, string arrays, empty `[]`, and object arrays like `references: [{ path, summary }]`).
 * Pure domain module with zero external or filesystem dependencies.
 */
export function parsePlatformSkillFrontmatter(markdown: string): {
  readonly frontmatter: PlatformSkillFrontmatter
  readonly body: string
} {
  const normalized = markdown.replaceAll('\r\n', '\n')
  const match = /^---\n([\s\S]*?)\n---\n?([\s\S]*)$/.exec(normalized)
  if (!match) {
    throw new Error('Platform Skill Markdown is missing YAML frontmatter delimited by ---')
  }
  const yamlText = match[1] ?? ''
  const body = (match[2] ?? '').trim()
  const lines = yamlText.split('\n')

  const rawObj: Record<string, unknown> = {}
  let currentKey: string | null = null
  let currentObjectItem: Record<string, string> | null = null

  for (const rawLine of lines) {
    if (rawLine.trim().length === 0 || rawLine.trim().startsWith('#')) continue

    // Nested object property inside list item: "    summary: ..."
    const nestedObjProp = /^ {4}([a-zA-Z0-9_-]+):\s*(.*)$/.exec(rawLine)
    if (nestedObjProp && currentKey && currentObjectItem) {
      currentObjectItem[nestedObjProp[1]!] = unquoteYamlScalar(nestedObjProp[2] ?? '')
      continue
    }

    // List item under currentKey: "  - value" or "  - path: ..."
    const listItemMatch = /^ {2}-\s+(.*)$/.exec(rawLine)
    if (listItemMatch && currentKey) {
      const valText = listItemMatch[1]!.trim()
      const existing = rawObj[currentKey]
      const arr = Array.isArray(existing) ? existing : []
      rawObj[currentKey] = arr
      const inlineObjProp = /^([a-zA-Z0-9_-]+):\s*(.*)$/.exec(valText)
      if (inlineObjProp && currentKey === 'references') {
        const objItem: Record<string, string> = {
          [inlineObjProp[1]!]: unquoteYamlScalar(inlineObjProp[2] ?? ''),
        }
        arr.push(objItem)
        currentObjectItem = objItem
      } else {
        currentObjectItem = null
        arr.push(unquoteYamlScalar(valText))
      }
      continue
    }

    // Top-level key: value
    const topMatch = /^([a-zA-Z0-9_-]+):\s*(.*)$/.exec(rawLine)
    if (topMatch) {
      const key = topMatch[1]!
      const val = topMatch[2]!.trim()
      currentKey = key
      currentObjectItem = null
      if (val === '') {
        rawObj[key] = []
      } else if (val === '[]') {
        rawObj[key] = []
      } else if (key === 'version' && /^\d+$/.test(val)) {
        rawObj[key] = Number.parseInt(val, 10)
      } else {
        rawObj[key] = unquoteYamlScalar(val)
      }
    }
  }

  const frontmatter = platformSkillFrontmatterSchema.parse(rawObj)
  return { frontmatter, body }
}

/**
 * Strips surface-specific HTML comment blocks so built-in agents skip verbose CLI bash blocks
 * unless `includeCliExamples` is requested, and CLI readers can drop builtin-only UI bridge notes.
 */
export function filterSkillMarkdownBySurface(
  markdown: string,
  options: { readonly surface: 'builtin-agent' | 'cli-agent'; readonly includeCliExamples?: boolean },
): string {
  let out = markdown.replaceAll('\r\n', '\n')
  if (options.surface === 'builtin-agent' && !options.includeCliExamples) {
    out = out.replaceAll(/<!--\s*surface:cli-only\s*-->[\s\S]*?<!--\s*\/surface:cli-only\s*-->/g, '')
  } else if (options.surface === 'cli-agent') {
    out = out.replaceAll(/<!--\s*surface:builtin-only\s*-->[\s\S]*?<!--\s*\/surface:builtin-only\s*-->/g, '')
  }
  // Remove remaining comment markers while keeping their inner text
  out = out.replaceAll(/<!--\s*\/?surface:(?:builtin-only|cli-only)\s*-->/g, '')
  return out.replaceAll(/\n{3,}/g, '\n\n').trim()
}

export function splitMarkdownH2Sections(
  body: string,
): readonly { readonly heading: string; readonly content: string }[] {
  const normalized = body.replaceAll('\r\n', '\n')
  const lines = normalized.split('\n')
  const sections: Array<{ heading: string; lines: string[] }> = []
  let active: { heading: string; lines: string[] } | null = null

  for (const line of lines) {
    const h2 = /^##\s+(.+?)\s*$/.exec(line)
    if (h2) {
      active = { heading: h2[1]!, lines: [line] }
      sections.push(active)
    } else if (active !== null) {
      active.lines.push(line)
    }
  }

  return sections.map(s => ({
    heading: s.heading,
    content: s.lines.join('\n').trim(),
  }))
}

export function parsePlatformSkillDocument(input: RawPlatformSkillInput): ParsedPlatformSkill {
  const { frontmatter, body } = parsePlatformSkillFrontmatter(input.markdown)
  if (frontmatter.name !== input.skillId) {
    throw new Error(`Platform Skill frontmatter name "${frontmatter.name}" does not match directory "${input.skillId}"`)
  }
  const sections = splitMarkdownH2Sections(body)
  return {
    skillId: frontmatter.name,
    frontmatter,
    rawBody: body,
    sections,
    referenceFiles: input.referenceFiles ?? {},
  }
}

export class PlatformSkillRegistry {
  readonly #byId: ReadonlyMap<PlatformSkillId, ParsedPlatformSkill>
  readonly #ordered: readonly ParsedPlatformSkill[]

  constructor(skills: readonly ParsedPlatformSkill[]) {
    this.#ordered = [...skills].sort((a, b) => a.skillId.localeCompare(b.skillId))
    this.#byId = new Map(this.#ordered.map(s => [s.skillId, s]))
  }

  get size(): number {
    return this.#ordered.length
  }

  getRawSkill(skillId: PlatformSkillId): ParsedPlatformSkill | undefined {
    return this.#byId.get(skillId)
  }

  listSkills(options?: {
    readonly roleCode?: string | undefined
    readonly domain?: PlatformSkillDomain | undefined
    readonly query?: string | undefined
    readonly surface?: 'builtin-agent' | 'cli-agent' | undefined
  }): readonly PlatformSkillSummary[] {
    const surface = options?.surface ?? 'builtin-agent'
    const role = options?.roleCode
    const q = options?.query?.trim().toLowerCase() ?? ''

    const summaries: PlatformSkillSummary[] = []
    for (const skill of this.#ordered) {
      const fm = skill.frontmatter
      if (!fm.audiences.includes(surface)) continue
      if (options?.domain && fm.domain !== options.domain) continue

      const roleAllowed = !role
        || role === 'administrator'
        || fm.roles.length === 0
        || fm.roles.includes(role)
      if (!roleAllowed) continue

      if (q.length > 0) {
        const hay = [
          skill.skillId,
          fm.domain,
          fm.description,
          ...fm.spaces,
          ...fm.cliGroups,
          ...fm.agentTools,
          ...skill.sections.map(s => s.heading),
        ].join(' ').toLowerCase()
        const terms = q.split(/\s+/).filter(Boolean)
        if (!terms.every(term => hay.includes(term))) continue
      }

      summaries.push({
        skillId: skill.skillId,
        domain: fm.domain,
        version: fm.version,
        description: fm.description,
        audiences: [...fm.audiences],
        roles: [...fm.roles],
        spaces: [...fm.spaces],
        cliGroups: [...fm.cliGroups],
        agentTools: [...fm.agentTools],
        sections: skill.sections.map(s => s.heading),
        references: [...fm.references],
        recommendedForCurrentRole: role !== undefined && (fm.roles.length === 0 || fm.roles.includes(role)),
      })
    }
    return summaries
  }

  readSkill(options: {
    readonly skillId: PlatformSkillId
    readonly roleCode?: string | undefined
    readonly section?: string | undefined
    readonly referencePath?: string | undefined
    readonly includeCliExamples?: boolean | undefined
    readonly surface?: 'builtin-agent' | 'cli-agent' | undefined
  }): ReadPlatformSkillResponse {
    const skill = this.#byId.get(options.skillId)
    if (!skill) {
      throw new Error(`PLATFORM_SKILL_NOT_FOUND: 未找到平台 Skill "${options.skillId}"。`)
    }
    const fm = skill.frontmatter
    const role = options.roleCode
    if (
      role
      && role !== 'administrator'
      && fm.roles.length > 0
      && !fm.roles.includes(role)
    ) {
      throw new Error(`PLATFORM_SKILL_FORBIDDEN: 当前岗位 "${role}" 无权加载 Skill "${options.skillId}"。`)
    }

    const surface = options.surface ?? 'builtin-agent'
    const includeCliExamples = options.includeCliExamples ?? false

    let rawContent: string
    let resolvedSection: string | undefined
    let resolvedRefPath: string | undefined

    if (options.referencePath) {
      const refContent = skill.referenceFiles[options.referencePath]
      if (refContent === undefined) {
        throw new Error(
          `PLATFORM_SKILL_REFERENCE_NOT_FOUND: Skill "${options.skillId}" 不存在参考文档 "${options.referencePath}"。`,
        )
      }
      resolvedRefPath = options.referencePath
      if (options.section) {
        const refSections = splitMarkdownH2Sections(refContent)
        const target = refSections.find(s => s.heading === options.section || s.heading.includes(options.section!))
        if (!target) {
          throw new Error(
            `PLATFORM_SKILL_SECTION_NOT_FOUND: 参考文档 "${options.referencePath}" 中未找到章节 "${options.section}"。`,
          )
        }
        resolvedSection = target.heading
        rawContent = target.content
      } else {
        rawContent = refContent
      }
    } else if (options.section) {
      const target = skill.sections.find(s => s.heading === options.section || s.heading.includes(options.section!))
      if (!target) {
        throw new Error(
          `PLATFORM_SKILL_SECTION_NOT_FOUND: Skill "${options.skillId}" 中未找到章节 "${options.section}"（可用章节：${skill.sections.map(s => s.heading).join('、')}）。`,
        )
      }
      resolvedSection = target.heading
      rawContent = target.content
    } else {
      rawContent = skill.rawBody
    }

    const content = filterSkillMarkdownBySurface(rawContent, { surface, includeCliExamples })

    return {
      skillId: skill.skillId,
      domain: fm.domain,
      version: fm.version,
      ...(resolvedSection !== undefined ? { section: resolvedSection } : {}),
      ...(resolvedRefPath !== undefined ? { referencePath: resolvedRefPath } : {}),
      content,
      availableSections: skill.sections.map(s => s.heading),
      availableReferences: [...fm.references],
    }
  }

  /**
   * Compact Level-0 routing index injected into the built-in agent system prompt (~220 tokens),
   * replacing heavy duplicated static playbook prose while giving crisp trigger pointers.
   */
  buildRoutingIndexPrompt(options?: {
    readonly roleCode?: string | undefined
    readonly currentSpace?: string | undefined
  }): string {
    const visible = this.listSkills({
      roleCode: options?.roleCode,
      surface: 'builtin-agent',
    })
    const platformSkills = visible.filter(s => s.domain !== 'his')
    const hisSkills = visible.filter(s => s.domain === 'his')

    const lines: string[] = [
      '## 平台能力路由与渐进式 Skill 目录（按需调用 `read_platform_skill` / `list_platform_skills`）',
      '- 遇到跨空间导航、数据探索、临床科研、计算作业、自定义应用构建或 OpenUI v2 生成任务前，优先用 `read_platform_skill({ skillId, section? })` 加载对应规范（零猜测字段/签名），再按需用 `tool_search({ domain })` 激活延迟领域工具。',
    ]
    for (const s of platformSkills) {
      const spaceTag = s.spaces.length > 0 ? ` [${s.spaces.join('/')}]` : ''
      const activeHint = options?.currentSpace && s.spaces.includes(options.currentSpace) ? ' ★当前空间' : ''
      const brief = s.description.length > 120 ? `${s.description.slice(0, 117)}...` : s.description
      lines.push(`- \`${s.skillId}\` (${s.domain}${spaceTag}${activeHint}): ${brief}`)
    }
    if (hisSkills.length > 0) {
      lines.push(`- HIS 岗位规范（按需查阅）: ${hisSkills.map(s => `\`${s.skillId}\``).join('、')}`)
    }
    return lines.join('\n')
  }

  projectLegacyPlaybooks(): readonly ClinicalPlaybookSummary[] {
    const results: ClinicalPlaybookSummary[] = []
    for (const proj of LEGACY_PLAYBOOK_SKILL_PROJECTIONS) {
      try {
        const res = this.readSkill({
          skillId: proj.skillId,
          section: proj.section,
          referencePath: proj.referencePath,
          surface: 'builtin-agent',
          includeCliExamples: false,
        })
        results.push({
          id: proj.playbookId,
          title: proj.title,
          category: proj.category,
          specialty: proj.specialty,
          summary: proj.summary,
          content: res.content,
        })
      } catch {
        // Skip only if a skill file is absent in an isolated minimal test fixture
      }
    }
    return results
  }
}
