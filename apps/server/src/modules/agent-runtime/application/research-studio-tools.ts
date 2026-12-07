import {
  academicApiSourceKindSchema,
  createEvidenceRecordRequestSchema,
  RESEARCH_CLINICAL_FIREWALL_NOTICE,
  researchEvidenceReviewStatusSchema,
} from '@clinmesh/contracts/research'
import {
  createResearchExperimentRequestSchema,
  createResearchProjectRequestSchema,
  studyProtocolSchema,
  verifyAndBundleExperimentRequestSchema,
} from '@clinmesh/contracts/research-studio'
import {
  defineExtension,
  defineTool,
  type ConversationId,
  type Extension,
  type ToolRegistration,
} from '@earendil-works/pi-durable'
import { z } from 'zod'
import type {
  AgentResearchStudioActor,
  AgentResearchStudioToolBridgePort,
} from '../ports.ts'

export type ResearchStudioToolsActor = AgentResearchStudioActor
export type { AgentResearchStudioToolBridgePort }

export interface ResearchStudioToolsBundle {
  readonly extension: Extension
  readonly tools: readonly ToolRegistration[]
  readonly systemPromptGuidance: string
  readonly buildSystemPromptGuidance: (options: { readonly canMutate: boolean }) => string
}

export const RESEARCH_TOOL_READ_ROLES: ReadonlySet<string> = new Set([
  'administrator',
  'outpatient-doctor',
  'inpatient-doctor',
  'medical-records',
  'triage-nurse',
  'ward-nurse',
  'pharmacist',
  'lab-technician',
  'radiologist',
])

export const RESEARCH_TOOL_MUTATION_ROLES: ReadonlySet<string> = new Set([
  'administrator',
  'outpatient-doctor',
  'inpatient-doctor',
  'medical-records',
])

export function buildResearchStudioSystemPromptGuidance(options: {
  readonly canMutate: boolean
}): string {
  const sharedReadLines = [
    '## 临床科研工作室智能体工具（Research Studio · `/research`）',
    '- 临床知识防火墙：全部文献证据（`EvidenceRecord`）、`LLM Wiki` 与 `Research Bundle` 均归属探索性科研知识层（`exploratory-research-only`），严禁自动写入临床 `KnowledgeClaim` 或疾病包规则。',
    '- 文献与指南检索：调用 `research_search_literature` 并排检索外部免费学术源（PubMed / Europe PMC / OpenAlex / ClinicalTrials / Preprints）与本地 58 份离线医学指南全文库。',
    '- 项目浏览：调用 `research_list_projects` 与 `research_get_project` 查看工作区科研项目、实验列表与模型登记状态。',
  ]

  if (!options.canMutate) {
    return [
      ...sharedReadLines,
      '- 只读证据检索：当前岗位仅具只读科研权限，请使用 `research_extract_evidence`（仅 `mode: "list"`）、内联协议模式 `research_check_feasibility`（仅传 `protocol`）及只读 `research_bundle_handoff`。',
    ].join('\n')
  }

  return [
    ...sharedReadLines,
    '- 证据抽取：调用 `research_extract_evidence` 列出或创建带严格原文定位锚点（`sourceLocator`）的 PICO 结构化证据记录。',
    '- 可行性与课题立项：先用 `research_check_feasibility` 对接 Data Catalog 与 Policy Gateway 核验样本量、变量存在性、抽样设计列与观测数据真实性（Policy Guard 4 拦截模拟数据），再通过 `research_create_project` 创建结构化 Study Protocol。',
    '- 实验登记与独立双层验证：通过 `research_create_experiment` 登记锁定数据集与分析脚本，再调用 `research_verify_experiment`（`executeLocalPython: true`）触发 Layer 1 确定性硬门禁（Join 膨胀、单位一致、未来信息泄漏、患者划分交叉、NHANES 抽样权重、策略合规、快照复现哈希）与 Layer 2 隔离只读审稿；严禁伪造指标或绕过 Layer 1 发布复现包。',
    '- 成果转译：`research_bundle_handoff` 仅从已通过验证的不可变 `Research Bundle` 生成只读 `/apps` 专病看板草稿或 Open Artifact 报告载荷。',
  ].join('\n')
}

