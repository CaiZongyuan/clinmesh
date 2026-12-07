import {
  defineExtension,
  defineTool,
  type ConversationId,
  type Extension,
  type ToolRegistration,
} from '@earendil-works/pi-durable'
import { z } from 'zod'
import type {
  AgentClinicalDataActor,
  AgentClinicalDataToolBridgePort,
} from '../ports.ts'

const CLINICAL_DATA_ALLOWED_ROLES = new Set([
  'administrator',
  'outpatient-doctor',
  'inpatient-doctor',
  'medical-records',
  'triage-nurse',
  'ward-nurse',
])

const FORBIDDEN_TRUTH_AND_COT_KEYS = new Set([
  'cot',
  'chainOfThought',
  'thinking',
  'reasoning',
  'reasoningContent',
  'hiddenTruth',
  'caseTruth',
  'groundTruth',
  'expectedDiagnosis',
  'expectedTreatment',
  'expectedScore',
  'scenarioHiddenFacts',
])

export interface ClinicalDataToolsBundle {
  readonly extension: Extension
  readonly tools: readonly ToolRegistration[]
  readonly buildSystemPromptGuidance: () => string
}

export function buildClinicalDataToolsGuidance(): string {
  return [
    '## 脱敏病历快照与协作轨迹工具（Clinical Data Projections）',
    '- 通过 `tool_search({ domain: "clinical_data" })` 按需加载 5 个工具（`clinical_records_list` / `clinical_record_get` / `clinical_record_create_snapshot` / `clinical_trajectories_list` / `clinical_trajectory_get`）。',
    '- 合规与隐私边界：所有返回内容均自动剥离模型思考链（CoT）与未公开病例真值（Case Truth）；当会话绑定单患者接诊时，严格限制仅可查询该绑定患者的数据。',
  ].join('\n')
}

function scrubClinicalDataOutput(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(item => scrubClinicalDataOutput(item))
  }
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
      if (FORBIDDEN_TRUTH_AND_COT_KEYS.has(key)) continue
      out[key] = scrubClinicalDataOutput(val)
    }
    return out
  }
  return value
}

function formatJsonOutput(value: unknown, maxChars = 16_000): string {
  const scrubbed = scrubClinicalDataOutput(value)
  const text = JSON.stringify(scrubbed, null, 2)
  if (text.length <= maxChars) return text
  return `${text.slice(0, maxChars)}\n... [truncated ${text.length - maxChars} chars]`
}

function assertClinicalDataActorAllowed(actor: AgentClinicalDataActor): void {
  if (!CLINICAL_DATA_ALLOWED_ROLES.has(actor.roleCode)) {
    throw new Error(`CLINICAL_DATA_FORBIDDEN: 当前角色 "${actor.roleCode}" 无权访问病历快照与协作轨迹工具。`)
  }
}

function enforceBoundPatientScope(
  actor: AgentClinicalDataActor,
  requestedPatientId: string | undefined,
): string | undefined {
  if (actor.patientId && actor.roleCode !== 'administrator') {
    if (requestedPatientId && requestedPatientId !== actor.patientId) {
      throw new Error(
        `PATIENT_SCOPE_MISMATCH: 当前会话已绑定患者 ${actor.patientId}，禁止跨患者查询 ${requestedPatientId}。`,
      )
    }
    return actor.patientId
  }
  return requestedPatientId
}

const listRecordsArgsSchema = z.object({
  patientId: z.string().trim().min(1).max(128).optional(),
  encounterId: z.string().trim().min(1).max(128).optional(),
  sourceEpoch: z.string().trim().min(1).max(64).optional(),
}).strict()

const getRecordArgsSchema = z.object({
  exportId: z.string().trim().min(1).max(128),
}).strict()

const createSnapshotArgsSchema = z.object({
  patientId: z.string().trim().min(1).max(128),
  encounterId: z.string().trim().min(1).max(128).optional(),
  reason: z.string().trim().min(1).max(400).optional(),
}).strict()

