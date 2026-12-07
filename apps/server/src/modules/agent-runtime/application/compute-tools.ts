import { createHash, randomUUID } from 'node:crypto'
import {
  AUTHORIZED_COMPUTE_ROLE_CODES,
  COMPUTE_JOB_SCHEMA_VERSION,
  computeJobKindSchema,
  computeJobStatusSchema,
  computeLogStreamSchema,
  computePolicyOperationSchema,
  computeProviderKindSchema,
  computeJobSpecSchema,
  type ComputeJobSpecInput,
} from '@clinmesh/contracts/compute-job'
import type { JsonValue } from '@earendil-works/chord/json'
import {
  defineExtension,
  defineTool,
  type ConversationId,
  type Extension,
  type ToolExecutionApi,
  type ToolPark,
  type ToolRegistration,
} from '@earendil-works/pi-durable'
import { z } from 'zod'
import {
  ClinicianApprovalSignal,
  ClinMeshPendingApprovalsDoc,
} from './agent-his-tools.ts'
import type { AgentComputeActor, AgentComputeToolBridgePort } from '../ports.ts'

const AUTHORIZED_COMPUTE_ROLES = new Set<string>(AUTHORIZED_COMPUTE_ROLE_CODES)
const APPROVAL_TIMEOUT_MS = 10 * 60 * 1_000

export interface ComputeToolsBundle {
  readonly extension: Extension
  readonly tools: readonly ToolRegistration[]
  readonly buildSystemPromptGuidance: (options: { readonly isAdmin: boolean }) => string
}

export function buildComputeToolsGuidance(options: { readonly isAdmin: boolean }): string {
  return [
    '## 持久计算作业工具（Compute Runtime）',
    '- 可通过 `tool_search({ domain: "compute" })` 按需加载全部 6 个计算作业工具（`compute_list_providers` / `compute_list_jobs` / `compute_get_job` / `compute_get_logs` / `compute_submit_job` / `compute_cancel_job`）。',
    '- 安全红线：`compute_submit_job` 强制锁定 `allowPublishOnVerify: false` 且不暴露 `publish` 写入；`trusted-sql` 可短时等待完成（`<= 30s`）；'
      + (options.isAdmin
        ? '`local-uv` 仅限管理员且必须通过医生/管理员确认卡审批后方可执行。'
        : '当前岗位仅可执行只读/SQL 作业，禁止提交 `local-uv` 本地脚本作业。'),
  ].join('\n')
}

const listJobsArgsSchema = z.object({
  status: computeJobStatusSchema.optional(),
  providerKind: computeProviderKindSchema.optional(),
  kind: computeJobKindSchema.optional(),
  limit: z.number().int().min(1).max(50).optional(),
}).strict()

const getJobArgsSchema = z.object({
  jobId: z.string().trim().min(1).max(128),
}).strict()

const getLogsArgsSchema = z.object({
  jobId: z.string().trim().min(1).max(128),
  stream: computeLogStreamSchema.optional(),
  cursor: z.number().int().nonnegative().optional(),
  limit: z.number().int().min(1).max(200).optional(),
}).strict()

const submitJobArgsSchema = z.object({
  kind: computeJobKindSchema.default('analysis'),
  providerKind: computeProviderKindSchema.default('trusted-sql'),
  title: z.string().trim().min(1).max(512),
  inputs: z.array(z.object({
    assetId: z.string().trim().min(1).max(128),
    version: z.string().trim().min(1).max(64).optional(),
  }).strict()).max(32).default([]),
  program: z.object({
    entrypoint: z.string().trim().min(1).max(1_024),
    codeRef: z.string().trim().min(1).max(1_024).optional(),
    inlineScript: z.string().min(1).max(100_000).optional(),
    args: z.array(z.string().max(4_096)).max(64).optional(),
    cpus: z.number().positive().max(16).optional(),
  }).strict(),
  parameters: z.record(z.string(), z.unknown()).default({}),
  timeoutMs: z.number().int().min(500).max(300_000).default(30_000),
  policyOperation: computePolicyOperationSchema.optional(),
  waitForCompletion: z.boolean().optional(),
}).strict()

