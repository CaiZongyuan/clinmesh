import { z } from 'zod'

export const PLATFORM_SKILL_DOMAINS = [
  'his',
  'orchestration',
  'data-studio',
  'research',
  'compute',
  'app-builder',
  'openui',
] as const
export const platformSkillDomainSchema = z.enum(PLATFORM_SKILL_DOMAINS)
export type PlatformSkillDomain = z.infer<typeof platformSkillDomainSchema>

export const HIS_SKILL_IDS = [
  'clinmesh-shared',
  'clinmesh-registration',
  'clinmesh-triage',
  'clinmesh-doctor',
  'clinmesh-inpatient',
  'clinmesh-pharmacy',
  'clinmesh-billing',
  'clinmesh-administrator',
  'clinmesh-fhir',
] as const

export const PLATFORM_DOMAIN_SKILL_IDS = [
  'clinmesh-platform-orchestration',
  'clinmesh-data-studio',
  'clinmesh-research',
  'clinmesh-compute',
  'clinmesh-app-builder',
  'clinmesh-openui',
] as const

export const ALL_PLATFORM_SKILL_IDS = [
  ...HIS_SKILL_IDS,
  ...PLATFORM_DOMAIN_SKILL_IDS,
] as const

export const platformSkillIdSchema = z.enum(ALL_PLATFORM_SKILL_IDS)
export type PlatformSkillId = z.infer<typeof platformSkillIdSchema>

export const platformSkillAudienceSchema = z.enum(['builtin-agent', 'cli-agent'])
export type PlatformSkillAudience = z.infer<typeof platformSkillAudienceSchema>

export const platformSkillReferenceSchema = z.object({
  path: z.string().trim().min(1).max(160).regex(/^references\/[a-z0-9][a-z0-9._/-]*\.md$/),
  summary: z.string().trim().min(1).max(240),
}).strict()
export type PlatformSkillReference = z.infer<typeof platformSkillReferenceSchema>

export const platformSkillFrontmatterSchema = z.object({
  name: platformSkillIdSchema,
  description: z.string().trim().min(1).max(600),
  domain: platformSkillDomainSchema.default('his'),
  version: z.number().int().positive().default(1),
  audiences: z.array(platformSkillAudienceSchema).min(1).max(2).default(['builtin-agent', 'cli-agent']),
  roles: z.array(z.string().trim().min(1).max(64)).max(16).default([]),
  spaces: z.array(z.string().trim().min(1).max(64)).max(12).default([]),
  cliGroups: z.array(z.string().trim().min(1).max(64)).max(16).default([]),
  agentTools: z.array(z.string().trim().min(1).max(120)).max(64).default([]),
  references: z.array(platformSkillReferenceSchema).max(16).default([]),
}).strict()
export type PlatformSkillFrontmatter = z.infer<typeof platformSkillFrontmatterSchema>

export const platformSkillSummarySchema = z.object({
  skillId: platformSkillIdSchema,
  domain: platformSkillDomainSchema,
  version: z.number().int().positive(),
  description: z.string(),
  audiences: z.array(platformSkillAudienceSchema),
  roles: z.array(z.string()),
  spaces: z.array(z.string()),
  cliGroups: z.array(z.string()),
  agentTools: z.array(z.string()),
  sections: z.array(z.string()),
  references: z.array(platformSkillReferenceSchema),
  recommendedForCurrentRole: z.boolean().optional(),
}).strict()
export type PlatformSkillSummary = z.infer<typeof platformSkillSummarySchema>

export const listPlatformSkillsInputSchema = z.object({
  domain: platformSkillDomainSchema.optional(),
  query: z.string().trim().max(200).optional(),
}).strict()
export type ListPlatformSkillsInput = z.infer<typeof listPlatformSkillsInputSchema>

export const readPlatformSkillInputSchema = z.object({
  skillId: platformSkillIdSchema,
  section: z.string().trim().min(1).max(160).optional(),
  referencePath: z.string().trim().min(1).max(160).optional(),
  includeCliExamples: z.boolean().default(false),
}).strict()
export type ReadPlatformSkillInput = z.infer<typeof readPlatformSkillInputSchema>

export const readPlatformSkillResponseSchema = z.object({
  skillId: platformSkillIdSchema,
  domain: platformSkillDomainSchema,
  version: z.number().int().positive(),
  section: z.string().optional(),
  referencePath: z.string().optional(),
  content: z.string(),
  availableSections: z.array(z.string()),
  availableReferences: z.array(platformSkillReferenceSchema),
}).strict()
export type ReadPlatformSkillResponse = z.infer<typeof readPlatformSkillResponseSchema>

export interface LegacyPlaybookSkillProjection {
  readonly playbookId: string
  readonly title: string
  readonly category: 'clinical-workflow' | 'app-builder' | 'specialty-analytics' | 'governance'
  readonly specialty: string
  readonly summary: string
  readonly skillId: PlatformSkillId
  readonly section?: string | undefined
  readonly referencePath?: string | undefined
}

/**
 * Backward-compatible projection map from the 11 legacy clinical playbook IDs
 * (`read_clinical_playbook` & `/api/apps/v1/playbooks`) to the single-source
 * Platform Skills in `apps/cli/skills/`.
 */
