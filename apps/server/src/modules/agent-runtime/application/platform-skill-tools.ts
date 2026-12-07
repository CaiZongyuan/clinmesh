import {
  ALL_PLATFORM_SKILL_IDS,
  listPlatformSkillsInputSchema,
  PLATFORM_SKILL_DOMAINS,
  readPlatformSkillInputSchema,
} from '@clinmesh/contracts/platform-skills'
import {
  defineExtension,
  defineTool,
  type ConversationId,
  type Extension,
  type ToolRegistration,
} from '@earendil-works/pi-durable'
import type { PlatformSkillRegistry } from '../domain/platform-skill-parser.ts'

export interface PlatformSkillToolsBundle {
  readonly extension: Extension
  readonly tools: readonly ToolRegistration[]
  readonly buildSystemPromptGuidance: (options?: {
    readonly roleCode?: string | undefined
    readonly currentSpace?: string | undefined
  }) => string
}

export function createPlatformSkillToolsBundle(options: {
  readonly registry: PlatformSkillRegistry
  readonly resolveRoleCode: (conversationId: ConversationId) => Promise<string | undefined> | string | undefined
}): PlatformSkillToolsBundle {
  const listSkillsTool = defineTool({
    name: 'list_platform_skills',
    description: '列出当前角色可查阅的全平台 ClinMesh Skills 索引（覆盖跨空间操控、数据工作室、临床科研、计算引擎、自定义应用构建、OpenUI v2 与 HIS 岗位流程），支持按领域或关键词筛选。',
    parameters: {
      type: 'object',
      properties: {
        domain: {
          type: 'string',
          enum: [...PLATFORM_SKILL_DOMAINS],
          description: '可选按领域过滤（orchestration / data-studio / research / compute / app-builder / openui / his）',
        },
        query: {
          type: 'string',
          description: '可选中英文关键词过滤',
        },
      },
      additionalProperties: false,
    },
    callers: ['model'],
    replay: 'safe',
    execute: async (raw, api) => {
      const args = listPlatformSkillsInputSchema.parse(raw ?? {})
      const roleCode = await options.resolveRoleCode(api.conversationId)
      const skills = options.registry.listSkills({
        roleCode,
        domain: args.domain,
        query: args.query,
        surface: 'builtin-agent',
      })
      return {
        output: [{
          type: 'text',
          text: JSON.stringify({ total: skills.length, skills }, null, 2),
        }],
      }
    },
  })

  const readSkillTool = defineTool({
    name: 'read_platform_skill',
    description: '渐进式读取指定平台 Skill 的完整正文、特定章节（section）或深度参考文档（referencePath），默认自动剔除冗余 CLI 示例块以节省上下文。',
    parameters: {
      type: 'object',
      properties: {
        skillId: {
          type: 'string',
          enum: [...ALL_PLATFORM_SKILL_IDS],
          description: '目标 Skill 标识（如 clinmesh-openui、clinmesh-app-builder、clinmesh-data-studio、clinmesh-research、clinmesh-compute、clinmesh-platform-orchestration）',
        },
        section: {
          type: 'string',
          description: '可选二级标题名称（精确或子串匹配），仅读取该章节',
        },
        referencePath: {
          type: 'string',
          description: '可选参考文档相对路径（如 references/templates.md、references/sandbox-tsx-sdk.md）',
        },
        includeCliExamples: {
          type: 'boolean',
          description: '是否包含 CLI bash 命令示例块（默认 false）',
        },
      },
      required: ['skillId'],
      additionalProperties: false,
    },
    callers: ['model'],
    replay: 'safe',
    execute: async (raw, api) => {
      const args = readPlatformSkillInputSchema.parse(raw)
      const roleCode = await options.resolveRoleCode(api.conversationId)
      const result = options.registry.readSkill({
        skillId: args.skillId,
        roleCode,
        section: args.section,
        referencePath: args.referencePath,
        includeCliExamples: args.includeCliExamples,
        surface: 'builtin-agent',
      })
      return {
        output: [{
          type: 'text',
          text: JSON.stringify(result, null, 2),
        }],
      }
    },
  })

  const tools: readonly ToolRegistration[] = [listSkillsTool, readSkillTool]
  const extension = defineExtension({
    name: 'clinmesh.platform_skills',
    tools: [...tools],
  })

  return {
    extension,
    tools,
    buildSystemPromptGuidance: (opts) => options.registry.buildRoutingIndexPrompt(opts),
  }
}