const cancelJobArgsSchema = z.object({
  jobId: z.string().trim().min(1).max(128),
}).strict()

const REDACTED_PATH_KEYS = new Set([
  'workDir',
  'stdoutPath',
  'stderrPath',
  'lockedEnvDir',
  'resolvedDataRoots',
  'allowedDataRoots',
  'artifactRoot',
])

function redactComputeOutput(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(item => redactComputeOutput(item))
  }
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
      if (REDACTED_PATH_KEYS.has(key)) continue
      out[key] = redactComputeOutput(val)
    }
    return out
  }
  return value
}

function formatJsonOutput(value: unknown, maxChars = 16_000): string {
  const sanitized = redactComputeOutput(value)
  const text = JSON.stringify(sanitized, null, 2)
  if (text.length <= maxChars) return text
  return `${text.slice(0, maxChars)}\n... [truncated ${text.length - maxChars} chars]`
}

function assertComputeActorAllowed(actor: AgentComputeActor): void {
  if (!AUTHORIZED_COMPUTE_ROLES.has(actor.roleCode)) {
    throw new Error(`COMPUTE_FORBIDDEN: 当前角色 "${actor.roleCode}" 无权访问计算作业引擎。`)
  }
}

function buildDeterministicComputeIdempotencyKey(
  conversationId: ConversationId,
  spec: z.infer<typeof submitJobArgsSchema>,
): string {
  const digest = createHash('sha256')
    .update(JSON.stringify({
      kind: spec.kind,
      providerKind: spec.providerKind,
      title: spec.title,
      inputs: spec.inputs,
      program: spec.program,
      parameters: spec.parameters,
    }))
    .digest('hex')
    .slice(0, 24)
  return `compute-agent:${String(conversationId)}:${digest}`
}

type ComputeApprovalCheckpoint = {
  approvalId: string
  spec: JsonValue
  waitForCompletion: boolean
}