export const RESEARCH_STUDIO_SYSTEM_PROMPT_GUIDANCE = buildResearchStudioSystemPromptGuidance({
  canMutate: true,
})

const searchLiteratureArgsSchema = z.object({
  query: z.string().trim().min(1).max(512),
  sources: z.array(academicApiSourceKindSchema).max(6).optional(),
  includeExternal: z.boolean().optional(),
  includeSaved: z.boolean().optional(),
  includeGuidelines: z.boolean().optional(),
  limitPerSource: z.number().int().min(1).max(25).optional(),
  population: z.enum(['adult', 'pediatric', 'all-only']).optional(),
}).strict()

const extractEvidenceArgsSchema = z.discriminatedUnion('mode', [
  z.object({
    mode: z.literal('list'),
    paperId: z.string().trim().min(1).max(256).optional(),
    reviewStatus: researchEvidenceReviewStatusSchema.optional(),
    query: z.string().trim().max(512).optional(),
  }).strict(),
  z.object({
    mode: z.literal('create'),
    record: createEvidenceRecordRequestSchema,
  }).strict(),
])

const listProjectsArgsSchema = z.object({}).strict()

const getProjectArgsSchema = z.object({
  projectId: z.string().trim().min(1).max(128),
}).strict()

const checkFeasibilityArgsSchema = z.object({
  projectId: z.string().trim().min(1).max(128).optional(),
  protocol: studyProtocolSchema.optional(),
}).strict().superRefine((val, ctx) => {
  if (val.projectId === undefined && val.protocol === undefined) {
    ctx.addIssue({
      code: 'custom',
      message: 'Specify either projectId or protocol to evaluate study feasibility.',
    })
  }
})

const createExperimentBodyForToolSchema = createResearchExperimentRequestSchema
  .omit({
    outputs: true,
  })
  .strict()

const createExperimentArgsSchema = createExperimentBodyForToolSchema
  .extend({
    projectId: z.string().trim().min(1).max(128),
  })
  .strict()

/**
 * Narrow agent-facing verification options: explicitly strips `outputOverride` and
 * `inputDatasetRows` so LLMs cannot inject fabricated metrics/hashes or bypass
 * locked local snapshot execution.
 */
const verifyExperimentToolOptionsSchema = verifyAndBundleExperimentRequestSchema
  .omit({
    outputOverride: true,
    inputDatasetRows: true,
  })
  .strict()

const verifyExperimentArgsSchema = z.object({
  experimentId: z.string().trim().min(1).max(128),
  options: verifyExperimentToolOptionsSchema.optional(),
}).strict()

const bundleHandoffArgsSchema = z.object({
  experimentId: z.string().trim().min(1).max(128),
  target: z.enum(['app-draft', 'open-artifact']),
}).strict()

function formatJsonOutput(value: unknown, maxChars = 16_000): string {
  const text = JSON.stringify(value, null, 2)
  if (text.length <= maxChars) return text
  return `${text.slice(0, maxChars)}\n... [truncated ${text.length - maxChars} chars]`
}

function assertReadAllowed(actor: ResearchStudioToolsActor): void {
  if (!RESEARCH_TOOL_READ_ROLES.has(actor.roleCode)) {
    throw new Error(`RESEARCH_FORBIDDEN: 当前角色 "${actor.roleCode}" 无权调用科研工作室检索工具。`)
  }
}

function assertMutationAllowed(actor: ResearchStudioToolsActor): void {
  if (!RESEARCH_TOOL_MUTATION_ROLES.has(actor.roleCode)) {
    throw new Error(`RESEARCH_FORBIDDEN: 当前角色 "${actor.roleCode}" 无权执行科研工作室写操作。`)
  }
}