export const LEGACY_PLAYBOOK_SKILL_PROJECTIONS: readonly LegacyPlaybookSkillProjection[] = [
  {
    playbookId: 'outpatient-briefing',
    title: '门诊病例综合简报 Playbook',
    category: 'clinical-workflow',
    specialty: 'general',
    summary: '接诊前单次聚合可见病史、检验检查、指南主张与前端草稿感知。',
    skillId: 'clinmesh-doctor',
    section: '门诊病例综合简报',
  },
  {
    playbookId: 'outpatient-safety-audit',
    title: '门诊完诊前安全与临床质控预检 Playbook',
    category: 'clinical-workflow',
    specialty: 'general',
    summary: '核查首版病历签署前提、七项完诊阻断项与高危确认前检查。',
    skillId: 'clinmesh-doctor',
    section: '完诊前安全与质控预检',
  },
  {
    playbookId: 'outpatient-e2e-write',
    title: '门诊自动化问诊、起草与一次确认闭环 Playbook',
    category: 'clinical-workflow',
    specialty: 'general',
    summary: '先读后改、先预检后批签，保护医生手改内容并严格经确认卡片提交。',
    skillId: 'clinmesh-doctor',
    section: '门诊自动化问诊与一次确认闭环',
  },
  {
    playbookId: 'inpatient-workflow',
    title: '住院工作流自动化 Playbook',
    category: 'clinical-workflow',
    specialty: 'inpatient',
    summary: '按需检索住院领域操作并遵循高危写入人工确认边界。',
    skillId: 'clinmesh-inpatient',
    section: '住院内置助手执行边界',
  },
  {
    playbookId: 'frontend-ui-collab',
    title: '前端工作台导航与未保存表单协同 Playbook',
    category: 'clinical-workflow',
    specialty: 'general',
    summary: '使用 @ui-sdk/react 桥接感知页面草稿、跨空间导航、局部填表与一键撤销。',
    skillId: 'clinmesh-platform-orchestration',
    section: '前端工作台导航与未保存表单协同',
  },
  {
    playbookId: 'app-builder-manifest-authoring',
    title: '自定义临床应用（Host-Native App Manifest）构建指南',
    category: 'app-builder',
    specialty: 'platform',
    summary: '指导 Agent 使用声明式 App Manifest + AnalyticalQuery + Data/Research/Retrieval + OpenUI 组装受信原生 React 应用。',
    skillId: 'clinmesh-app-builder',
    section: 'Host-Native 声明式应用构建',
  },
  {
    playbookId: 'app-builder-sandbox-tsx',
    title: 'AI 自定义 React 19 TSX 沙箱应用编译与自愈指南',
    category: 'app-builder',
    specialty: 'platform',
    summary: '使用 esbuild 单包与 MCP Apps (SEP-1865) App Bridge 构建隔离可交互 React 19 TSX 组合应用，并支持源码毕业。',
    skillId: 'clinmesh-app-builder',
    referencePath: 'references/sandbox-tsx-sdk.md',
  },
  {
    playbookId: 'specialty-diabetes-metabolic-cohort',
    title: '糖尿病与代谢专病队列分析与随访 Playbook',
    category: 'specialty-analytics',
    specialty: 'endocrinology',
    summary: '针对 specialty_diabetes_cohort 的 HbA1c/空腹血糖/BMI/血压控制率分层、缺失值审计与随访管理规范。',
    skillId: 'clinmesh-app-builder',
    referencePath: 'references/specialty-cohorts.md',
    section: '糖尿病与代谢专病队列',
  },
  {
    playbookId: 'specialty-cardiovascular-risk-cohort',
    title: '心血管与高血压专病队列分析 Playbook',
    category: 'specialty-analytics',
    specialty: 'cardiology',
    summary: '针对 specialty_cardiovascular_cohort（UCI Cleveland Heart Disease）的胸痛表型、静息血压、胆固醇与高危分层规范。',
    skillId: 'clinmesh-app-builder',
    referencePath: 'references/specialty-cohorts.md',
    section: '心血管与高血压专病队列',
  },
  {
    playbookId: 'specialty-ckd-renal-progression',
    title: '慢性肾脏病（CKD）KDIGO 分期与进展随访 Playbook',
    category: 'specialty-analytics',
    specialty: 'nephrology',
    summary: '针对 specialty_ckd_cohort 的 KDIGO G1–G5 / A1–A3 风险热区、eGFR/UACR 监测与高钾/贫血警戒规范。',
    skillId: 'clinmesh-app-builder',
    referencePath: 'references/specialty-cohorts.md',
    section: '慢性肾脏病 KDIGO 进展随访队列',
  },
  {
    playbookId: 'app-quality-governance-and-packaging',
    title: '自定义应用质量体检、权限治理与安全导入导出 Playbook',
    category: 'governance',
    specialty: 'platform',
    summary: '应用发布前静态体检、跨 Epoch 留存规则、clinmesh.pack.v1 app-package 零隐私打包与 Fail-Closed 导入规范。',
    skillId: 'clinmesh-app-builder',
    section: '质量体检、三档共享与打包治理',
  },
] as const