export function createComputeToolsBundle(options: {
  readonly bridgeRef: { current?: AgentComputeToolBridgePort | undefined }
  readonly resolveActor: (conversationId: ConversationId) => Promise<AgentComputeActor>
}): ComputeToolsBundle {
  const requireBridge = (): AgentComputeToolBridgePort => {
    const bridge = options.bridgeRef.current
    if (bridge === undefined) {
      throw new Error('COMPUTE_BRIDGE_UNAVAILABLE: 计算运行时模块（compute）当前未启用。')
    }
    return bridge
  }

  const listProvidersTool = defineTool({
    name: 'compute_list_providers',
    description: '查询当前工作区可用的持久计算引擎（trusted-sql / local-uv / container-isolated）及其信任配置与可用状态（只读）。',
    parameters: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
    deferred: true,
    callers: ['model'],
    replay: 'safe',
    execute: async (_raw, api) => {
      const bridge = requireBridge()
      const actor = await options.resolveActor(api.conversationId)
      assertComputeActorAllowed(actor)
      const providers = await bridge.listProviders(actor)
      return {
        output: [{ type: 'text', text: formatJsonOutput(providers) }],
      }
    },
  })

  const listJobsTool = defineTool({
    name: 'compute_list_jobs',
    description: '列出当前工作区的持久计算作业（ComputeJob），支持按状态、计算引擎与作业类型筛选（只读，自动隐藏宿主机路径）。',
    parameters: {
      type: 'object',
      properties: {
        status: { type: 'string', enum: ['draft', 'authorized', 'queued', 'starting', 'running', 'completed', 'failed', 'cancelled'] },
        providerKind: { type: 'string', enum: ['trusted-sql', 'local-uv', 'container-isolated'] },
        kind: { type: 'string', enum: ['ingestion', 'transformation', 'validation', 'analysis', 'document-parse', 'evaluation'] },
        limit: { type: 'number', description: '返回上限（1-50，默认 20）' },
      },
      additionalProperties: false,
    },
    deferred: true,
    callers: ['model'],
    replay: 'safe',
    execute: async (raw, api) => {
      const bridge = requireBridge()
      const actor = await options.resolveActor(api.conversationId)
      assertComputeActorAllowed(actor)
      const args = listJobsArgsSchema.parse(raw ?? {})
      const result = bridge.listJobs(actor, {
        ...(args.status ? { status: args.status } : {}),
        ...(args.providerKind ? { providerKind: args.providerKind } : {}),
        ...(args.kind ? { kind: args.kind } : {}),
        limit: args.limit ?? 20,
      })
      return {
        output: [{ type: 'text', text: formatJsonOutput(result) }],
      }
    },
  })

  const getJobTool = defineTool({
    name: 'compute_get_job',
    description: '查询单个计算作业的详情、执行尝试记录与结构化产出清单（只读，自动脱敏宿主机文件路径）。',
    parameters: {
      type: 'object',
      properties: {
        jobId: { type: 'string', description: '计算作业 ID' },
      },
      required: ['jobId'],
      additionalProperties: false,
    },
    deferred: true,
    callers: ['model'],
    replay: 'safe',
    execute: async (raw, api) => {
      const bridge = requireBridge()
      const actor = await options.resolveActor(api.conversationId)
      assertComputeActorAllowed(actor)
      const args = getJobArgsSchema.parse(raw)
      const result = bridge.getJob(actor, args.jobId)
      return {
        output: [{ type: 'text', text: formatJsonOutput(result) }],
      }
    },
  })

  const getLogsTool = defineTool({
    name: 'compute_get_logs',
    description: '分页读取指定计算作业的 combined / stdout / stderr 日志片段（只读，有界截断）。',
    parameters: {
      type: 'object',
      properties: {
        jobId: { type: 'string', description: '计算作业 ID' },
        stream: { type: 'string', enum: ['combined', 'stdout', 'stderr'] },
        cursor: { type: 'number', description: '日志分页起始游标' },
        limit: { type: 'number', description: '单次返回行数上限（1-200，默认 100）' },
      },
      required: ['jobId'],
      additionalProperties: false,
    },
    deferred: true,
    callers: ['model'],
    replay: 'safe',
    execute: async (raw, api) => {
      const bridge = requireBridge()
      const actor = await options.resolveActor(api.conversationId)
      assertComputeActorAllowed(actor)
      const args = getLogsArgsSchema.parse(raw)
      const logs = await bridge.getJobLogs(actor, args.jobId, {
        ...(args.stream ? { stream: args.stream } : {}),
        ...(args.cursor !== undefined ? { cursor: args.cursor } : {}),
        limit: args.limit ?? 100,
      })
      return {
        output: [{ type: 'text', text: formatJsonOutput(logs, 12_000) }],
      }
    },
  })

  const submitJobTool = defineTool<Record<string, unknown>, JsonValue, ComputeApprovalCheckpoint>({
    name: 'compute_submit_job',
    description: '提交受控计算作业（强制 allowPublishOnVerify=false 且自动生成确定性幂等键）。trusted-sql 可短时同步等待（<=30s）；local-uv 仅管理员可用且需经确认卡人工批准。',
    parameters: {
      type: 'object',
      properties: {
        kind: { type: 'string', enum: ['ingestion', 'transformation', 'validation', 'analysis', 'document-parse', 'evaluation'] },
        providerKind: { type: 'string', enum: ['trusted-sql', 'local-uv', 'container-isolated'] },
        title: { type: 'string', description: '计算作业标题' },
        inputs: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              assetId: { type: 'string' },
              version: { type: 'string' },
            },
            required: ['assetId'],
            additionalProperties: false,
          },
          description: '输入 Data Catalog 资产引用列表',
        },
        program: {
          type: 'object',
          properties: {
            entrypoint: { type: 'string', description: '入口脚本或 SQL 名称' },
            codeRef: { type: 'string' },
            inlineScript: { type: 'string', description: '受控内联 SQL 或 Python 脚本' },
            args: { type: 'array', items: { type: 'string' } },
            cpus: { type: 'number' },
          },
          required: ['entrypoint'],
          additionalProperties: false,
        },
        parameters: { type: 'object', description: '作业运行参数' },
        timeoutMs: { type: 'number', description: '超时时间（ms，默认 30000）' },
        policyOperation: { type: 'string', enum: ['read', 'analysis', 'observed-research', 'observed-model-training', 'export'] },
        waitForCompletion: { type: 'boolean', description: '仅 trusted-sql 且 timeoutMs <= 30000 时允许同步等待完成' },
      },
      required: ['title', 'program'],
      additionalProperties: false,
    },
    deferred: true,
    callers: ['model'],
    replay: 'unsafe',
    execute: async (raw, api: ToolExecutionApi<JsonValue, ComputeApprovalCheckpoint>, context) => {
      const bridge = requireBridge()
      const actor = await options.resolveActor(api.conversationId)
      assertComputeActorAllowed(actor)

      // Fresh invocation
      if (api.checkpoint === undefined) {
        const args = submitJobArgsSchema.parse(raw)
        if (args.providerKind === 'local-uv' && actor.roleCode !== 'administrator') {
          throw new Error('COMPUTE_LOCAL_UV_ADMIN_ONLY: local-uv 本地脚本执行作业仅限管理员角色提交。')
        }
        const canSyncWait = args.providerKind === 'trusted-sql'
          && args.waitForCompletion === true
          && args.timeoutMs <= 30_000
        const idempotencyKey = buildDeterministicComputeIdempotencyKey(api.conversationId, args)
        const specInput: ComputeJobSpecInput = computeJobSpecSchema.parse({
          schemaVersion: COMPUTE_JOB_SCHEMA_VERSION,
          idempotencyKey,
          kind: args.kind,
          providerKind: args.providerKind,
          title: args.title,
          inputs: args.inputs,
          program: args.program,
          parameters: args.parameters,
          envAllowlist: [],
          timeoutMs: args.timeoutMs,
          expectedOutputs: [],
          // Hard invariant: agents can NEVER auto-publish compute outputs into catalog
          allowPublishOnVerify: false,
          ...(args.policyOperation ? { policyOperation: args.policyOperation } : {}),
        })

        // local-uv requires explicit human approval card via ClinicianApprovalSignal
        if (args.providerKind === 'local-uv') {
          const approvalId = `appr-compute-${randomUUID().slice(0, 12)}`
          const nowMs = api.now()
          const expiresAtMs = nowMs + APPROVAL_TIMEOUT_MS
          const preview = JSON.stringify({
            title: specInput.title,
            providerKind: specInput.providerKind,
            entrypoint: specInput.program.entrypoint,
            inputs: specInput.inputs,
          })
          await api.commit(async (tx) => {
            const doc = await tx.doc(ClinMeshPendingApprovalsDoc, api.conversationId)
            doc.items = [
              ...doc.items.filter(item => item.approvalId !== approvalId),
              {
                approvalId,
                taskId: api.taskId,
                callId: api.callId,
                operationId: 'compute.job.submit.local-uv',
                toolName: 'compute_submit_job',
                title: `确认提交本地 Python 计算作业：${specInput.title}`,
                summary: `将通过 local-uv 引擎执行脚本「${specInput.program.entrypoint}」（强制禁止自动发布至 Catalog，只读访问授权数据根）。`,
                risk: 'high-risk-write',
                details: [
                  { label: '引擎', value: 'local-uv', badge: 'admin-only' },
                  { label: '入口', value: specInput.program.entrypoint, badge: null },
                  { label: '自动发布', value: '已强制关闭 (false)', badge: 'locked' },
                ],
                argumentsPreview: preview.slice(0, 400),
                createdAt: new Date(nowMs).toISOString(),
                expiresAt: new Date(expiresAtMs).toISOString(),
              },
            ]
          }, context)
          const park: ToolPark<ComputeApprovalCheckpoint> = {
            kind: 'sleep',
            signals: [ClinicianApprovalSignal.key(approvalId)],
            until: expiresAtMs,
            checkpoint: {
              approvalId,
              spec: specInput as unknown as JsonValue,
              waitForCompletion: false,
            },
          }
          return park
        }

        const submitted = await bridge.submitJob(actor, specInput, {
          waitForCompletion: canSyncWait,
        })
        return {
          output: [{ type: 'text', text: formatJsonOutput(submitted) }],
        }
      }

      // Woken from local-uv approval park
      const checkpoint = api.checkpoint
      if (checkpoint === undefined) {
        return {
          isError: true,
          output: [{ type: 'text', text: JSON.stringify({ approved: false, reason: 'MISSING_CHECKPOINT' }) }],
        }
      }
      const approvalId = checkpoint.approvalId
      await api.commit(async (tx) => {
        const doc = await tx.doc(ClinMeshPendingApprovalsDoc, api.conversationId)
        doc.items = doc.items.filter(item => item.approvalId !== approvalId)
      }, context)

      const signalState = await api.readSignal(ClinicianApprovalSignal, approvalId, context)
      if (signalState === undefined || signalState.kind === 'expired') {
        return {
          isError: true,
          output: [{
            type: 'text',
            text: JSON.stringify({
              approved: false,
              reason: 'COMPUTE_APPROVAL_TIMEOUT',
              message: '管理员确认已超时，未提交 local-uv 计算作业。',
            }),
          }],
        }
      }
      if (!signalState.value.approved) {
        return {
          isError: true,
          output: [{
            type: 'text',
            text: JSON.stringify({
              approved: false,
              reason: signalState.value.reason ?? 'REJECTED',
              message: '管理员已拒绝提交该 local-uv 计算作业。',
            }),
          }],
        }
      }

      const spec = computeJobSpecSchema.parse(checkpoint.spec)
      // Re-enforce hard invariant even after checkpoint hydration
      const safeSpec: ComputeJobSpecInput = { ...spec, allowPublishOnVerify: false }
      const submitted = await bridge.submitJob(actor, safeSpec, { waitForCompletion: false })
      return {
        output: [{ type: 'text', text: formatJsonOutput(submitted) }],
      }
    },
  })

  const cancelJobTool = defineTool({
    name: 'compute_cancel_job',
    description: '取消正在排队或运行中的计算作业（仅作用于当前工作区授权作业）。',
    parameters: {
      type: 'object',
      properties: {
        jobId: { type: 'string', description: '待取消的计算作业 ID' },
      },
      required: ['jobId'],
      additionalProperties: false,
    },
    deferred: true,
    callers: ['model'],
    replay: 'unsafe',
    execute: async (raw, api) => {
      const bridge = requireBridge()
      const actor = await options.resolveActor(api.conversationId)
      assertComputeActorAllowed(actor)
      const args = cancelJobArgsSchema.parse(raw)
      const result = await bridge.cancelJob(actor, args.jobId)
      return {
        output: [{ type: 'text', text: formatJsonOutput(result) }],
      }
    },
  })

  const tools: readonly ToolRegistration[] = [
    listProvidersTool,
    listJobsTool,
    getJobTool,
    getLogsTool,
    submitJobTool,
    cancelJobTool,
  ]

  const extension = defineExtension({
    name: 'clinmesh.compute',
    tools: [...tools],
  })

  return {
    extension,
    tools,
    buildSystemPromptGuidance: buildComputeToolsGuidance,
  }
}