export function createResearchStudioToolsBundle(options: {
  readonly bridgeRef: { current?: AgentResearchStudioToolBridgePort | undefined }
  readonly resolveActor: (conversationId: ConversationId) => Promise<ResearchStudioToolsActor>
}): ResearchStudioToolsBundle {
  const requireBridge = (): AgentResearchStudioToolBridgePort => {
    const bridge = options.bridgeRef.current
    if (bridge === undefined) {
      throw new Error('RESEARCH_STUDIO_BRIDGE_UNAVAILABLE: 科研工作室桥接端口当前未启用。')
    }
    return bridge
  }

  const searchLiteratureTool = defineTool({
    name: 'research_search_literature',
    description: '统一检索外部免费学术文献（PubMed / Europe PMC / OpenAlex / ClinicalTrials / Preprints）、工作区文献库及本地 58 份离线医学指南全文库。',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '检索关键词或临床问题' },
        sources: {
          type: 'array',
          items: {
            type: 'string',
            enum: ['pubmed', 'europe-pmc', 'openalex', 'clinicaltrials', 'preprints', 'zotero-local'],
          },
          description: '可选限定外部学术数据源',
        },
        includeExternal: { type: 'boolean', description: '是否检索外部学术 API（默认 true）' },
        includeSaved: { type: 'boolean', description: '是否检索已保存文献库（默认 true）' },
        includeGuidelines: { type: 'boolean', description: '是否检索本地离线医学指南全文库（默认 true）' },
        limitPerSource: { type: 'number', description: '单源返回数量上限（1-25）' },
        population: { type: 'string', enum: ['adult', 'pediatric', 'all-only'] },
      },
      required: ['query'],
      additionalProperties: false,
    },
    callers: ['model'],
    replay: 'safe',
    execute: async (raw, api) => {
      const bridge = requireBridge()
      const actor = await options.resolveActor(api.conversationId)
      assertReadAllowed(actor)
      const args = searchLiteratureArgsSchema.parse(raw)
      const result = await bridge.searchLiterature(actor, args)
      return {
        output: [{ type: 'text', text: formatJsonOutput(result) }],
      }
    },
  })

  const extractEvidenceTool = defineTool({
    name: 'research_extract_evidence',
    description: '列出或抽取带原文定位锚点（sourceLocator）的 PICO 结构化 EvidenceRecord（严格受临床知识防火墙隔离，绝不写入临床规则）。',
    parameters: {
      type: 'object',
      properties: {
        mode: { type: 'string', enum: ['list', 'create'], description: '操作模式：list（只读查询）或 create（新建 PICO 证据草稿）' },
        paperId: { type: 'string', description: 'list 模式可选按论文 ID 筛选' },
        reviewStatus: { type: 'string', enum: ['draft', 'reviewed', 'rejected'] },
        query: { type: 'string', description: 'list 模式可选关键词筛选' },
        record: {
          type: 'object',
          description: 'create 模式必填的 PICO 证据对象（必须含 claim 与 sourceLocator）',
        },
      },
      required: ['mode'],
      additionalProperties: false,
    },
    deferred: true,
    callers: ['model'],
    replay: 'unsafe',
    execute: async (raw, api) => {
      const bridge = requireBridge()
      const actor = await options.resolveActor(api.conversationId)
      const args = extractEvidenceArgsSchema.parse(raw)
      if (args.mode === 'list') {
        assertReadAllowed(actor)
        const records = await bridge.listEvidence(actor, {
          paperId: args.paperId,
          reviewStatus: args.reviewStatus,
          query: args.query,
        })
        return {
          output: [{ type: 'text', text: formatJsonOutput({ evidence: records }) }],
        }
      }
      assertMutationAllowed(actor)
      const created = await bridge.createEvidence(actor, args.record)
      return {
        output: [{ type: 'text', text: formatJsonOutput(created) }],
      }
    },
  })

  const listProjectsTool = defineTool({
    name: 'research_list_projects',
    description: '列出当前工作区的全部科研项目（ResearchProject）及其研究设计、状态与实验计数（只读）。',
    parameters: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
    deferred: true,
    callers: ['model'],
    replay: 'safe',
    execute: async (raw, api) => {
      const bridge = requireBridge()
      const actor = await options.resolveActor(api.conversationId)
      assertReadAllowed(actor)
      listProjectsArgsSchema.parse(raw ?? {})
      if (!bridge.listProjects) {
        throw new Error('RESEARCH_STUDIO_BRIDGE_UNAVAILABLE: listProjects 能力未挂载。')
      }
      const projects = await bridge.listProjects(actor)
      return {
        output: [
          {
            type: 'text',
            text: formatJsonOutput({
              projects,
              clinicalFirewallNotice: RESEARCH_CLINICAL_FIREWALL_NOTICE,
            }),
          },
        ],
      }
    },
  })

  const getProjectTool = defineTool({
    name: 'research_get_project',
    description: '读取指定科研项目的完整详情，包括 StudyProtocol、可行性报告、关联实验列表与登记模型（只读）。',
    parameters: {
      type: 'object',
      properties: {
        projectId: { type: 'string', description: '科研项目 ID' },
      },
      required: ['projectId'],
      additionalProperties: false,
    },
    deferred: true,
    callers: ['model'],
    replay: 'safe',
    execute: async (raw, api) => {
      const bridge = requireBridge()
      const actor = await options.resolveActor(api.conversationId)
      assertReadAllowed(actor)
      const args = getProjectArgsSchema.parse(raw)
      if (!bridge.getProjectDetail) {
        throw new Error('RESEARCH_STUDIO_BRIDGE_UNAVAILABLE: getProjectDetail 能力未挂载。')
      }
      const detail = await bridge.getProjectDetail(actor, args.projectId)
      const compactDetail = {
        project: detail.project,
        experiments: detail.experiments.map(exp => ({
          id: exp.id,
          projectId: exp.projectId,
          experimentNumber: exp.experimentNumber,
          title: exp.title,
          status: exp.status,
          datasetLock: exp.datasetLock,
          analysisScriptChars: exp.analysisScript.length,
          computeJobId: exp.computeJobId,
          layer1Passed: exp.verification?.layer1Passed ?? null,
          overallPassed: exp.verification?.overallPassed ?? null,
          bundleAssetId: exp.bundleAssetId,
          bundleVersion: exp.bundleVersion,
          bundleSha256: exp.bundleSha256,
          reproducibilityHash: exp.reproducibilityHash,
          createdBy: exp.createdBy,
          createdAt: exp.createdAt,
          updatedAt: exp.updatedAt,
        })),
        models: detail.models,
        clinicalFirewallNotice: RESEARCH_CLINICAL_FIREWALL_NOTICE,
      }
      return {
        output: [
          {
            type: 'text',
            text: formatJsonOutput(compactDetail, 32_000),
          },
        ],
      }
    },
  })

  const checkFeasibilityTool = defineTool({
    name: 'research_check_feasibility',
    description: '对科研项目或内联 StudyProtocol 执行数据可行性核验（检查 Data Catalog 存在性、Policy Guard 4 观测数据合规、样本量、暴露/结局/协变量与 NHANES 抽样权重列）。传入 projectId 会持久化更新项目可行性状态。',
    parameters: {
      type: 'object',
      properties: {
        projectId: { type: 'string', description: '已有科研项目 ID（与 protocol 至少提供一项；会持久化结果）' },
        protocol: { type: 'object', description: '结构化 StudyProtocol 对象' },
      },
      additionalProperties: false,
    },
    deferred: true,
    callers: ['model'],
    replay: 'unsafe',
    execute: async (raw, api) => {
      const bridge = requireBridge()
      const actor = await options.resolveActor(api.conversationId)
      const args = checkFeasibilityArgsSchema.parse(raw)
      if (args.projectId !== undefined) {
        assertMutationAllowed(actor)
        const report = await bridge.checkProjectFeasibility(actor, args.projectId, args.protocol)
        return {
          output: [{ type: 'text', text: formatJsonOutput(report) }],
        }
      }
      assertReadAllowed(actor)
      const report = await bridge.evaluateProtocolFeasibility(actor, args.protocol!)
      return {
        output: [{ type: 'text', text: formatJsonOutput(report) }],
      }
    },
  })

  const createProjectTool = defineTool({
    name: 'research_create_project',
    description: '创建结构化临床科研课题（ResearchProject）及其 StudyProtocol，跨 Epoch 持久化于工作区科研工作室。',
    parameters: {
      type: 'object',
      properties: {
        title: { type: 'string', description: '科研课题标题' },
        description: { type: 'string', description: '研究背景与摘要说明' },
        protocol: {
          type: 'object',
          description: '完整 StudyProtocol（含 studyDesign、datasetRefs、exposureVariable、outcomeVariable、covariates、surveyDesign 等）',
        },
      },
      required: ['title', 'protocol'],
      additionalProperties: false,
    },
    deferred: true,
    callers: ['model'],
    replay: 'unsafe',
    execute: async (raw, api) => {
      const bridge = requireBridge()
      const actor = await options.resolveActor(api.conversationId)
      assertMutationAllowed(actor)
      const args = createResearchProjectRequestSchema.parse(raw)
      const project = await bridge.createProject(actor, args)
      return {
        output: [{ type: 'text', text: formatJsonOutput(project) }],
      }
    },
  })

  const createExperimentTool = defineTool({
    name: 'research_create_experiment',
    description: '在指定科研项目下登记一轮锁定数据集快照的分析实验（ResearchExperiment），供后续通过 research_verify_experiment 执行双跑验证与复现包发布。',
    parameters: {
      type: 'object',
      properties: {
        projectId: { type: 'string', description: '所属科研项目 ID' },
        title: { type: 'string', description: '实验标题' },
        analysisScript: { type: 'string', description: '可独立执行的 Python 分析脚本源码（支持 --input / --output）' },
        pyprojectToml: { type: 'string', description: '可选安全 pyproject.toml（禁用 build-system / 路径逃逸）' },
        uvLock: { type: 'string', description: '可选安全 uv.lock' },
        computeJobId: { type: 'string', description: '可选关联计算任务 ID' },
      },
      required: ['projectId', 'title', 'analysisScript'],
      additionalProperties: false,
    },
    deferred: true,
    callers: ['model'],
    replay: 'unsafe',
    execute: async (raw, api) => {
      const bridge = requireBridge()
      const actor = await options.resolveActor(api.conversationId)
      assertMutationAllowed(actor)
      const args = createExperimentArgsSchema.parse(raw)
      if (!bridge.createExperiment) {
        throw new Error('RESEARCH_STUDIO_BRIDGE_UNAVAILABLE: createExperiment 能力未挂载。')
      }
      const { projectId, ...experimentInput } = args
      const created = await bridge.createExperiment(actor, projectId, experimentInput)
      const compactCreated = {
        id: created.id,
        workspaceId: created.workspaceId,
        projectId: created.projectId,
        experimentNumber: created.experimentNumber,
        title: created.title,
        status: created.status,
        datasetLock: created.datasetLock,
        analysisScriptChars: created.analysisScript.length,
        computeJobId: created.computeJobId,
        clinicalFirewallNotice: created.clinicalFirewallNotice,
        createdBy: created.createdBy,
        createdAt: created.createdAt,
        updatedAt: created.updatedAt,
      }
      return {
        output: [{ type: 'text', text: formatJsonOutput(compactCreated) }],
      }
    },
  })

  const verifyExperimentTool = defineTool({
    name: 'research_verify_experiment',
    description: '触发两层 Independent Verifier（Layer 1 确定性硬门禁 + Layer 2 隔离只读方法学审稿）并查看或发布不可变 Research Bundle；禁止注入 outputOverride 或 inputDatasetRows，且无法绕过 Layer 1 失败。',
    parameters: {
      type: 'object',
      properties: {
        experimentId: { type: 'string', description: '科研实验 ID' },
        options: {
          type: 'object',
          description: '可选验证参数（仅允许 executeLocalPython、runLayer2Review、publishBundle、bundleVersion）',
          properties: {
            executeLocalPython: { type: 'boolean', description: '是否在双独立沙箱目录执行 analysis.py 复现（推荐 true）' },
            runLayer2Review: { type: 'boolean', description: '是否附加 Layer 2 隔离只读方法学审稿（默认 true）' },
            publishBundle: { type: 'boolean', description: '是否在 Layer 1 全部通过后发布不可变复现包（默认 true）' },
            bundleVersion: { type: 'string', description: '可选语义化复现包版本号（如 1.0.0）' },
          },
          additionalProperties: false,
        },
      },
      required: ['experimentId'],
      additionalProperties: false,
    },
    deferred: true,
    callers: ['model'],
    replay: 'unsafe',
    execute: async (raw, api) => {
      const bridge = requireBridge()
      const actor = await options.resolveActor(api.conversationId)
      assertMutationAllowed(actor)
      const args = verifyExperimentArgsSchema.parse(raw)
      const result = await bridge.verifyExperiment(actor, args.experimentId, args.options)
      const compactResult = {
        experiment: {
          id: result.experiment.id,
          projectId: result.experiment.projectId,
          experimentNumber: result.experiment.experimentNumber,
          title: result.experiment.title,
          status: result.experiment.status,
          bundleAssetId: result.experiment.bundleAssetId,
          bundleVersion: result.experiment.bundleVersion,
          bundleSha256: result.experiment.bundleSha256,
          reproducibilityHash: result.experiment.reproducibilityHash,
        },
        verification: result.verification,
        bundlePublished: result.bundlePublished,
        ...(result.bundleManifest !== undefined ? { bundleManifest: result.bundleManifest } : {}),
        clinicalFirewallNotice: result.clinicalFirewallNotice,
      }
      return {
        output: [{ type: 'text', text: formatJsonOutput(compactResult, 32_000) }],
      }
    },
  })

  const bundleHandoffTool = defineTool({
    name: 'research_bundle_handoff',
    description: '基于已通过验证的不可变 Research Bundle 生成只读的 `/apps` 专病看板草稿或 Open Artifact 科研报告载荷。',
    parameters: {
      type: 'object',
      properties: {
        experimentId: { type: 'string', description: '已发布 Research Bundle 的实验 ID' },
        target: { type: 'string', enum: ['app-draft', 'open-artifact'], description: '转译目标：app-draft（/apps 草稿）或 open-artifact（报告草稿）' },
      },
      required: ['experimentId', 'target'],
      additionalProperties: false,
    },
    deferred: true,
    callers: ['model'],
    replay: 'safe',
    execute: async (raw, api) => {
      const bridge = requireBridge()
      const actor = await options.resolveActor(api.conversationId)
      assertReadAllowed(actor)
      const args = bundleHandoffArgsSchema.parse(raw)
      const payload = args.target === 'app-draft'
        ? await bridge.handoffAppDraft(actor, args.experimentId)
        : await bridge.handoffOpenArtifact(actor, args.experimentId)
      return {
        output: [{ type: 'text', text: formatJsonOutput(payload) }],
      }
    },
  })

  const tools: readonly ToolRegistration[] = [
    searchLiteratureTool,
    extractEvidenceTool,
    listProjectsTool,
    getProjectTool,
    checkFeasibilityTool,
    createProjectTool,
    createExperimentTool,
    verifyExperimentTool,
    bundleHandoffTool,
  ]

  const extension = defineExtension({
    name: 'clinmesh.research_studio',
    tools: [...tools],
  })

  return {
    extension,
    tools,
    systemPromptGuidance: RESEARCH_STUDIO_SYSTEM_PROMPT_GUIDANCE,
    buildSystemPromptGuidance: buildResearchStudioSystemPromptGuidance,
  }
}