const listTrajectoriesArgsSchema = z.object({
  runId: z.string().trim().min(1).max(128).optional(),
  patientId: z.string().trim().min(1).max(128).optional(),
  encounterId: z.string().trim().min(1).max(128).optional(),
  sourceEpoch: z.string().trim().min(1).max(64).optional(),
}).strict()

const getTrajectoryArgsSchema = z.object({
  exportId: z.string().trim().min(1).max(128),
}).strict()

export function createClinicalDataToolsBundle(options: {
  readonly bridgeRef: { current?: AgentClinicalDataToolBridgePort | undefined }
  readonly resolveActor: (conversationId: ConversationId) => Promise<AgentClinicalDataActor>
}): ClinicalDataToolsBundle {
  const requireBridge = (): AgentClinicalDataToolBridgePort => {
    const bridge = options.bridgeRef.current
    if (bridge === undefined) {
      throw new Error('CLINICAL_DATA_BRIDGE_UNAVAILABLE: 病历快照与轨迹投影模块当前未启用。')
    }
    return bridge
  }

  const listRecordsTool = defineTool({
    name: 'clinical_records_list',
    description: '列出当前工作区已生成的去标识化患者病历快照（Patient Record Snapshot v1），支持按 patientId / encounterId / sourceEpoch 筛选。',
    parameters: {
      type: 'object',
      properties: {
        patientId: { type: 'string', description: '可选患者 ID 筛选' },
        encounterId: { type: 'string', description: '可选接诊 ID 筛选' },
        sourceEpoch: { type: 'string', description: '可选来源纪元筛选' },
      },
      additionalProperties: false,
    },
    deferred: true,
    callers: ['model'],
    replay: 'safe',
    execute: async (raw, api) => {
      const bridge = requireBridge()
      const actor = await options.resolveActor(api.conversationId)
      assertClinicalDataActorAllowed(actor)
      const args = listRecordsArgsSchema.parse(raw ?? {})
      const effectivePatientId = enforceBoundPatientScope(actor, args.patientId)
      const result = bridge.listPatientRecords(actor, {
        ...(effectivePatientId ? { patientId: effectivePatientId } : {}),
        ...(args.encounterId ? { encounterId: args.encounterId } : {}),
        ...(args.sourceEpoch ? { sourceEpoch: args.sourceEpoch } : {}),
      })
      return {
        output: [{ type: 'text', text: formatJsonOutput(result) }],
      }
    },
  })

  const getRecordTool = defineTool({
    name: 'clinical_record_get',
    description: '读取指定去标识化患者病历快照（exportId）的结构化 FHIR 投影与问诊摘要（自动剥离未公开真值）。',
    parameters: {
      type: 'object',
      properties: {
        exportId: { type: 'string', description: '病历快照导出 ID' },
      },
      required: ['exportId'],
      additionalProperties: false,
    },
    deferred: true,
    callers: ['model'],
    replay: 'safe',
    execute: async (raw, api) => {
      const bridge = requireBridge()
      const actor = await options.resolveActor(api.conversationId)
      assertClinicalDataActorAllowed(actor)
      const args = getRecordArgsSchema.parse(raw)
      const detail = await bridge.inspectPatientRecord(actor, args.exportId)
      if (
        actor.patientId
        && actor.roleCode !== 'administrator'
        && detail.manifest.patientId !== actor.patientId
      ) {
        throw new Error(`PATIENT_SCOPE_MISMATCH: 该病历快照不属于当前会话绑定患者 ${actor.patientId}。`)
      }
      return {
        output: [{ type: 'text', text: formatJsonOutput(detail) }],
      }
    },
  })

  const createSnapshotTool = defineTool({
    name: 'clinical_record_create_snapshot',
    description: '为指定患者或接诊生成一份可复现、去标识化的 Patient Record Snapshot v1 离线快照资产。',
    parameters: {
      type: 'object',
      properties: {
        patientId: { type: 'string', description: '目标患者 ID' },
        encounterId: { type: 'string', description: '可选限定单次接诊 ID' },
        reason: { type: 'string', description: '快照用途说明' },
      },
      required: ['patientId'],
      additionalProperties: false,
    },
    deferred: true,
    callers: ['model'],
    replay: 'unsafe',
    execute: async (raw, api) => {
      const bridge = requireBridge()
      const actor = await options.resolveActor(api.conversationId)
      assertClinicalDataActorAllowed(actor)
      const args = createSnapshotArgsSchema.parse(raw)
      const effectivePatientId = enforceBoundPatientScope(actor, args.patientId)!
      const snapshot = await bridge.exportPatientRecord(actor, {
        patientId: effectivePatientId,
        ...(args.encounterId ? { encounterId: args.encounterId } : {}),
        ...(args.reason ? { reason: args.reason } : {}),
      })
      return {
        output: [{ type: 'text', text: formatJsonOutput(snapshot) }],
      }
    },
  })

  const listTrajectoriesTool = defineTool({
    name: 'clinical_trajectories_list',
    description: '列出临床协同轨迹投影（Collaboration Trajectory v1，已剥离模型 CoT 与隐藏真值），用于教学复盘与质量审计。',
    parameters: {
      type: 'object',
      properties: {
        runId: { type: 'string', description: '可选仿真运行 ID' },
        patientId: { type: 'string', description: '可选患者 ID' },
        encounterId: { type: 'string', description: '可选接诊 ID' },
        sourceEpoch: { type: 'string', description: '可选来源纪元' },
      },
      additionalProperties: false,
    },
    deferred: true,
    callers: ['model'],
    replay: 'safe',
    execute: async (raw, api) => {
      const bridge = requireBridge()
      const actor = await options.resolveActor(api.conversationId)
      assertClinicalDataActorAllowed(actor)
      const args = listTrajectoriesArgsSchema.parse(raw ?? {})
      const effectivePatientId = enforceBoundPatientScope(actor, args.patientId)
      const result = bridge.listTrajectories(actor, {
        ...(args.runId ? { runId: args.runId } : {}),
        ...(effectivePatientId ? { patientId: effectivePatientId } : {}),
        ...(args.encounterId ? { encounterId: args.encounterId } : {}),
        ...(args.sourceEpoch ? { sourceEpoch: args.sourceEpoch } : {}),
      })
      return {
        output: [{ type: 'text', text: formatJsonOutput(result) }],
      }
    },
  })

  const getTrajectoryTool = defineTool({
    name: 'clinical_trajectory_get',
    description: '读取指定临床协同轨迹（exportId）的完整事件流与审批链路（双层剥离 CoT 与 Case Truth）。',
    parameters: {
      type: 'object',
      properties: {
        exportId: { type: 'string', description: '协同轨迹导出 ID' },
      },
      required: ['exportId'],
      additionalProperties: false,
    },
    deferred: true,
    callers: ['model'],
    replay: 'safe',
    execute: async (raw, api) => {
      const bridge = requireBridge()
      const actor = await options.resolveActor(api.conversationId)
      assertClinicalDataActorAllowed(actor)
      const args = getTrajectoryArgsSchema.parse(raw)
      const detail = await bridge.inspectTrajectory(actor, args.exportId)
      if (
        actor.patientId
        && actor.roleCode !== 'administrator'
        && detail.manifest.patientId
        && detail.manifest.patientId !== actor.patientId
      ) {
        throw new Error(`PATIENT_SCOPE_MISMATCH: 该协同轨迹不属于当前会话绑定患者 ${actor.patientId}。`)
      }
      return {
        output: [{ type: 'text', text: formatJsonOutput(detail) }],
      }
    },
  })

  const tools: readonly ToolRegistration[] = [
    listRecordsTool,
    getRecordTool,
    createSnapshotTool,
    listTrajectoriesTool,
    getTrajectoryTool,
  ]

  const extension = defineExtension({
    name: 'clinmesh.clinical_data',
    tools: [...tools],
  })

  return {
    extension,
    tools,
    buildSystemPromptGuidance: buildClinicalDataToolsGuidance,
  }
}
