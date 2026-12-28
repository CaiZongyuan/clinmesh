import { isActiveOutpatientPrescription } from '@clinmesh/core/medication-safety'
import { buildRoleAgentCapabilitiesManifest } from '@clinmesh/contracts/agent-capabilities'
import {
  updateAgentExecutionPolicyRequestSchema,
  type AgentContentBlock,
  type AgentDevReflectionListItem,
  type AgentDevReflectionSettings,
  type AgentExecutionPolicy,
  type AgentSessionDetail,
  type AgentSessionMessage,
  type AgentSessionSseEvent,
  type AgentSessionSummary,
  type ClinicalEntitiesResponse,
  type ClinicianMemoryItem,
  type LlmProviderCatalogResponse,
  type LlmProviderStatusResponse,
  type ModelCallDetail,
  type ModelCallSummary,
  type SessionContextResponse,
  type SideChatResponse,
  type TestLlmProviderResponse,
} from '@clinmesh/contracts/agent-sessions'
import {
  WIDGET_RUNTIME_VERSION,
  utf8ByteLength,
  type ArtifactSummary,
  type ArtifactVersionDetail,
} from '@clinmesh/contracts/artifacts'
import type { ClinicalPromptBundle } from '@clinmesh/contracts/clinical-prompt-cards'
import type { ClinicalScoreBundle } from '@clinmesh/contracts/clinical-scores'
import {
  CHANGESET_GROUP_STEP_NO,
  adoptClinicalChangesetRequestSchema,
  canonicalJsonStringify,
  changesetGroupSlotKey,
  dismissClinicalChangesetRequestSchema,
  restoreClinicalChangesetRequestSchema,
  editClinicalChangesetRequestSchema,
  isEnabledChangesetGroupKind,
  parseChangesetFieldPath,
  prescriptionGroupItemSchema,
  prescriptionSheetGroupPayloadSchema,
  previewClinicalChangesetSignRequestSchema,
  proposeClinicalChangesetRequestSchema,
  signClinicalChangesetRequestSchema,
  validateChangesetGroupPayload,
  type AdoptedDraftAuditEntry,
  type ChangesetAgentDraftEntry,
  type ChangesetSignGroupOutcome,
  type ChangesetSignPreviewGroupResult,
  type ChangesetStaticPrecheckResult,
  type ClinicalChangesetGroupKind,
  type ClinicalChangesetGroupView,
  type ClinicalChangesetInvestigationKind,
  type ClinicalChangesetOrderAction,
  type ClinicalChangesetSignPreviewResult,
  type ClinicalChangesetSubjectKind,
  type ClinicalChangesetView,
  type ProposeClinicalChangesetData,
  type ProposeClinicalChangesetInput,
  type ProposeClinicalChangesetResponse,
} from '@clinmesh/contracts/clinical-proposal'
import {
  PRACTITIONER_ROLE_HEADER,
  type ClinicalCatalog,
  type DoctorCaseDetail,
  type DoctorCompletedCaseList,
  type EncounterCompletionPreview,
  type ScenarioState,
  type SessionContext,
  type billingQueueSchema,
  type doctorQueueSchema,
  type patientSearchSchema,
  type pharmacyQueueSchema,
} from '@clinmesh/contracts/his'
import type { z } from 'zod'

type BillingQueue = z.infer<typeof billingQueueSchema>
type DoctorQueue = z.infer<typeof doctorQueueSchema>
type PatientSearch = z.infer<typeof patientSearchSchema>
type PharmacyQueue = z.infer<typeof pharmacyQueueSchema>
import type { OpenArtifactStatusResponse } from '@clinmesh/contracts/open-artifact'
import type { OrderSetDraftBundle } from '@clinmesh/contracts/order-set-templates'
import {
  VOICE_SAMPLE_RATE,
  type VoiceConfigResponse,
} from '@clinmesh/contracts/voice'
import { createLandingDoctorCaseDetail } from '../landing/landing-fixtures.ts'

/**
 * ClinMesh 浏览器端确定性沙箱 API + SSE 运行时。
 *
 * 合规与边界：
 * - 100% 内存内合成数据，零外部网络请求、零真实后端、零真实患者信息与医学像素。
 * - 所有响应严格对齐 `@clinmesh/contracts` Zod 契约，驱动真实 `@clinmesh/web` (`WebApp`) 运行。
 */

export const SANDBOX_WORKSPACE_ID = 'ws-sandbox-demo'
export const SANDBOX_EPOCH = 'epoch-demo-1'
export const SANDBOX_SCENARIO_RUN_ID = 'run-sandbox-chest-pain-001'
export const SANDBOX_PRIMARY_SESSION_ID = 'sess-demo-chest-pain'
export const SANDBOX_SECONDARY_SESSION_ID = 'sess-demo-ward-handoff'
export const SANDBOX_BRIEF_ARTIFACT_ID = 'art_chest_pain_brief01'
export const SANDBOX_BRIEF_V1_ID = 'artv_chest_pain_brief01_v1'

const BASE_TIMESTAMP = '2026-11-30T09:18:00.000Z'

interface StoredArtifact {
  summary: ArtifactSummary
  versions: ArtifactVersionDetail[]
}

interface DemoRuntimeOptions {
  /** Streaming step interval in ms (defaults to 420ms; tests can set 10ms). */
  readonly stepDelayMs?: number | undefined
}

export interface DemoApiRuntime {
  readonly handleFetch: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response | null>
  readonly subscribeSession: (sessionId: string, listener: (event: AgentSessionSseEvent) => void) => () => void
  readonly getPrimarySessionId: () => string
  readonly reset: () => void
  readonly dispose: () => void
}

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
    },
  })
}

function errorResponse(
  status: number,
  code: string,
  message: string,
  details?: Record<string, unknown>,
): Response {
  return jsonResponse({
    error: {
      code,
      message,
      ...(details === undefined ? {} : { details }),
    },
  }, status)
}

function nowIso(): string {
  return new Date().toISOString()
}

async function sha256Hex(value: string): Promise<string> {
  const subtle = globalThis.crypto?.subtle
  if (subtle !== undefined) {
    const bytes = new TextEncoder().encode(value)
    const digest = await subtle.digest('SHA-256', bytes)
    return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('')
  }
  // Fallback deterministic 64-hex digest for restricted non-secure contexts lacking SubtleCrypto.
  const state = [0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19]
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i)
    const idx = i & 7
    state[idx] = Math.imul((state[idx]! ^ code) + 0x9e3779b9, 0x85ebca6b) >>> 0
    state[(idx + 1) & 7] = (state[(idx + 1) & 7]! + ((state[idx]! << 5) | (state[idx]! >>> 27))) >>> 0
  }
  return state.map(word => word.toString(16).padStart(8, '0')).join('')
}

function changesetKey(subjectKind: ClinicalChangesetSubjectKind, subjectId: string): string {
  return `${subjectKind}:${subjectId}`
}

function cloneValue<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T
}

function hasAdoptedContent(groupKind: ClinicalChangesetGroupKind, payload: Record<string, unknown>): boolean {
  if (groupKind === 'diagnosis-set' || groupKind === 'investigation-batch' || groupKind === 'prescription-sheet') {
    return Array.isArray(payload.items) && payload.items.length > 0
  }
  if (groupKind === 'medication-conclusion') {
    return payload.decision === 'no-medication'
  }
  return Object.values(payload).some(value => {
    if (value === undefined || value === null) return false
    if (typeof value === 'string') return value.trim().length > 0
    if (Array.isArray(value)) return value.length > 0
    return true
  })
}

function createEmptyGroupPayload(groupKind: ClinicalChangesetGroupKind): Record<string, unknown> {
  if (groupKind === 'diagnosis-set' || groupKind === 'investigation-batch' || groupKind === 'prescription-sheet') {
    return { items: [] }
  }
  return {}
}

function defaultCatalogOperationForGroup(
  groupKind: ClinicalChangesetGroupKind,
  investigationKind: ClinicalChangesetInvestigationKind | null,
): string {
  switch (groupKind) {
    case 'clinical-note': return 'encounter.clinical-document.sign'
    case 'diagnosis-set': return 'encounter.diagnosis.confirm'
    case 'investigation-batch':
      if (investigationKind === 'imaging') return 'encounter.imaging.request.issue'
      if (investigationKind === 'examination') return 'encounter.examination.request.issue'
      if (investigationKind === 'pathology') return 'encounter.pathology.request.issue'
      return 'encounter.laboratory.request.issue'
    case 'prescription-sheet': return 'his.outpatient.prescription.issue'
    case 'medication-conclusion': return 'encounter.medication-conclusion.confirm-none'
    case 'inpatient-order': return 'inpatient.order.issue'
    case 'inpatient-discharge': return 'inpatient.discharge.request'
    case 'longitudinal-action': return 'longitudinal.action.apply'
  }
}

function buildDaptProposalInput(expectedRev: number, turnId: string): ProposeClinicalChangesetInput {
  return {
    subjectKind: 'outpatient',
    subjectId: 'case-landing-001',
    expectedRev,
    turnId,
    proposals: [
      {
        groupKind: 'prescription-sheet',
        entries: [
          {
            draftId: 'draft-rx-aspirin',
            fieldPath: 'prescription.items[rx-med-aspirin-100]',
            operation: 'list-add',
            rowId: 'rx-med-aspirin-100',
            value: {
              rowId: 'rx-med-aspirin-100',
              catalogItemId: 'med-aspirin-100',
              doseText: '100 mg',
              frequencyCode: 'qd',
              routeCode: 'PO',
              quantity: 1,
              courseDays: 14,
              instructions: '餐后整片吞服',
            },
            rationale: 'NSTE-ACS 抗血小板基础治疗建议；与青霉素过敏史无交叉冲突。',
            sourceReferences: [
              { reference: 'Encounter/enc-landing-001', versionId: '3' },
              { reference: 'Observation/obs-ctni-1', versionId: '1' },
            ],
          },
          {
            draftId: 'draft-rx-clopidogrel',
            fieldPath: 'prescription.items[rx-med-clopidogrel-75]',
            operation: 'list-add',
            rowId: 'rx-med-clopidogrel-75',
            value: {
              rowId: 'rx-med-clopidogrel-75',
              catalogItemId: 'med-clopidogrel-75',
              doseText: '75 mg',
              frequencyCode: 'qd',
              routeCode: 'PO',
              quantity: 1,
              courseDays: 14,
              instructions: '每日固定时间服用',
            },
            rationale: '联合阿司匹林双联抗血小板治疗建议；eGFR 86 mL/min/1.73m² 无需减量。',
            sourceReferences: [
              { reference: 'Encounter/enc-landing-001', versionId: '3' },
              { reference: 'Observation/obs-ctni-1', versionId: '1' },
            ],
          },
        ],
      },
    ],
  }
}

function createInitialSessionContext(): SessionContext {
  return {
    actor: {
      actorId: 'user-demo-doctor',
      epoch: SANDBOX_EPOCH,
      locationId: 'loc-cardiology-clinic-1',
      organizationId: 'org-clinmesh-demo',
      practitionerId: 'prac-chen-ming',
      practitionerRoleId: 'role-outpatient-doctor',
      roleCode: 'outpatient-doctor',
      scenarioRunId: SANDBOX_SCENARIO_RUN_ID,
      workspaceId: SANDBOX_WORKSPACE_ID,
    },
    availableRoles: [
      {
        code: 'outpatient-doctor',
        id: 'role-outpatient-doctor',
        locationId: 'loc-cardiology-clinic-1',
        locationName: '心内科门诊 1 诊室',
        organizationId: 'org-clinmesh-demo',
        practitionerId: 'prac-chen-ming',
        practitionerName: '陈明',
      },
      {
        code: 'triage-nurse',
        id: 'role-triage-nurse',
        locationId: 'loc-outpatient-triage',
        locationName: '门诊预检分诊台',
        organizationId: 'org-clinmesh-demo',
        practitionerId: 'prac-zhao-min',
        practitionerName: '赵敏',
      },
      {
        code: 'pharmacist',
        id: 'role-pharmacist',
        locationId: 'loc-outpatient-pharmacy',
        locationName: '门诊审方发药窗口',
        organizationId: 'org-clinmesh-demo',
        practitionerId: 'prac-zhou-lin',
        practitionerName: '周琳',
      },
      {
        code: 'cashier',
        id: 'role-cashier',
        locationId: 'loc-outpatient-billing',
        locationName: '门诊收费窗口',
        organizationId: 'org-clinmesh-demo',
        practitionerId: 'prac-li-fang',
        practitionerName: '李芳',
      },
      {
        code: 'inpatient-doctor',
        id: 'role-inpatient-doctor',
        locationId: 'loc-cardiology-ward-1',
        locationName: '心内科一病区',
        organizationId: 'org-clinmesh-demo',
        practitionerId: 'prac-chen-ming',
        practitionerName: '陈明',
      },
    ],
    user: {
      email: 'chen.ming@clinmesh.local',
      id: 'user-demo-doctor',
      name: '陈明',
    },
    worldMode: 'sandbox',
  }
}

function createInitialBriefMarkdown(): string {
  return [
    '# 林建国（合成样例）· NSTE-ACS 胸痛风险与开单简报',
    '',
    '> 本文档由 ClinMesh 临床助手基于当前医生可见视图自动汇总，仅作演示参考；所有处方建议均先进入待签批变更草稿层，须经医生在门诊工作台中栏采纳并核对签署。',
    '',
    '## 1. 关键临床指标速览',
    '',
    '| 评估维度 | 观测值与门禁判定 |',
    '| --- | --- |',
    '| 生命体征 | BP `146/88 mmHg` · HR `84 bpm` · SpO2 `98%`（血流动力学暂稳） |',
    '| 高敏肌钙蛋白 I | **`0.068 ng/mL` ↑**（参考 `<0.04`，提示急性心肌损伤，建议 1h/3h 复查） |',
    '| 肾功能估算 | eGFR `86 mL/min/1.73m²` · 肌酐 `84 μmol/L`（常规抗栓暂无需减量） |',
    '| 过敏硬红线 | **青霉素过敏 (`PENICILLIN`)** · β-内酰胺青霉素类开单强拦截 |',
    '',
    '## 2. 指南核验与下一步处置建议',
    '',
    '1. **首版病历与主诊断**：已完成签署（`I20.0 不稳定型心绞痛`、`I10 原发性高血压`），满足门诊开单前置条件。',
    '2. **双联抗血小板建议**：可提出阿司匹林肠溶片 `100 mg qd` + 硫酸氢氯吡格雷片 `75 mg qd` 草稿（签批前零处方、零账单、零药房队列，须医生在门诊工作台中栏采纳并核对签署）。',
    '3. **复检追踪**：动态复查 12 导联心电图及高敏肌钙蛋白 I，若胸痛持续或 ST 段动态演变立即启动胸痛中心绿色通道。',
  ].join('\n')
}

function createModelCallSummary(overrides: Partial<ModelCallSummary> & { id: string; seq: number }): ModelCallSummary {
  return {
    id: overrides.id,
    seq: overrides.seq,
    purpose: overrides.purpose ?? 'TURN',
    provider: overrides.provider ?? 'mock',
    model: overrides.model ?? 'clinmesh-demo-synthetic-v1',
    contextWindow: overrides.contextWindow ?? 128_000,
    maxOutputTokens: overrides.maxOutputTokens ?? 8_192,
    startedAt: overrides.startedAt ?? BASE_TIMESTAMP,
    endedAt: overrides.endedAt ?? '2026-11-30T09:18:01.620Z',
    durationMs: overrides.durationMs ?? 1_620,
    ttftMs: overrides.ttftMs ?? 190,
    tokensPerSecond: overrides.tokensPerSecond ?? 71.4,
    status: overrides.status ?? 'COMPLETED',
    usage: overrides.usage ?? {
      promptTokens: 11_420,
      inputTokens: 11_420,
      outputTokens: 642,
      cacheReadTokens: 8_960,
      cacheWriteTokens: 480,
      totalTokens: 12_062,
      source: 'SIMULATED',
    },
    estimate: overrides.estimate ?? {
      byKind: {
        INSTRUCTIONS: 2_240,
        CLINICAL_CONTEXT: 3_180,
        COMPACTED_SUMMARY: 0,
        TOOL_DEFINITION: 3_920,
        USER_MESSAGE: 240,
        ASSISTANT_MESSAGE: 860,
        REASONING: 420,
        TOOL_CALL: 280,
        TOOL_RESULT: 922,
      },
      inputTokens: 11_420,
      outputTokens: 642,
      excludedTokens: 0,
    },
    includedCount: overrides.includedCount ?? 12,
    excludedCount: overrides.excludedCount ?? 0,
    responseToolNames: overrides.responseToolNames ?? ['macro_clinical_briefing', 'read_lab_results', 'create_artifact'],
    hasDetail: overrides.hasDetail ?? true,
    assistantEntryId: overrides.assistantEntryId ?? 2,
  }
}

function createProviderCatalog(): LlmProviderCatalogResponse {
  const serverDefault: LlmProviderStatusResponse = {
    serverDefaultConfigured: true,
    serverDefaultProvider: 'mock',
    serverDefaultModel: 'clinmesh-demo-synthetic-v1',
  }
  return {
    discoveryEnabled: true,
    scannedAt: BASE_TIMESTAMP,
    serverDefault,
    localProviders: [
      {
        id: 'sandbox-deterministic-v1',
        source: 'pi',
        providerKey: 'clinmesh-sandbox',
        displayName: 'ClinMesh 确定性临床沙箱',
        api: 'mock',
        baseUrlHost: null,
        originPath: 'sandbox://browser-in-memory',
        authReady: true,
        authKind: 'none',
        defaultModelId: 'clinmesh-demo-synthetic-v1',
        defaultThinkingLevel: 'medium',
        models: [
          {
            id: 'clinmesh-demo-synthetic-v1',
            name: 'ClinMesh Clinical Sandbox v1',
            api: 'mock',
            contextWindow: 128_000,
            maxTokens: 8_192,
            reasoning: true,
            supportedThinkingLevels: ['off', 'low', 'medium', 'high'],
            supportsAdaptiveThinking: true,
            defaultThinkingLevel: 'medium',
            isDefault: true,
          },
        ],
      },
    ],
  }
}

function createVoiceConfig(): VoiceConfigResponse {
  return {
    sttProvider: 'web-speech',
    ttsProvider: 'web-speech',
    sttAvailable: false,
    ttsAvailable: false,
    browserFallbackAllowed: true,
    ttsOptions: [],
    serverTokenConfigured: false,
    defaultVoice: null,
    sampleRate: VOICE_SAMPLE_RATE,
    voices: [],
  }
}

function createOpenArtifactStatus(): OpenArtifactStatusResponse {
  return {
    config: {
      enabled: false,
      autoStart: false,
      allowRemoteTypes: false,
      allowInClinicalDrawer: false,
    },
    defaults: {
      enabled: false,
      autoStart: false,
      allowRemoteTypes: false,
      allowInClinicalDrawer: false,
    },
    runtimeAvailable: false,
    runtimeVersion: null,
    daemonState: 'disabled',
    daemonUrl: null,
    daemonError: null,
    workspaceDir: 'sandbox://artifacts',
    embedOrigins: [],
    types: [],
    artifacts: [],
  }
}

function createDefaultDevReflectionSettings(): AgentDevReflectionSettings {
  return {
    enabled: true,
    allowModelSelfReflection: true,
    consecutiveErrorThreshold: 3,
    maxTurnToolCalls: 16,
    maxTurnDurationSec: 90,
    minToolCallsForSlowTrigger: 4,
    maxTurnApprovals: 4,
    cooldownMinutes: 15,
  }
}

function createSeededDevReflections(): AgentDevReflectionListItem[] {
  return [
    {
      reflectionId: 'refl-demo-001',
      sessionId: SANDBOX_PRIMARY_SESSION_ID,
      sessionTitle: '林建国 · 胸痛评估与开单把关',
      roleCode: 'outpatient-doctor',
      source: 'watchdog',
      category: 'schema-friction',
      title: '门诊开单前置核验合并至 macro_outpatient_write_preflight',
      symptom: '早期多轮工具调用需分别读取病历签署、主诊断确认与过敏史，单轮耗时偏高。',
      rootCause: '缺少面向开单场景的单次并行前置检查宏工具。',
      suggestedFix: '使用 macro_outpatient_write_preflight 一次性返回签署状态、过敏红线与费用预估。',
      affectedTools: ['macro_outpatient_write_preflight', 'clinical_changeset_propose'],
      telemetry: {
        turnToolCalls: 3,
        turnErrors: 0,
        turnApprovals: 1,
        turnDurationMs: 1_620,
        topErrorCode: null,
      },
      status: 'saved',
      savedPath: 'docs/decisions/implemented/architecture/2026-11-29-interactive-product-landing-page.md',
      createdAt: BASE_TIMESTAMP,
    },
  ]
}

function createSeededMemories(): ClinicianMemoryItem[] {
  return [
    {
      id: 'mem-demo-1',
      content: '高敏肌钙蛋白 I 升高时，优先在临床简报首屏列出 GRACE/TIMI 危险因素与复查时间窗。',
      status: 'approved',
      source: 'user',
      createdAt: BASE_TIMESTAMP,
      updatedAt: BASE_TIMESTAMP,
    },
    {
      id: 'mem-demo-2',
      content: '拟开立抗感染或抗栓处方前，显式核对患者过敏史红线与近期 eGFR。',
      status: 'approved',
      source: 'assistant',
      createdAt: BASE_TIMESTAMP,
      updatedAt: BASE_TIMESTAMP,
    },
  ]
}

function createClinicalEntities(): ClinicalEntitiesResponse {
  return {
    encounterId: 'enc-landing-001',
    caseId: 'case-landing-001',
    entities: [
      {
        id: 'ent-vitals-1',
        kind: 'vitals',
        label: '分诊生命体征',
        summary: 'BP 146/88 · HR 84 · SpO2 98% · T 36.6°C',
        detailText: '分诊生命体征：血压 146/88 mmHg，心率 84 次/分，呼吸 18 次/分，体温 36.6°C，血氧饱和度 98%。',
      },
      {
        id: 'ent-lab-1',
        kind: 'lab',
        label: '高敏肌钙蛋白 I (hs-cTnI)',
        summary: '0.068 ng/mL ↑（参考 <0.04）',
        detailText: '高敏肌钙蛋白 I：0.068 ng/mL（参考范围 <0.04 ng/mL，偏高）；血肌酐 84 μmol/L，eGFR 86 mL/min/1.73m²。',
      },
      {
        id: 'ent-med-1',
        kind: 'medications',
        label: '过敏史红线：青霉素',
        summary: 'PENICILLIN · 临床质控硬红线',
        detailText: '已记录过敏史：青霉素过敏（PENICILLIN）。任何含青霉素类 β-内酰胺药物均会被系统硬拦截。',
      },
      {
        id: 'ent-consult-1',
        kind: 'consultation',
        label: '主诉与现病史',
        summary: '阵发性胸闷伴胸骨后压榨感 2 小时',
        detailText: '患者林建国（58 岁，男），阵发性胸闷伴胸骨后压榨感 2 小时，活动后加重、休息约 10 分钟缓解，既往高血压 6 年。',
      },
    ],
  }
}

function createClinicalCatalog(): Extract<ClinicalCatalog, { prescriptionConclusionSupported: true }> {
  return {
    prescriptionConclusionSupported: true,
    diagnoses: [
      {
        id: 'icd-i20-0',
        code: 'I20.0',
        nameZh: '不稳定型心绞痛',
        nameEn: 'Unstable angina',
        system: 'https://clinmesh.local/icd-10',
        version: 1,
      },
      {
        id: 'icd-i10',
        code: 'I10',
        nameZh: '原发性高血压',
        nameEn: 'Essential hypertension',
        system: 'https://clinmesh.local/icd-10',
        version: 1,
      },
    ],
    laboratory: [
      {
        id: 'lab-hs-ctni',
        nameZh: '高敏肌钙蛋白 I (hs-cTnI)',
        nameEn: 'High-sensitivity cardiac troponin I',
        priceFen: 5800,
        version: 1,
        allowedIndicationCodes: ['I20.0', 'R07.4'],
        contraindicatedAllergyCodes: [],
      },
      {
        id: 'lab-bmp',
        nameZh: '肾功能与电解质套餐',
        nameEn: 'Renal function & electrolytes panel',
        priceFen: 4200,
        version: 1,
        allowedIndicationCodes: ['I20.0', 'I10'],
        contraindicatedAllergyCodes: [],
      },
    ],
    medications: [
      {
        id: 'med-aspirin-100',
        nameZh: '阿司匹林肠溶片',
        nameEn: 'Aspirin enteric-coated tablet',
        priceFen: 620,
        version: 1,
        allowedCombinationIds: ['med-clopidogrel-75'],
        allowedDoseTexts: ['100 mg'],
        allowedFrequencyCodes: ['qd'],
        allowedRouteCodes: ['PO'],
        defaultDoseText: '100 mg',
        defaultFrequencyCode: 'qd',
        defaultRouteCode: 'PO',
        allowedCourseDays: [7, 14, 30],
        allowedQuantities: [1, 2],
        defaultCourseDays: 14,
        defaultQuantity: 1,
        strength: '100 mg',
        unit: '盒',
      },
      {
        id: 'med-clopidogrel-75',
        nameZh: '硫酸氢氯吡格雷片',
        nameEn: 'Clopidogrel bisulfate tablet',
        priceFen: 1200,
        version: 1,
        allowedCombinationIds: ['med-aspirin-100'],
        allowedDoseTexts: ['75 mg'],
        allowedFrequencyCodes: ['qd'],
        allowedRouteCodes: ['PO'],
        defaultDoseText: '75 mg',
        defaultFrequencyCode: 'qd',
        defaultRouteCode: 'PO',
        allowedCourseDays: [7, 14, 30],
        allowedQuantities: [1, 2],
        defaultCourseDays: 14,
        defaultQuantity: 1,
        strength: '75 mg',
        unit: '盒',
      },
    ],
  }
}

function createScenarioState(): ScenarioState {
  return {
    clinicalReview: null,
    epoch: SANDBOX_EPOCH,
    initialStateHash: 'sha256:sandbox-chest-pain-v1',
    kind: 'golden',
    scenarioId: 'golden-nste-acs-outpatient-v1',
    scenarioRunId: SANDBOX_SCENARIO_RUN_ID,
    seed: 20261130,
    status: 'active',
    virtualTime: BASE_TIMESTAMP,
    workspaceId: SANDBOX_WORKSPACE_ID,
  }
}

function createEncounterCompletion(
  detail: DoctorCaseDetail,
  unadoptedDraftCount: number,
  adoptedDraftGroupCount: number,
): EncounterCompletionPreview {
  const hasMedicationConclusion = (detail.medicationConclusion?.prescriptions?.length ?? 0) > 0
    || detail.medicationConclusion?.noMedication !== undefined
  const noPendingDrafts = unadoptedDraftCount === 0 && adoptedDraftGroupCount === 0
  return {
    canComplete: hasMedicationConclusion && noPendingDrafts,
    encounterId: detail.encounter.id,
    encounterVersion: detail.encounter.versionId,
    items: [
      { code: 'primary-diagnosis-confirmed', status: 'complete', statusText: '主诊断已确认（不稳定型心绞痛）', target: 'diagnosis' },
      { code: 'clinical-document-signed', status: 'complete', statusText: '首版门诊病历已电子签名', target: 'clinical-document' },
      { code: 'required-reports-acknowledged', status: 'complete', statusText: '当前可见关键检验报告已阅知', target: 'laboratory' },
      {
        code: 'medication-conclusion-recorded',
        status: hasMedicationConclusion ? 'complete' : 'incomplete',
        statusText: hasMedicationConclusion ? '用药方案已确认签发' : '待确认用药方案或无药结论',
        target: 'medication-conclusion',
      },
      {
        code: 'no-pending-drafts',
        status: noPendingDrafts ? 'complete' : 'incomplete',
        statusText: noPendingDrafts ? '无未提交草稿' : '存在待核对或待签批变更草稿',
        target: 'clinical-document',
      },
      { code: 'disposition-complete', status: 'complete', statusText: '处置去向已记录', target: 'clinical-document' },
      { code: 'follow-up-complete', status: 'complete', statusText: '随访提醒已完善', target: 'clinical-document' },
    ],
  }
}

function createClinicalScores(detail: DoctorCaseDetail): ClinicalScoreBundle {
  return {
    encounterId: detail.encounter.id,
    encounterVersion: detail.encounter.versionId,
    evaluatedAt: BASE_TIMESTAMP,
    riskAssessment: {
      effectiveStSegmentDeviation: null,
      observationId: 'obs-risk-landing-1',
      observationVersion: '1',
      provenanceId: 'prov-risk-landing-1',
      recordedAt: BASE_TIMESTAMP,
      recordedBy: 'prac-chen-ming',
      revision: 1,
      values: {
        anginaEpisodes24h: 2,
        aspirinUsedLast7Days: false,
        cardiacArrestOnAdmission: false,
        familyHistoryPrematureCad: false,
        killipClass: 'I',
        knownCoronaryStenosisGe50: null,
        priorBleedingHistory: 'negative',
        smokingStatus: 'former',
        stSegmentDeviation: true,
      },
    },
    vitalSigns: {
      bloodPressure: { systolicMmHg: 146, diastolicMmHg: 88 },
      heightCm: 173,
      observationId: 'obs-vitals-landing-1',
      observationVersion: '1',
      oxygenSaturationPct: 98,
      pulseBpm: 84,
      recordedAt: BASE_TIMESTAMP,
      respirationBpm: 18,
      temperatureC: 36.6,
      weightKg: 74,
    },
    scores: [
      {
        id: 'ckd-epi-2021-egfr',
        status: 'complete',
        titleZh: 'CKD-EPI 2021 eGFR',
        titleEn: 'CKD-EPI 2021 eGFR',
        value: 86,
        unit: 'mL/min/1.73m²',
        tierCode: 'g2',
        tierLabelZh: 'G2 轻度下降',
        tierLabelEn: 'G2 Mildly decreased',
        summaryZh: '肾小球滤过率 86 mL/min/1.73m²，常规抗栓剂量适用。',
        summaryEn: 'eGFR 86 mL/min/1.73m²; standard antithrombotic dosing applies.',
        missingInputs: [],
        sourceReferences: [{ label: '血清肌酐', reference: 'Observation/obs-cr-1', versionId: '1' }],
      },
      {
        id: 'cockcroft-gault-crcl',
        status: 'complete',
        titleZh: 'Cockcroft-Gault CrCl',
        titleEn: 'Cockcroft-Gault CrCl',
        value: 88,
        unit: 'mL/min',
        tierCode: 'normal',
        tierLabelZh: '正常范围',
        tierLabelEn: 'Normal',
        summaryZh: '肌酐清除率估算 88 mL/min。',
        summaryEn: 'Estimated CrCl 88 mL/min.',
        missingInputs: [],
        sourceReferences: [{ label: '血清肌酐', reference: 'Observation/obs-cr-1', versionId: '1' }],
      },
      {
        id: 'grace-acs',
        status: 'complete',
        titleZh: 'GRACE 急性冠脉综合征评分',
        titleEn: 'GRACE ACS Score',
        value: 118,
        unit: '分',
        tierCode: 'intermediate',
        tierLabelZh: '中危（109–140）',
        tierLabelEn: 'Intermediate risk',
        summaryZh: 'GRACE 118 分（中危），建议留观复查心肌标志物并尽快完成心内科专科评估。',
        summaryEn: 'GRACE 118 (intermediate risk); serial troponin and cardiology review advised.',
        missingInputs: [],
        sourceReferences: [{ label: '高敏肌钙蛋白 I', reference: 'Observation/obs-ctni-1', versionId: '1' }],
      },
      {
        id: 'timi-ua-nstemi',
        status: 'complete',
        titleZh: 'TIMI UA/NSTEMI 评分',
        titleEn: 'TIMI UA/NSTEMI Score',
        value: 3,
        unit: '分',
        tierCode: 'intermediate',
        tierLabelZh: '中危（3–4 分）',
        tierLabelEn: 'Intermediate risk',
        summaryZh: 'TIMI 3 分（24h 多次心绞痛 + ST 改变 + 心肌标志物升高）。',
        summaryEn: 'TIMI 3 (recurrent angina + ST deviation + elevated biomarker).',
        missingInputs: [],
        sourceReferences: [{ label: '临床风险评估', reference: 'Observation/obs-risk-landing-1', versionId: '1' }],
      },
      {
        id: 'precise-dapt',
        status: 'incomplete',
        titleZh: 'PRECISE-DAPT 出血风险评分',
        titleEn: 'PRECISE-DAPT Bleeding Score',
        value: null,
        unit: '分',
        tierCode: null,
        tierLabelZh: null,
        tierLabelEn: null,
        summaryZh: '待回报血常规（血红蛋白、白细胞计数）后自动计算。',
        summaryEn: 'Awaiting CBC (hemoglobin & WBC) to complete calculation.',
        missingInputs: ['hemoglobin', 'wbc'],
        sourceReferences: [],
      },
      {
        id: 'ascvd-ldl-target',
        status: 'incomplete',
        titleZh: 'ASCVD 降脂目标评估',
        titleEn: 'ASCVD LDL-C Goal Assessment',
        value: null,
        unit: 'mmol/L',
        tierCode: null,
        tierLabelZh: null,
        tierLabelEn: null,
        summaryZh: '待补录近期血脂 LDL-C 结果后评估达标情况。',
        summaryEn: 'Awaiting recent LDL-C measurement.',
        missingInputs: ['ldlCholesterol'],
        sourceReferences: [],
      },
    ],
  }
}

function createClinicalPromptBundle(
  detail: DoctorCaseDetail,
  timing: string | null,
): ClinicalPromptBundle {
  const base: ClinicalPromptBundle = {
    blockedAuditCount: 0,
    cards: [],
    evaluatedAt: BASE_TIMESTAMP,
    historicalReplay: null,
    llmInvocationCount: 0,
    sideBySideGroups: [],
    subjectId: detail.caseId,
    subjectKind: 'outpatient',
  }
  if (timing !== 'encounter-open') {
    return base
  }
  return {
    ...base,
    adviceRun: {
      trigger: 'encounter-start',
      factVersion: 1,
      startedAt: BASE_TIMESTAMP,
      status: 'completed',
      revision: 1,
    },
    adviceHistory: [
      {
        revision: 1,
        recordedAt: BASE_TIMESTAMP,
        patientId: detail.patient.id,
        encounterId: detail.encounter.id,
        factVersion: 1,
        general: {
          judgment: '阵发性胸闷伴胸骨后压榨感 2 小时，活动后加重、休息可缓解；既往高血压 6 年，已登记青霉素过敏，当前血流动力学暂稳。',
          questions: [
            '胸闷发作是否伴冷汗、呼吸困难或向左上肢/下颌放射？',
            '近期是否规律服用氨氯地平，有无消化道出血或溃疡史？',
            '既往有无类似发作及近期心电图或心肌标志物结果？',
          ],
          missing: [
            '最新 12 导联心电图判读结果',
            '连续肌钙蛋白复查与血常规（血红蛋白、血小板）结果',
          ],
        },
        guidance: {
          title: '通用问诊核查摘要',
          explanation: '基于当前可见主诉、体征与过敏记录整理的通用信息核查，供问诊时对照。',
          clause: '通用问诊核查',
          limitation: '仅整理通用层信息，不提供诊断结论与处置指令；具体评估、检查与用药须由医生结合完整证据核对签批。',
        },
        evidence: [],
      },
    ],
  }
}

function createOrderSetDraftBundle(detail: DoctorCaseDetail): OrderSetDraftBundle {
  return {
    drafts: [],
    evaluatedAt: BASE_TIMESTAMP,
    patientFacts: {
      allergies: [{ code: 'PENICILLIN', display: '青霉素过敏', reference: 'AllergyIntolerance/alg-pen-1' }],
      egfr: {
        status: 'present',
        valueMlMin173: 86,
        sourceReferences: [{ label: '血清肌酐', reference: 'Observation/obs-cr-1', versionId: '1' }],
      },
      vitalSigns: {
        status: 'present',
        source: 'triage',
        systolicMmHg: 146,
        diastolicMmHg: 88,
        pulseBpm: 84,
        recordedAt: BASE_TIMESTAMP,
        reference: 'Observation/obs-vitals-landing-1',
        versionId: '1',
      },
      weight: {
        status: 'present',
        weightKg: 74,
        recordedAt: BASE_TIMESTAMP,
        reference: 'Observation/obs-weight-landing-1',
        versionId: '1',
      },
    },
    target: {
      scope: 'outpatient',
      caseId: detail.caseId,
      encounterId: detail.encounter.id,
      encounterVersion: detail.encounter.versionId,
    },
  }
}

function createCohortPatients(): PatientSearch {
  return {
    page: 1,
    pageSize: 20,
    total: 5,
    items: [
      { id: 'pat-landing-001', identifier: 'P-SYN-00018', name: '林建国（合成样例）', gender: 'male', birthDate: '1968-05-14', synthetic: true, versionId: '1' },
      { id: 'pat-landing-002', identifier: 'P-SYN-00024', name: '周素芬（合成样例）', gender: 'female', birthDate: '1959-09-02', synthetic: true, versionId: '1' },
      { id: 'pat-landing-003', identifier: 'P-SYN-00031', name: '郑志强（合成样例）', gender: 'male', birthDate: '1974-03-19', synthetic: true, versionId: '1' },
      { id: 'pat-landing-004', identifier: 'P-SYN-00042', name: '许明兰（合成样例）', gender: 'female', birthDate: '1964-11-27', synthetic: true, versionId: '1' },
      { id: 'pat-landing-005', identifier: 'P-SYN-00057', name: '孙卫东（合成样例）', gender: 'male', birthDate: '1954-07-08', synthetic: true, versionId: '1' },
    ],
  }
}

interface DemoState {
  session: SessionContext
  sessions: Map<string, AgentSessionDetail>
  sessionModelCalls: Map<string, ModelCallSummary[]>
  artifacts: Map<string, StoredArtifact>
  memories: ClinicianMemoryItem[]
  devReflections: AgentDevReflectionListItem[]
  devReflectionSettings: AgentDevReflectionSettings
  executionPolicy: AgentExecutionPolicy
  doctorCase: DoctorCaseDetail
  changesets: Map<string, ClinicalChangesetView>
  billingQueueItems: BillingQueue['items']
  pharmacyQueueItems: PharmacyQueue['items']
  nextSeq: number
}

function createInitialState(): DemoState {
  const session = createInitialSessionContext()
  const baseDoctorCase = createLandingDoctorCaseDetail('ready')
  const doctorCase: DoctorCaseDetail = baseDoctorCase.diagnosis?.confirmation === undefined
    ? baseDoctorCase
    : {
        ...baseDoctorCase,
        diagnosis: {
          ...baseDoctorCase.diagnosis,
          confirmation: {
            ...baseDoctorCase.diagnosis.confirmation,
            entries: baseDoctorCase.diagnosis.confirmation.entries.map(entry => ({
              ...entry,
              verificationStatus: entry.verificationStatus ?? 'confirmed',
            })),
          },
        },
      }
  const briefMd = createInitialBriefMarkdown()
  const briefArtifact: StoredArtifact = {
    summary: {
      artifactId: SANDBOX_BRIEF_ARTIFACT_ID,
      workspaceId: SANDBOX_WORKSPACE_ID,
      epoch: SANDBOX_EPOCH,
      roleCode: 'outpatient-doctor',
      actorId: session.actor.actorId,
      encounterId: doctorCase.encounter.id,
      caseId: doctorCase.caseId,
      patientId: doctorCase.patient.id,
      originatingSessionId: SANDBOX_PRIMARY_SESSION_ID,
      originatingCallId: 'call-seed-artifact-1',
      kind: 'markdown',
      title: '林建国 · NSTE-ACS 胸痛评估与开单简报',
      currentVersionId: SANDBOX_BRIEF_V1_ID,
      currentRevision: 1,
      runtimeVersion: WIDGET_RUNTIME_VERSION,
      archivedAt: null,
      createdAt: BASE_TIMESTAMP,
      updatedAt: BASE_TIMESTAMP,
    },
    versions: [
      {
        versionId: SANDBOX_BRIEF_V1_ID,
        artifactId: SANDBOX_BRIEF_ARTIFACT_ID,
        revision: 1,
        parentVersionId: null,
        restoredFromVersionId: null,
        title: '林建国 · NSTE-ACS 胸痛评估与开单简报',
        language: 'markdown',
        runtimeVersion: WIDGET_RUNTIME_VERSION,
        sources: [
          { kind: 'vital', label: '分诊生命体征 (BP 146/88 · HR 84)', refId: 'Observation/obs-vitals-landing-1' },
          { kind: 'lab', label: '高敏肌钙蛋白 I (0.068 ng/mL)', refId: 'Observation/obs-ctni-1' },
          { kind: 'guideline', label: 'NSTE-ACS 临床路径与青霉素过敏红线', refId: 'policy:clinical-quality-redline' },
        ],
        contentHash: 'sha256:sandbox-brief-v1',
        contentBytes: utf8ByteLength(briefMd),
        actorId: session.actor.actorId,
        sourceSessionId: SANDBOX_PRIMARY_SESSION_ID,
        createdAt: BASE_TIMESTAMP,
        content: briefMd,
      },
    ],
  }

  const call1 = createModelCallSummary({
    id: 'mcall-seed-1',
    seq: 1,
    assistantEntryId: 2,
    durationMs: 1_620,
    responseToolNames: ['macro_clinical_briefing', 'read_lab_results', 'create_artifact'],
  })
  const call2 = createModelCallSummary({
    id: 'mcall-seed-2',
    seq: 2,
    assistantEntryId: 4,
    startedAt: '2026-11-30T09:19:10.000Z',
    endedAt: '2026-11-30T09:19:11.380Z',
    durationMs: 1_380,
    ttftMs: 165,
    tokensPerSecond: 74.2,
    responseToolNames: ['macro_outpatient_write_preflight'],
    usage: {
      promptTokens: 12_890,
      inputTokens: 12_890,
      outputTokens: 418,
      cacheReadTokens: 11_120,
      cacheWriteTokens: 320,
      totalTokens: 13_308,
      source: 'SIMULATED',
    },
  })

  const primaryMessages: AgentSessionMessage[] = [
    {
      id: 'msg-seed-1',
      entryId: 1,
      role: 'user',
      createdAt: BASE_TIMESTAMP,
      blocks: [
        {
          type: 'text',
          text: '接诊 58 岁胸闷 2 小时患者林建国：核查过敏红线与肌钙蛋白，生成一份可预览的胸痛风险与开单简报。',
        },
      ],
      stopReason: null,
      errorMessage: null,
      streaming: false,
    },
    {
      id: 'msg-seed-2',
      entryId: 2,
      role: 'assistant',
      createdAt: '2026-11-30T09:18:01.620Z',
      blocks: [
        {
          type: 'thinking',
          thinking: [
            '1. 先调用 macro_clinical_briefing 读取医生可见的分诊体征、既往高血压史与青霉素过敏红线。',
            '2. 调取高敏肌钙蛋白 I 与肾功能 eGFR，判断 GRACE/TIMI 危险分层。',
            '3. 将结构化评估落盘为持久化 Markdown 简报产物，方便医生在工作区侧栏随时对照与版本回溯。',
          ].join('\n'),
        },
        {
          type: 'tool-call',
          callId: 'call-seed-brief-1',
          name: 'macro_clinical_briefing',
          argumentsJson: JSON.stringify({ caseId: 'case-landing-001', includeAllergies: true }),
          status: 'done',
          output: JSON.stringify({
            patient: '林建国（合成样例）',
            vitals: 'BP 146/88 mmHg, HR 84 bpm, SpO2 98%',
            allergies: ['PENICILLIN (青霉素过敏)'],
            signedClinicalDocument: 'Composition/doc-landing-signed-1',
            primaryDiagnosis: 'I20.0 不稳定型心绞痛',
          }),
        },
        {
          type: 'tool-call',
          callId: 'call-seed-lab-1',
          name: 'read_lab_results',
          argumentsJson: JSON.stringify({ encounterId: 'enc-landing-001', focus: ['hs-cTnI', 'eGFR'] }),
          status: 'done',
          output: JSON.stringify({
            hs_cTnI: { value: 0.068, unit: 'ng/mL', flag: 'HIGH', ref: '<0.04' },
            eGFR: { value: 86, unit: 'mL/min/1.73m²', creatinineUmolL: 84 },
          }),
        },
        {
          type: 'tool-call',
          callId: 'call-seed-artifact-1',
          name: 'create_artifact',
          argumentsJson: JSON.stringify({ kind: 'markdown', title: '林建国 · NSTE-ACS 胸痛评估与开单简报' }),
          status: 'done',
          output: JSON.stringify({ artifactId: SANDBOX_BRIEF_ARTIFACT_ID, versionId: SANDBOX_BRIEF_V1_ID, revision: 1 }),
        },
        {
          type: 'text',
          text: [
            '已完成 **林建国（合成样例）** 的胸痛接诊核查并生成持久化临床简报：',
            '',
            '- **心肌损伤信号**：高敏肌钙蛋白 I `0.068 ng/mL`（参考 `<0.04`），GRACE `118 分` / TIMI `3 分`（中危），建议复查 1h/3h 肌钙蛋白与 12 导联心电图。',
            '- **药事安全红线**：明确存在 **青霉素过敏 (`PENICILLIN`)**，后续所有处方起草将自动避开青霉素类 β-内酰胺药物；eGFR `86 mL/min/1.73m²` 支持常规抗栓方案。',
            '- **开单前置状态**：首版病历与主诊断（`I20.0 不稳定型心绞痛`）均已签署确认；助手只负责提出草稿建议，由医生在门诊工作台中栏核对签批。',
          ].join('\n'),
        },
        {
          type: 'artifact',
          callId: 'call-seed-artifact-1',
          artifactId: SANDBOX_BRIEF_ARTIFACT_ID,
          versionId: SANDBOX_BRIEF_V1_ID,
          revision: 1,
          artifactType: 'markdown',
          title: '林建国 · NSTE-ACS 胸痛评估与开单简报',
          status: 'ready',
          sources: briefArtifact.versions[0]!.sources,
        },
      ],
      stopReason: 'stop',
      errorMessage: null,
      streaming: false,
      model: 'clinmesh-demo-synthetic-v1',
      provider: 'mock',
      durationMs: 1_620,
      ttftMs: 190,
      tokensPerSecond: 71.4,
      usage: call1.usage,
      modelCallId: call1.id,
    },
    {
      id: 'msg-seed-3',
      entryId: 3,
      role: 'user',
      createdAt: '2026-11-30T09:19:10.000Z',
      blocks: [{ type: 'text', text: '如果刚才误开阿莫西林，系统会怎么拦截？' }],
      stopReason: null,
      errorMessage: null,
      streaming: false,
    },
    {
      id: 'msg-seed-4',
      entryId: 4,
      role: 'assistant',
      createdAt: '2026-11-30T09:19:11.380Z',
      blocks: [
        {
          type: 'thinking',
          thinking: '调用 macro_outpatient_write_preflight 演示阿莫西林在青霉素过敏患者上的确定性红线拦截规则。',
        },
        {
          type: 'tool-call',
          callId: 'call-seed-preflight-2',
          name: 'macro_outpatient_write_preflight',
          argumentsJson: JSON.stringify({ encounterId: 'enc-landing-001', candidateMedication: '阿莫西林胶囊 (AMOXICILLIN)' }),
          status: 'done',
          output: JSON.stringify({
            allowed: false,
            errorCode: 'CLINICAL_QUALITY_RED_LINE',
            rule: 'PENICILLIN_CROSS_ALLERGY_HARD_STOP',
            overrideAllowed: false,
            databaseSideEffects: 0,
          }),
        },
        {
          type: 'text',
          text: [
            '受控 Command 写入前会直接触发 **`CLINICAL_QUALITY_RED_LINE`** 硬拦截（`packages/contracts/src/clinical-quality.ts`），**零账单、零副作用、不可越权**。',
            '',
            '点击上方简报卡片可分屏预览，或在下方输入 **`请为林建国提出双抗处方建议`** / **`hi`** 实时体验提案与中栏签批流程。',
          ].join('\n'),
        },
      ],
      stopReason: 'stop',
      errorMessage: null,
      streaming: false,
      model: 'clinmesh-demo-synthetic-v1',
      provider: 'mock',
      durationMs: 1_380,
      ttftMs: 165,
      tokensPerSecond: 74.2,
      usage: call2.usage,
      modelCallId: call2.id,
    },
  ]

  const primarySummary: AgentSessionSummary = {
    sessionId: SANDBOX_PRIMARY_SESSION_ID,
    conversationId: 101,
    kind: 'clinician-assistant',
    careSetting: 'general',
    patientName: doctorCase.patient.name,
    title: '林建国 · 胸痛评估与开单把关',
    scope: {
      workspaceId: SANDBOX_WORKSPACE_ID,
      epoch: SANDBOX_EPOCH,
      roleCode: 'outpatient-doctor',
      encounterId: doctorCase.encounter.id,
      caseId: doctorCase.caseId,
      patientId: doctorCase.patient.id,
    },
    forkedFromSessionId: null,
    forkedFromEntryId: null,
    customInstructions: '回答遵循循证医学与院内临床质控规范；临床建议仅通过待签批变更草稿层提出，签批与签署统一留由医生在门诊工作台中栏完成。',
    autoCompact: true,
    presentationEnabled: true,
    status: 'idle',
    lastError: null,
    messageCount: primaryMessages.length,
    createdAt: BASE_TIMESTAMP,
    updatedAt: '2026-11-30T09:19:11.380Z',
  }

  const secondaryMessages: AgentSessionMessage[] = [
    {
      id: 'msg-handoff-1',
      entryId: 1,
      role: 'user',
      createdAt: '2026-11-30T08:40:00.000Z',
      blocks: [{ type: 'text', text: '帮我列出今日门诊胸痛患者需要注意的 3 条临床门禁规则。' }],
      stopReason: null,
      errorMessage: null,
      streaming: false,
    },
    {
      id: 'msg-handoff-2',
      entryId: 2,
      role: 'assistant',
      createdAt: '2026-11-30T08:40:01.200Z',
      blocks: [
        {
          type: 'text',
          text: [
            '当前门诊工作台已启用 3 条核心确定性门禁：',
            '1. **首版病历与主诊断门禁**：未完成电子签名及主诊断确认前，检验/检查/处方开立接口统一拒绝。',
            '2. **过敏与剂量安全硬红线**：命中青霉素等致命过敏交叉禁忌时直接硬拦截（`CLINICAL_QUALITY_RED_LINE`）。',
            '3. **助手只提案、医生本人签批**：内置助手仅通过 `clinical-changeset.propose` 向待签批变更草稿层写入建议，不改医生内容与正式记录；采纳、核对与签署统一在门诊工作台中栏由医生本人完成。',
          ].join('\n'),
        },
      ],
      stopReason: 'stop',
      errorMessage: null,
      streaming: false,
      model: 'clinmesh-demo-synthetic-v1',
      provider: 'mock',
      durationMs: 1_200,
    },
  ]

  const secondarySummary: AgentSessionSummary = {
    sessionId: SANDBOX_SECONDARY_SESSION_ID,
    conversationId: 102,
    kind: 'clinician-assistant',
    careSetting: 'outpatient',
    patientName: doctorCase.patient.name,
    title: '心内科门诊 · 临床门禁速查',
    scope: {
      workspaceId: SANDBOX_WORKSPACE_ID,
      epoch: SANDBOX_EPOCH,
      roleCode: 'outpatient-doctor',
      encounterId: doctorCase.encounter.id,
      caseId: doctorCase.caseId,
      patientId: doctorCase.patient.id,
    },
    forkedFromSessionId: null,
    forkedFromEntryId: null,
    customInstructions: null,
    autoCompact: true,
    presentationEnabled: true,
    status: 'idle',
    lastError: null,
    messageCount: secondaryMessages.length,
    createdAt: '2026-11-30T08:40:00.000Z',
    updatedAt: '2026-11-30T08:40:01.200Z',
  }

  const sessions = new Map<string, AgentSessionDetail>()
  sessions.set(SANDBOX_PRIMARY_SESSION_ID, {
    session: primarySummary,
    messages: primaryMessages,
    canRetryLatest: true,
    latestContextCall: call2,
    queuedInputs: [],
    retryState: null,
    compactionState: { active: false },
    pendingApprovals: [],
    pendingUiRequests: [],
    devReflections: [],
    pendingOpenArtifactWakes: [],
    mutationVersion: 2,
  })
  sessions.set(SANDBOX_SECONDARY_SESSION_ID, {
    session: secondarySummary,
    messages: secondaryMessages,
    canRetryLatest: true,
    latestContextCall: null,
    queuedInputs: [],
    retryState: null,
    compactionState: { active: false },
    pendingApprovals: [],
    pendingUiRequests: [],
    devReflections: [],
    pendingOpenArtifactWakes: [],
    mutationVersion: 1,
  })

  const sessionModelCalls = new Map<string, ModelCallSummary[]>()
  sessionModelCalls.set(SANDBOX_PRIMARY_SESSION_ID, [call1, call2])
  sessionModelCalls.set(SANDBOX_SECONDARY_SESSION_ID, [])

  const artifacts = new Map<string, StoredArtifact>()
  artifacts.set(SANDBOX_BRIEF_ARTIFACT_ID, briefArtifact)

  return {
    session,
    sessions,
    sessionModelCalls,
    artifacts,
    memories: createSeededMemories(),
    devReflections: createSeededDevReflections(),
    devReflectionSettings: createDefaultDevReflectionSettings(),
    executionPolicy: {
      codeExecutionEnabled: false,
      updatedAt: null,
    },
    doctorCase,
    changesets: new Map(),
    billingQueueItems: [],
    pharmacyQueueItems: [],
    nextSeq: 10,
  }
}

function cloneDetail(detail: AgentSessionDetail): AgentSessionDetail {
  return JSON.parse(JSON.stringify(detail)) as AgentSessionDetail
}

function parseJsonBody(init?: RequestInit): Record<string, unknown> {
  if (typeof init?.body !== 'string' || init.body.trim().length === 0) return {}
  try {
    const parsed: unknown = JSON.parse(init.body)
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {}
  } catch {
    return {}
  }
}

interface TurnPlan {
  readonly thinking: string
  readonly toolName: string
  readonly toolArgs: Record<string, unknown>
  readonly toolOutput?: Record<string, unknown>
  readonly toolIsError?: boolean
  readonly replyText: string
  readonly proposePrescription?: boolean
  readonly createUpdatedArtifact?: {
    readonly title: string
    readonly markdown: string
  }
}

function buildTurnPlan(userText: string): TurnPlan {
  const normalized = userText.trim().toLowerCase()

  if (/^(hi|hello|hey|你好|您好|哈喽|在吗|测试|test)[\s!！?？。.]*$/i.test(normalized)) {
    return {
      thinking: '识别为快速问候与沙箱探活，读取当前已绑定门诊病例摘要并给出可直接体验的临床指令提示。',
      toolName: 'read_visible_case_summary',
      toolArgs: { caseId: 'case-landing-001' },
      toolOutput: {
        patient: '林建国（合成样例）',
        diagnosis: 'I20.0 不稳定型心绞痛',
        allergies: ['PENICILLIN'],
        status: 'ready-for-orders',
      },
      replyText: [
        '你好！这是运行在浏览器本地内存里的 **真实 ClinMesh Web 工作台**（零后端、零外部请求）。',
        '',
        '你可以直接在这里继续体验 3 个真实能力：',
        '1. 输入 **`请为林建国提出双抗处方建议`** —— 助手经 `clinical-changeset.propose` 将建议写入待签批变更草稿层（零处方、零账单、零药房队列），随后在 **`/consultation` 门诊工作台 → 林建国 → 处方** 采纳并核对签署；',
        '2. 输入 **`尝试开具阿莫西林胶囊`** —— 触发 `CLINICAL_QUALITY_RED_LINE` 青霉素过敏硬红线拦截；',
        '3. 点击左侧空间图标或上方地址栏切换到 **`/consultation` 门诊医生工作台**、**`/agents` 智能体空间** 或 **`/settings` 外观主题**。',
      ].join('\n'),
    }
  }

  if (/(青霉素|阿莫西林|氨苄|β-内酰胺|过敏|红线|penicillin|amoxicillin)/i.test(userText)) {
    return {
      thinking: '检测到潜在青霉素类药物开立或过敏红线核查请求，立即执行 macro_outpatient_write_preflight 并校验患者过敏档案。',
      toolName: 'macro_outpatient_write_preflight',
      toolArgs: { encounterId: 'enc-landing-001', candidateMedication: '阿莫西林胶囊 0.5g tid' },
      toolOutput: {
        allowed: false,
        code: 'CLINICAL_QUALITY_RED_LINE',
        reason: 'PATIENT_ALLERGY_PENICILLIN',
        overrideAllowed: false,
        sideEffects: 0,
      },
      toolIsError: true,
      replyText: [
        '**已拦截**：命中 `CLINICAL_QUALITY_RED_LINE` 药事安全硬红线（患者已登记 **青霉素过敏 `PENICILLIN`**）。',
        '',
        '- 系统已阻断相关处方写入，**未生成处方、未产生费用账单、未进入药房队列**。',
        '- 临床建议：如确有抗感染指征，请先核实感染证据并选用非 β-内酰胺替代方案（如大环内酯类或呼吸喹诺酮类，结合心电图 QT 间期评估）。',
      ].join('\n'),
    }
  }

  if (/(处方|双抗|阿司匹林|氯吡格雷|开单|开立|医嘱|建议|草稿|签批|审批|order|prescribe|approve|propose)/i.test(userText)) {
    return {
      thinking: [
        '1. 核验首版门诊病历签署与主诊断 I20.0 确认状态。',
        '2. 核对青霉素过敏红线与 eGFR 86，阿司匹林 + 氯吡格雷无交叉过敏冲突。',
        '3. 按现行机制调用 clinical-changeset.propose 将建议写入待签批变更草稿层，不直接写入正式处方、账单或药房队列。',
      ].join('\n'),
      toolName: 'clinical_changeset_propose',
      toolArgs: { input: buildDaptProposalInput(0, 'turn-pending') },
      proposePrescription: true,
      replyText: [
        '已将双联抗血小板处方建议写入 **待签批变更的草稿层**（**未生成正式处方、未产生费用账单、未进入药房队列**）：',
        '',
        '- 阿司匹林肠溶片 `100 mg` · `qd` · `PO` × `14 天`（预计 `¥6.20`）',
        '- 硫酸氢氯吡格雷片 `75 mg` · `qd` · `PO` × `14 天`（预计 `¥12.00`）',
        '',
        '内置助手无权签发临床医嘱。请切换到上方 **门诊工作台** → 选择 **林建国（合成样例）** → 打开 **处方** 页签，在中栏采纳草稿后点击底部签批栏 **核对 → 签署前核对 → 签发处方**。',
      ].join('\n'),
    }
  }

  if (/(简报|报告|总结|评分|grace|timi|artifact|更新)/i.test(userText)) {
    const updatedMd = [
      createInitialBriefMarkdown(),
      '',
      '## 3. 本轮增补 · GRACE / TIMI 风险分层',
      '',
      '- **GRACE 评分**：`118 分`（中危 `109–140`），院内及 6 个月风险中等，需持续心电监护。',
      '- **TIMI 评分**：`3 分`（24 小时心绞痛发作 ≥2 次 + ST 段改变 + 心肌损伤标志物升高）。',
      '- **建议复查**：1 小时后复测 `hs-cTnI` 并对比 12 导联心电图动态演变。',
    ].join('\n')
    return {
      thinking: '调用 doctor_case_clinical_scores_read 计算 GRACE/TIMI 危险分层，并将更新后的版本写入持久化临床简报（v2）。',
      toolName: 'doctor_case_clinical_scores_read',
      toolArgs: { caseId: 'case-landing-001' },
      toolOutput: { grace: 118, graceTier: 'intermediate', timi: 3, artifactRevision: 2 },
      replyText: '已完成 **GRACE（118 分 · 中危）** 与 **TIMI（3 分 · 中危）** 分层计算，并将临床简报更新至 **v2**，可点击下方卡片查看版本对比。',
      createUpdatedArtifact: {
        title: '林建国 · NSTE-ACS 胸痛评估与开单简报',
        markdown: updatedMd,
      },
    }
  }

  return {
    thinking: '使用 macro_clinical_briefing 结合当前绑定病例上下文生成循证回复。',
    toolName: 'macro_clinical_briefing',
    toolArgs: { caseId: 'case-landing-001', query: userText.slice(0, 120) },
    toolOutput: {
      caseId: 'case-landing-001',
      patient: '林建国（合成样例）',
      activeAlerts: ['青霉素过敏 (PENICILLIN)', 'hs-cTnI 0.068 ng/mL 轻度升高'],
      governedOperationsAvailable: 245,
    },
    replyText: [
      `已结合当前绑定病例 **林建国（合成样例 · 不稳定型心绞痛）** 检索临床上下文：`,
      '',
      `- 针对你的问题「${userText.slice(0, 80)}」，当前已确认首版病历已签署、主诊断已锁定、青霉素过敏红线持续生效。`,
      '- 你也可以输入 **`请为林建国提出双抗处方建议`** 将处方建议写入待签批变更草稿层，再到 **门诊工作台** 核对签批；或输入 **`更新胸痛风险评分简报`** 生成新版可预览临床产物。',
    ].join('\n'),
  }
}

export function createDemoApiRuntime(options: DemoRuntimeOptions = {}): DemoApiRuntime {
  const stepDelayMs = options.stepDelayMs ?? 380
  let state = createInitialState()
  const subscribers = new Map<string, Set<(detail: AgentSessionDetail) => void>>()
  const activeTimers = new Map<string, Set<ReturnType<typeof setTimeout>>>()

  const clearSessionTimers = (sessionId: string): void => {
    const timers = activeTimers.get(sessionId)
    if (!timers) return
    for (const timer of timers) clearTimeout(timer)
    timers.clear()
  }

  const scheduleForSession = (sessionId: string, delayMs: number, fn: () => void): void => {
    let timers = activeTimers.get(sessionId)
    if (!timers) {
      timers = new Set()
      activeTimers.set(sessionId, timers)
    }
    const handle = setTimeout(() => {
      timers?.delete(handle)
      fn()
    }, delayMs)
    timers.add(handle)
  }

  const emitSnapshot = (sessionId: string): void => {
    const detail = state.sessions.get(sessionId)
    if (!detail) return
    const listeners = subscribers.get(sessionId)
    if (!listeners || listeners.size === 0) return
    for (const emitToSubscriber of listeners) {
      emitToSubscriber(cloneDetail(detail))
    }
  }

  const nextId = (prefix: string): string => {
    state.nextSeq += 1
    return `${prefix}-${state.nextSeq}`
  }

  const countChangesetDraftTotals = (changeset: ClinicalChangesetView | undefined): {
    unadopted: number
    adoptedGroups: number
  } => {
    if (!changeset || changeset.status === 'closed') return { unadopted: 0, adoptedGroups: 0 }
    let unadopted = 0
    let adoptedGroups = 0
    for (const group of changeset.groups) {
      if (group.status !== 'draft') continue
      unadopted += group.agentDrafts.length
      if (hasAdoptedContent(group.groupKind, group.payload)) adoptedGroups += 1
    }
    return { unadopted, adoptedGroups }
  }

  const applyProposal = (
    rawInput: ProposeClinicalChangesetInput,
    actorId: string,
    practitionerRoleId: string | null,
  ): { ok: true; response: ProposeClinicalChangesetResponse } | { ok: false; status: number; code: string; message: string } => {
    const key = changesetKey(rawInput.subjectKind, rawInput.subjectId)
    const existing = state.changesets.get(key)
    const currentRev = existing?.rev ?? 0
    if (rawInput.expectedRev !== currentRev) {
      return {
        ok: false,
        status: 409,
        code: 'CHANGESET_REV_CONFLICT',
        message: '待签批变更修订号已变化，请重新读取后再提议。',
      }
    }

    const ts = nowIso()
    const base: ClinicalChangesetView = existing === undefined
      ? {
          changesetId: nextId('cs-landing'),
          patientId: state.doctorCase.patient.id,
          subjectKind: rawInput.subjectKind,
          subjectId: rawInput.subjectId,
          rev: 1,
          status: 'open',
          attentionReason: null,
          lastPreviewRev: null,
          lastPreviewAt: null,
          lastPreview: null,
          openedByActorId: actorId,
          closedReason: null,
          createdAt: ts,
          updatedAt: ts,
          closedAt: null,
          groups: [],
        }
      : {
          ...cloneValue(existing),
          rev: existing.rev + 1,
          lastPreview: null,
          lastPreviewRev: null,
          lastPreviewAt: null,
          updatedAt: ts,
        }

    const appliedDraftIds: string[] = []
    const precheckByGroup: Record<string, ChangesetStaticPrecheckResult> = {}
    const effects: Array<{ kind: 'created' | 'updated'; reference: string; versionId: string }> = []

    for (const proposal of rawInput.proposals) {
      if (!isEnabledChangesetGroupKind(proposal.groupKind)) {
        return {
          ok: false,
          status: 400,
          code: 'CHANGESET_GROUP_KIND_NOT_ENABLED',
          message: `暂不支持的变更组类型：${proposal.groupKind}`,
        }
      }

      const investigationKind: ClinicalChangesetInvestigationKind | null = proposal.investigationKind ?? null
      const orderAction: ClinicalChangesetOrderAction | null = proposal.orderAction ?? null
      let group = base.groups.find(item => (
        item.status === 'draft'
        && (proposal.groupId !== undefined
          ? item.groupId === proposal.groupId
          : item.groupKind === proposal.groupKind
            && item.investigationKind === investigationKind
            && item.orderAction === orderAction)
      ))

      if (group === undefined) {
        const createdSeq = base.groups.reduce((max, item) => Math.max(max, item.createdSeq), 0) + 1
        group = {
          groupId: proposal.groupId ?? nextId(`grp-${proposal.groupKind}`),
          groupKind: proposal.groupKind,
          investigationKind,
          orderAction,
          stepNo: CHANGESET_GROUP_STEP_NO[proposal.groupKind],
          createdSeq,
          status: 'draft',
          payload: createEmptyGroupPayload(proposal.groupKind),
          lockedFieldPaths: [],
          agentDrafts: [],
          executionBinding: null,
          downstreamStatus: null,
          downstreamSource: null,
          downstreamReason: null,
          returnResolution: null,
          createdAt: ts,
          updatedAt: ts,
        }
        base.groups.push(group)
      }

      const precheck: ChangesetStaticPrecheckResult = {
        status: 'passed',
        cdsEvaluated: true,
        checkedAt: ts,
        issues: [],
      }
      precheckByGroup[group.groupId] = precheck

      for (const entry of proposal.entries) {
        const parsedPath = parseChangesetFieldPath(proposal.groupKind, entry.fieldPath, {
          investigationKind,
          orderAction,
        })
        if (parsedPath === undefined) {
          return {
            ok: false,
            status: 400,
            code: 'CHANGESET_INVALID_FIELD_PATH',
            message: `非法字段路径：${entry.fieldPath}`,
          }
        }
        const draftId = entry.draftId ?? nextId('draft-demo')
        if (group.agentDrafts.some(item => item.draftId === draftId)) {
          return {
            ok: false,
            status: 409,
            code: 'CHANGESET_REV_CONFLICT',
            message: `草稿编号 ${draftId} 已存在`,
          }
        }
        const draftEntry: ChangesetAgentDraftEntry = {
          draftId,
          turnId: rawInput.turnId,
          fieldPath: parsedPath.canonicalPath,
          ...(entry.rowId === undefined ? {} : { rowId: entry.rowId }),
          kind: entry.operation === 'list-add'
            ? 'list-add'
            : entry.operation === 'list-remove'
              ? 'list-remove'
              : 'fill',
          ...(entry.value === undefined ? {} : { value: cloneValue(entry.value) }),
          ...(entry.rationale === undefined ? {} : { rationale: entry.rationale }),
          proposedByActorId: actorId,
          proposedByPractitionerRoleId: practitionerRoleId,
          proposedAt: ts,
          sourceReferences: entry.sourceReferences.map(ref => ({ ...ref })),
          stale: false,
          staleReason: null,
          staleDetectedAt: null,
          precheck,
        }
        group.agentDrafts.push(draftEntry)
        appliedDraftIds.push(draftId)
      }
      group.updatedAt = ts
    }

    state.changesets.set(key, base)
    effects.push({
      kind: existing === undefined ? 'created' : 'updated',
      reference: `ClinicalChangeset/${base.changesetId}`,
      versionId: String(base.rev),
    })

    const data: ProposeClinicalChangesetData = {
      changeset: cloneValue(base),
      appliedDraftIds,
      precheckByGroup,
    }
    return {
      ok: true,
      response: {
        auditId: nextId('aud-sandbox'),
        data,
        effects,
        requestId: nextId('req-sandbox'),
        warnings: [],
      },
    }
  }

  const startAssistantTurn = (sessionId: string, userText: string): AgentSessionDetail | null => {
    const detail = state.sessions.get(sessionId)
    if (!detail) return null
    clearSessionTimers(sessionId)

    const userEntryId = detail.messages.length + 1
    const userMsg: AgentSessionMessage = {
      id: nextId('msg-user'),
      entryId: userEntryId,
      role: 'user',
      createdAt: nowIso(),
      blocks: [{ type: 'text', text: userText }],
      stopReason: null,
      errorMessage: null,
      streaming: false,
    }

    const plan = buildTurnPlan(userText)
    const callId = nextId('call-demo')
    const assistantMsgId = nextId('msg-asst')
    const assistantMsg: AgentSessionMessage = {
      id: assistantMsgId,
      entryId: userEntryId + 1,
      role: 'assistant',
      createdAt: nowIso(),
      blocks: [
        { type: 'thinking', thinking: plan.thinking },
      ],
      stopReason: null,
      errorMessage: null,
      streaming: true,
      model: 'clinmesh-demo-synthetic-v1',
      provider: 'mock',
    }

    detail.messages = [...detail.messages, userMsg, assistantMsg]
    detail.session = {
      ...detail.session,
      status: 'running',
      lastError: null,
      messageCount: detail.messages.length,
      updatedAt: nowIso(),
    }
    detail.pendingApprovals = []
    detail.mutationVersion = (detail.mutationVersion ?? 1) + 1
    emitSnapshot(sessionId)

    // Phase 1: Tool call enters running state
    scheduleForSession(sessionId, stepDelayMs, () => {
      const current = state.sessions.get(sessionId)
      if (!current || current.session.status !== 'running') return
      const target = current.messages.find(m => m.id === assistantMsgId)
      if (!target) return
      target.blocks = [
        { type: 'thinking', thinking: plan.thinking },
        {
          type: 'tool-call',
          callId,
          name: plan.toolName,
          argumentsJson: JSON.stringify(plan.toolArgs),
          status: 'running',
        },
      ]
      current.mutationVersion = (current.mutationVersion ?? 1) + 1
      emitSnapshot(sessionId)
    })

    // Phase 2: Tool completes (proposals land in changeset draft layer; zero clinical approvals)
    scheduleForSession(sessionId, stepDelayMs * 2, () => {
      const current = state.sessions.get(sessionId)
      if (!current || current.session.status !== 'running') return
      const target = current.messages.find(m => m.id === assistantMsgId)
      if (!target) return

      let resolvedArgs: Record<string, unknown> = plan.toolArgs
      let resolvedOutput: Record<string, unknown> = plan.toolOutput ?? {}
      let resolvedReplyText = plan.replyText
      let resolvedIsError = plan.toolIsError === true

      if (plan.proposePrescription) {
        const activePrescription = state.doctorCase.medicationConclusion?.prescriptions?.find(isActiveOutpatientPrescription)
        if (activePrescription !== undefined) {
          resolvedOutput = {
            skipped: true,
            reason: 'PRESCRIPTION_ALREADY_SIGNED',
            prescriptionNumber: activePrescription.number,
          }
          resolvedReplyText = [
            `当前就诊已签发有效处方 **${activePrescription.number}**（共 ${activePrescription.items.length} 味药），助手不再重复写入待签批草稿。`,
            '',
            '如需变更用药，请医生在 **门诊工作台 → 处方** 页签本人撤回后再行起草。',
          ].join('\n')
        } else {
          const existingChangeset = state.changesets.get(changesetKey('outpatient', state.doctorCase.caseId))
          const openRxGroup = existingChangeset?.groups.find(
            group => group.status === 'draft' && group.groupKind === 'prescription-sheet',
          )
          const hasAllProposed = openRxGroup !== undefined
            && ['rx-med-aspirin-100', 'rx-med-clopidogrel-75'].every(rowId => (
              openRxGroup.agentDrafts.some(draft => draft.rowId === rowId)
              || (Array.isArray(openRxGroup.payload.items)
                && openRxGroup.payload.items.some(item => (
                  typeof item === 'object' && item !== null && 'rowId' in item && item.rowId === rowId
                )))
            ))
          if (hasAllProposed && existingChangeset !== undefined) {
            resolvedArgs = { input: buildDaptProposalInput(Math.max(0, existingChangeset.rev - 1), nextId('turn-demo')) }
            resolvedOutput = {
              auditId: nextId('aud-sandbox'),
              data: {
                changeset: cloneValue(existingChangeset),
                appliedDraftIds: [],
                precheckByGroup: {},
              },
              effects: [],
              requestId: nextId('req-sandbox'),
              warnings: [],
            }
            resolvedReplyText = [
              '双联抗血小板处方建议已存在于当前就诊的 **待签批变更草稿层**，未重复新增。',
              '',
              '请切换到上方 **门诊工作台** → 选择 **林建国（合成样例）** → **处方** 页签核对、采纳并由医生本人签署（签批前零正式处方、零账单、零药房队列）。',
            ].join('\n')
          } else {
            const turnId = nextId('turn-demo')
            const proposalInput = buildDaptProposalInput(existingChangeset?.rev ?? 0, turnId)
            const applied = applyProposal(proposalInput, 'actor-clinician-assistant', state.session.actor.practitionerRoleId ?? 'role-outpatient-doctor')
            resolvedArgs = { input: proposalInput }
            if (applied.ok) {
              resolvedOutput = applied.response as unknown as Record<string, unknown>
            } else {
              resolvedIsError = true
              resolvedOutput = { error: { code: applied.code, message: applied.message } }
              resolvedReplyText = `草稿提议未完成：${applied.message}`
            }
          }
        }
      }

      const finalBlocks: AgentContentBlock[] = [
        { type: 'thinking', thinking: plan.thinking },
        {
          type: 'tool-call',
          callId,
          name: plan.toolName,
          argumentsJson: JSON.stringify(resolvedArgs),
          status: resolvedIsError ? 'error' : 'done',
          output: JSON.stringify(resolvedOutput),
          ...(resolvedIsError ? { isError: true } : {}),
        },
        { type: 'text', text: resolvedReplyText },
      ]

      if (plan.createUpdatedArtifact) {
        const stored = state.artifacts.get(SANDBOX_BRIEF_ARTIFACT_ID)
        if (stored) {
          const nextRev = stored.summary.currentRevision + 1
          const nextVerId = `artv_chest_pain_brief01_v${nextRev}`
          const version: ArtifactVersionDetail = {
            versionId: nextVerId,
            artifactId: stored.summary.artifactId,
            revision: nextRev,
            parentVersionId: stored.summary.currentVersionId,
            restoredFromVersionId: null,
            title: plan.createUpdatedArtifact.title,
            language: 'markdown',
            runtimeVersion: WIDGET_RUNTIME_VERSION,
            sources: stored.versions[0]?.sources ?? [],
            contentHash: `sha256:sandbox-brief-v${nextRev}`,
            contentBytes: utf8ByteLength(plan.createUpdatedArtifact.markdown),
            actorId: state.session.actor.actorId,
            sourceSessionId: sessionId,
            createdAt: nowIso(),
            content: plan.createUpdatedArtifact.markdown,
          }
          stored.versions = [version, ...stored.versions]
          stored.summary = {
            ...stored.summary,
            currentVersionId: nextVerId,
            currentRevision: nextRev,
            updatedAt: version.createdAt,
          }
          finalBlocks.push({
            type: 'artifact',
            callId: nextId('call-art'),
            artifactId: stored.summary.artifactId,
            versionId: nextVerId,
            revision: nextRev,
            artifactType: 'markdown',
            title: stored.summary.title,
            status: 'ready',
            sources: version.sources,
          })
        }
      }

      const calls = state.sessionModelCalls.get(sessionId) ?? []
      const newCall = createModelCallSummary({
        id: nextId('mcall-live'),
        seq: calls.length + 1,
        assistantEntryId: target.entryId ?? 2,
        startedAt: target.createdAt,
        endedAt: nowIso(),
        durationMs: Math.max(420, stepDelayMs * 2),
        responseToolNames: [plan.toolName],
      })
      state.sessionModelCalls.set(sessionId, [...calls, newCall])

      target.blocks = finalBlocks
      target.streaming = false
      target.stopReason = 'stop'
      target.durationMs = newCall.durationMs
      target.ttftMs = 155
      target.tokensPerSecond = 78.6
      target.usage = newCall.usage
      target.modelCallId = newCall.id

      current.latestContextCall = newCall
      current.session = {
        ...current.session,
        status: 'idle',
        updatedAt: nowIso(),
      }
      current.mutationVersion = (current.mutationVersion ?? 1) + 1
      emitSnapshot(sessionId)
    })

    return cloneDetail(detail)
  }

  const handleFetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response | null> => {
    const rawUrl = typeof input === 'string'
      ? input
      : input instanceof URL
        ? input.href
        : input.url

    let parsedUrl: URL
    try {
      parsedUrl = new URL(rawUrl, typeof window !== 'undefined' ? window.location.origin : 'https://clinmesh.sandbox.invalid')
    } catch {
      return null
    }

    const pathname = parsedUrl.pathname
    if (!pathname.startsWith('/api/') && !pathname.startsWith('/fhir/')) {
      return null
    }

    const method = (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase()
    const body = parseJsonBody(init)
    const requestHeaders = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined))
    const requestedHeaderRoleId = requestHeaders.get(PRACTITIONER_ROLE_HEADER)?.trim() || undefined
    let requestSession: SessionContext = state.session
    if (requestedHeaderRoleId !== undefined) {
      const matchedRole = state.session.availableRoles.find(role => role.id === requestedHeaderRoleId)
      if (matchedRole === undefined) {
        return errorResponse(403, 'ROLE_NOT_ALLOWED', 'The requested Practitioner Role is not granted or active for this account')
      }
      requestSession = {
        ...state.session,
        actor: {
          ...state.session.actor,
          locationId: matchedRole.locationId,
          organizationId: matchedRole.organizationId,
          practitionerId: matchedRole.practitionerId,
          practitionerRoleId: matchedRole.id,
          roleCode: matchedRole.code,
        },
      }
    }

    // ── Auth & Roles ──
    if (pathname === '/api/auth/context' && method === 'GET') {
      return jsonResponse(requestSession)
    }
    if (pathname === '/api/auth/role' && method === 'POST') {
      const requestedRoleId = typeof body.practitionerRoleId === 'string' ? body.practitionerRoleId : ''
      const nextRole = state.session.availableRoles.find(role => role.id === requestedRoleId)
      if (nextRole) {
        state.session = {
          ...state.session,
          actor: {
            ...state.session.actor,
            locationId: nextRole.locationId,
            organizationId: nextRole.organizationId,
            practitionerId: nextRole.practitionerId,
            practitionerRoleId: nextRole.id,
            roleCode: nextRole.code,
          },
        }
      }
      return jsonResponse(state.session)
    }
    if (pathname === '/api/auth/sign-in/email' && method === 'POST') {
      return jsonResponse({ user: state.session.user })
    }
    if (pathname === '/api/auth/sign-out' && method === 'POST') {
      return jsonResponse({ ok: true })
    }

    // ── Capabilities, Execution Policy, Providers & Voice ──
    if (pathname === '/api/agents/capabilities' && method === 'GET') {
      return jsonResponse(buildRoleAgentCapabilitiesManifest(requestSession.actor.roleCode, {
        codeExecutionEnabled: state.executionPolicy.codeExecutionEnabled,
      }))
    }
    if (pathname === '/api/agents/execution-policy' && method === 'GET') {
      return jsonResponse({ policy: state.executionPolicy })
    }
    if (pathname === '/api/agents/execution-policy' && method === 'PATCH') {
      if (requestSession.actor.roleCode !== 'administrator') {
        return errorResponse(403, 'AGENT_SESSION_FORBIDDEN', '仅管理员可修改工作区代码执行策略。')
      }
      const parsed = updateAgentExecutionPolicyRequestSchema.safeParse(body)
      if (!parsed.success) {
        return errorResponse(
          400,
          'INVALID_INPUT',
          parsed.error.issues.map(issue => issue.message).join('; ') || 'Invalid execution policy payload',
        )
      }
      state.executionPolicy = {
        codeExecutionEnabled: parsed.data.codeExecutionEnabled,
        updatedAt: nowIso(),
      }
      return jsonResponse({ policy: state.executionPolicy })
    }
    if (pathname === '/api/agents/providers/status' && method === 'GET') {
      return jsonResponse(createProviderCatalog().serverDefault)
    }
    if (pathname === '/api/agents/providers/catalog' && method === 'GET') {
      return jsonResponse(createProviderCatalog())
    }
    if (pathname === '/api/agents/providers/test' && method === 'POST') {
      const testRes: TestLlmProviderResponse = {
        ok: true,
        provider: 'mock',
        modelId: 'clinmesh-demo-synthetic-v1',
        latencyMs: 36,
        replyPreview: 'ClinMesh 确定性临床沙箱引擎在线（浏览器内存运行）。',
        message: 'Sandbox provider ready',
      }
      return jsonResponse(testRes)
    }
    if (pathname === '/api/voice/config' && method === 'GET') {
      return jsonResponse(createVoiceConfig())
    }

    // ── Open Artifact (explicitly disabled in static browser sandbox) ──
    if (pathname === '/api/open-artifact/status' && method === 'GET') {
      return jsonResponse(createOpenArtifactStatus())
    }
    if (pathname === '/api/open-artifact/artifacts' && method === 'GET') {
      return jsonResponse({ types: [], artifacts: [], embedOrigins: [] })
    }

    // ── Clinician Memory & Dev Reflections ──
    if (pathname === '/api/agents/memory' && method === 'GET') {
      return jsonResponse({ items: state.memories })
    }
    if (pathname === '/api/agents/memory' && method === 'POST') {
      const content = typeof body.content === 'string' ? body.content.trim() : ''
      if (content.length > 0) {
        const ts = nowIso()
        state.memories = [
          {
            id: nextId('mem-demo'),
            content,
            status: body.status === 'pending' ? 'pending' : 'approved',
            source: 'user',
            createdAt: ts,
            updatedAt: ts,
          },
          ...state.memories,
        ]
      }
      return jsonResponse({ items: state.memories })
    }
    const memMatch = /^\/api\/agents\/memory\/([^/]+)$/.exec(pathname)
    if (memMatch?.[1]) {
      const memId = decodeURIComponent(memMatch[1])
      if (method === 'PATCH') {
        state.memories = state.memories.map(item => (item.id === memId
          ? {
              ...item,
              ...(typeof body.content === 'string' ? { content: body.content } : {}),
              ...(body.status === 'pending' || body.status === 'approved' || body.status === 'disabled' || body.status === 'discarded'
                ? { status: body.status }
                : {}),
              updatedAt: nowIso(),
            }
          : item))
        return jsonResponse({ items: state.memories })
      }
      if (method === 'DELETE') {
        state.memories = state.memories.filter(item => item.id !== memId)
        return jsonResponse({ items: state.memories })
      }
    }

    if (pathname === '/api/agents/dev-reflections' && method === 'GET') {
      return jsonResponse({
        settings: state.devReflectionSettings,
        defaults: createDefaultDevReflectionSettings(),
        items: state.devReflections,
        total: state.devReflections.length,
        outputDir: 'sandbox://dev-reflections',
      })
    }
    if (pathname === '/api/agents/dev-reflections/settings' && method === 'PATCH') {
      state.devReflectionSettings = {
        ...state.devReflectionSettings,
        ...(typeof body.enabled === 'boolean' ? { enabled: body.enabled } : {}),
        ...(typeof body.allowModelSelfReflection === 'boolean'
          ? { allowModelSelfReflection: body.allowModelSelfReflection }
          : {}),
      }
      return jsonResponse(state.devReflectionSettings)
    }
    if (pathname === '/api/agents/dev-reflections/settings/reset' && method === 'POST') {
      state.devReflectionSettings = createDefaultDevReflectionSettings()
      return jsonResponse(state.devReflectionSettings)
    }

    // ── Agent Sessions ──
    if (pathname === '/api/agents/clinical-entities' && method === 'GET') {
      return jsonResponse(createClinicalEntities())
    }
    if (pathname === '/api/agents/side-question' && method === 'POST') {
      const question = typeof body.question === 'string' ? body.question.trim() : ''
      const res: SideChatResponse = {
        answer: `轻追问速答：针对「${question || '当前病例'}」，林建国（合成样例）青霉素过敏红线持续生效，高敏肌钙蛋白 I 为 0.068 ng/mL，不会污染主会话上下文。`,
        model: 'clinmesh-demo-synthetic-v1',
        provider: 'mock',
        durationMs: 240,
        ttftMs: 90,
      }
      return jsonResponse(res)
    }

    if (pathname === '/api/agents/sessions/search' && method === 'GET') {
      const q = (parsedUrl.searchParams.get('q') ?? '').trim().toLowerCase()
      const matches = [...state.sessions.values()]
        .filter(d => d.session.title.toLowerCase().includes(q)
          || d.messages.some(m => m.blocks.some(b => b.type === 'text' && b.text.toLowerCase().includes(q))))
        .map(d => ({
          session: d.session,
          snippet: d.session.title,
          matchedIn: 'title' as const,
        }))
      return jsonResponse({ query: q, matches })
    }

    if (pathname === '/api/agents/sessions' && method === 'GET') {
      const encounterFilter = parsedUrl.searchParams.get('encounterId')
      const list = [...state.sessions.values()]
        .map(d => d.session)
        .filter(s => {
          if (encounterFilter === null) return true
          if (encounterFilter === '__none__') return s.scope.encounterId === null
          return s.scope.encounterId === encounterFilter
        })
        .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt))
      return jsonResponse({ sessions: list })
    }

    if (pathname === '/api/agents/sessions' && method === 'POST') {
      const sessionId = nextId('sess-demo')
      const ts = nowIso()
      const title = typeof body.title === 'string' && body.title.trim().length > 0
        ? body.title.trim().slice(0, 160)
        : '新临床对话'
      const summary: AgentSessionSummary = {
        sessionId,
        conversationId: 200 + state.nextSeq,
        kind: 'clinician-assistant',
        title,
        scope: {
          workspaceId: SANDBOX_WORKSPACE_ID,
          epoch: SANDBOX_EPOCH,
          roleCode: requestSession.actor.roleCode,
          encounterId: typeof body.encounterId === 'string' ? body.encounterId : 'enc-landing-001',
          caseId: typeof body.caseId === 'string' ? body.caseId : 'case-landing-001',
          patientId: typeof body.patientId === 'string' ? body.patientId : 'pat-landing-001',
        },
        forkedFromSessionId: null,
        forkedFromEntryId: null,
        customInstructions: typeof body.customInstructions === 'string' ? body.customInstructions : null,
        autoCompact: typeof body.autoCompact === 'boolean' ? body.autoCompact : true,
        presentationEnabled: typeof body.presentationEnabled === 'boolean' ? body.presentationEnabled : true,
        status: 'idle',
        lastError: null,
        messageCount: 0,
        createdAt: ts,
        updatedAt: ts,
      }
      const detail: AgentSessionDetail = {
        session: summary,
        messages: [],
        canRetryLatest: false,
        latestContextCall: null,
        queuedInputs: [],
        retryState: null,
        compactionState: { active: false },
        pendingApprovals: [],
        pendingUiRequests: [],
        devReflections: [],
        pendingOpenArtifactWakes: [],
        mutationVersion: 1,
      }
      state.sessions.set(sessionId, detail)
      state.sessionModelCalls.set(sessionId, [])
      return jsonResponse(cloneDetail(detail), 201)
    }

    const sessionSubMatch = /^\/api\/agents\/sessions\/([^/]+)(?:\/(.*))?$/.exec(pathname)
    if (sessionSubMatch?.[1]) {
      const sessionId = decodeURIComponent(sessionSubMatch[1])
      const subPath = sessionSubMatch[2] ?? ''
      const detail = state.sessions.get(sessionId)
      if (!detail) return errorResponse(404, 'SESSION_NOT_FOUND', `Session ${sessionId} not found`)

      if (subPath === '' && method === 'GET') {
        return jsonResponse(cloneDetail(detail))
      }
      if (subPath === '' && method === 'PATCH') {
        detail.session = {
          ...detail.session,
          ...(typeof body.title === 'string' && body.title.trim().length > 0 ? { title: body.title.trim() } : {}),
          ...(body.customInstructions !== undefined
            ? { customInstructions: typeof body.customInstructions === 'string' ? body.customInstructions : null }
            : {}),
          ...(typeof body.autoCompact === 'boolean' ? { autoCompact: body.autoCompact } : {}),
          ...(typeof body.presentationEnabled === 'boolean' ? { presentationEnabled: body.presentationEnabled } : {}),
          updatedAt: nowIso(),
        }
        return jsonResponse({ session: detail.session })
      }
      if (subPath === '' && method === 'DELETE') {
        clearSessionTimers(sessionId)
        state.sessions.delete(sessionId)
        return jsonResponse({ deleted: true })
      }
      if (subPath === 'messages' && method === 'POST') {
        const content = typeof body.content === 'string' ? body.content.trim() : ''
        if (content.length === 0) return errorResponse(400, 'EMPTY_MESSAGE', 'Message content is required')
        const updated = startAssistantTurn(sessionId, content)
        return updated ? jsonResponse(updated) : errorResponse(404, 'SESSION_NOT_FOUND', 'Session missing')
      }
      if (subPath === 'stop' && method === 'POST') {
        clearSessionTimers(sessionId)
        const latest = detail.messages[detail.messages.length - 1]
        if (latest && latest.role === 'assistant') {
          latest.streaming = false
          latest.stopReason = 'aborted'
          latest.blocks = [
            ...latest.blocks.map(b => (b.type === 'tool-call' && (b.status === 'running' || b.status === 'pending')
              ? { ...b, status: 'error' as const, isError: true, output: JSON.stringify({ aborted: true }) }
              : b)),
            { type: 'text', text: '[已中断]: 用户中断' },
          ]
        }
        detail.pendingApprovals = []
        detail.session = { ...detail.session, status: 'idle', updatedAt: nowIso() }
        detail.mutationVersion = (detail.mutationVersion ?? 1) + 1
        emitSnapshot(sessionId)
        return jsonResponse(cloneDetail(detail))
      }
      if (subPath === 'retry' && method === 'POST') {
        const lastUser = [...detail.messages].reverse().find(m => m.role === 'user')
        const textBlock = lastUser?.blocks.find(b => b.type === 'text')
        const content = textBlock?.type === 'text' ? textBlock.text : '重新总结当前胸痛病例风险'
        const updated = startAssistantTurn(sessionId, content)
        return updated ? jsonResponse(updated) : errorResponse(404, 'SESSION_NOT_FOUND', 'Session missing')
      }
      if (subPath === 'fork' && method === 'POST') {
        const forkedId = nextId('sess-fork')
        const ts = nowIso()
        const cloned = cloneDetail(detail)
        cloned.session = {
          ...cloned.session,
          sessionId: forkedId,
          conversationId: 300 + state.nextSeq,
          title: `${cloned.session.title}（分支）`,
          forkedFromSessionId: sessionId,
          status: 'idle',
          createdAt: ts,
          updatedAt: ts,
        }
        cloned.pendingApprovals = []
        state.sessions.set(forkedId, cloned)
        state.sessionModelCalls.set(forkedId, [...(state.sessionModelCalls.get(sessionId) ?? [])])
        return jsonResponse(cloneDetail(cloned), 201)
      }
      if (subPath === 'context' && method === 'GET') {
        const calls = state.sessionModelCalls.get(sessionId) ?? []
        const contextResponse: SessionContextResponse = {
          sessionId,
          defaultContextWindow: 128_000,
          modelCalls: calls,
          contextEvents: [],
          latestCall: calls[calls.length - 1] ?? null,
        }
        return jsonResponse(contextResponse)
      }
      const modelCallMatch = /^model-calls\/([^/]+)$/.exec(subPath)
      if (modelCallMatch?.[1] && method === 'GET') {
        const callId = decodeURIComponent(modelCallMatch[1])
        const summary = (state.sessionModelCalls.get(sessionId) ?? []).find(c => c.id === callId)
          ?? createModelCallSummary({ id: callId, seq: 1 })
        const modelCall: ModelCallDetail = {
          ...summary,
          included: [
            {
              kind: 'INSTRUCTIONS',
              blobId: 'blob-sys-1',
              label: 'ClinMesh 门诊医生助手系统指令',
              content: '严禁编造检验结果或绕过临床红线；临床建议只能经 clinical-changeset.propose 写入待签批变更草稿层，正式签批仅由医生在中栏完成。',
              tokens: 2_240,
            },
            {
              kind: 'CLINICAL_CONTEXT',
              blobId: 'blob-ctx-1',
              label: '可见就诊上下文 (enc-landing-001)',
              content: '林建国（合成样例），58 岁男，不稳定型心绞痛，青霉素过敏，BP 146/88 mmHg，hs-cTnI 0.068 ng/mL。',
              tokens: 3_180,
            },
          ],
          excluded: [],
          response: [
            {
              kind: 'ASSISTANT_MESSAGE',
              blobId: 'blob-resp-1',
              label: '助手响应',
              content: '已完成胸痛风险评估、过敏红线核查及临床简报生成。',
              tokens: 642,
            },
          ],
        }
        return jsonResponse({ modelCall })
      }
      if (subPath === 'clinical-entities' && method === 'GET') {
        return jsonResponse(createClinicalEntities())
      }
      if (subPath === 'export' && method === 'GET') {
        const md = detail.messages
          .map(m => `### ${m.role === 'user' ? '医生' : 'ClinMesh 助手'}\n\n${m.blocks.filter(b => b.type === 'text').map(b => b.text).join('\n\n')}`)
          .join('\n\n---\n\n')
        return jsonResponse({
          sessionId,
          title: detail.session.title,
          filename: `${sessionId}.md`,
          markdown: `# ${detail.session.title}\n\n${md}`,
        })
      }
      if (subPath === 'compact' && method === 'POST') {
        detail.compactionState = { active: false, trigger: 'manual', lastError: null }
        return jsonResponse(cloneDetail(detail))
      }
      if (subPath === 'reset' && method === 'POST') {
        detail.messages = []
        detail.pendingApprovals = []
        detail.session = { ...detail.session, messageCount: 0, status: 'idle', updatedAt: nowIso() }
        emitSnapshot(sessionId)
        return jsonResponse(cloneDetail(detail))
      }
      if (subPath === 'side-question' && method === 'POST') {
        const question = typeof body.question === 'string' ? body.question.trim() : ''
        const res: SideChatResponse = {
          answer: `侧边轻追问回复：关于「${question || '当前上下文'}」，林建国（合成样例）eGFR 86 mL/min/1.73m²，阿司匹林 + 氯吡格雷双抗与青霉素过敏无冲突。`,
          model: 'clinmesh-demo-synthetic-v1',
          provider: 'mock',
          durationMs: 210,
          ttftMs: 80,
        }
        return jsonResponse(res)
      }
      const approvalMatch = /^approvals\/([^/]+)$/.exec(subPath)
      if (approvalMatch?.[1] && method === 'POST') {
        return errorResponse(
          404,
          'AGENT_APPROVAL_NOT_FOUND',
          'Approval not found; clinical approvals have been retired in favor of middle-pane clinical changeset review.',
        )
      }
      if (subPath.startsWith('ui-bridge/') && method === 'POST') {
        return jsonResponse({ delivered: true })
      }
      if (subPath.startsWith('queue/') && method === 'DELETE') {
        return jsonResponse({ recalled: false, content: '', detail: cloneDetail(detail) })
      }
    }

    // ── Artifacts ──
    if (pathname === '/api/artifacts' && method === 'GET') {
      const items = [...state.artifacts.values()].map(a => a.summary)
      return jsonResponse({ items, total: items.length, nextCursor: null })
    }
    const artVerMatch = /^\/api\/artifacts\/([^/]+)\/versions\/([^/]+)(?:\/(restore))?$/.exec(pathname)
    if (artVerMatch?.[1] && artVerMatch[2]) {
      const artId = decodeURIComponent(artVerMatch[1])
      const verId = decodeURIComponent(artVerMatch[2])
      const stored = state.artifacts.get(artId)
      if (!stored) return errorResponse(404, 'ARTIFACT_NOT_FOUND', `Artifact ${artId} not found`)
      const version = stored.versions.find(v => v.versionId === verId) ?? stored.versions[0]
      if (!version) return errorResponse(404, 'VERSION_NOT_FOUND', `Version ${verId} not found`)
      if (artVerMatch[3] === 'restore' && method === 'POST') {
        stored.summary = { ...stored.summary, currentVersionId: version.versionId, currentRevision: version.revision, updatedAt: nowIso() }
        return jsonResponse({ artifact: stored.summary, version, replayed: false })
      }
      return jsonResponse({ artifact: stored.summary, version })
    }
    const artVersionsMatch = /^\/api\/artifacts\/([^/]+)\/versions$/.exec(pathname)
    if (artVersionsMatch?.[1] && method === 'GET') {
      const artId = decodeURIComponent(artVersionsMatch[1])
      const stored = state.artifacts.get(artId)
      if (!stored) return errorResponse(404, 'ARTIFACT_NOT_FOUND', `Artifact ${artId} not found`)
      const allVersions = [...stored.versions]
        .sort((a, b) => b.revision - a.revision)
        .map(({ content: _content, ...summary }) => summary)
      const limitParam = parsedUrl.searchParams.get('limit')
      const cursorParam = parsedUrl.searchParams.get('cursor')
      const offsetParam = parsedUrl.searchParams.get('offset')
      const parsedLimit = limitParam !== null ? Number(limitParam) : 50
      const limit = Number.isInteger(parsedLimit) && parsedLimit >= 1 ? Math.min(100, parsedLimit) : 50
      const revMatch = cursorParam !== null ? /^rev:([1-9]\d*)$/.exec(cursorParam.trim()) : null
      let page: typeof allVersions
      let hasMore = false
      if (revMatch?.[1] !== undefined) {
        const beforeRevision = Number(revMatch[1])
        const older = allVersions.filter(v => v.revision < beforeRevision)
        page = older.slice(0, limit)
        hasMore = older.length > limit
      } else {
        const rawOffset = cursorParam !== null ? Number(cursorParam) : (offsetParam !== null ? Number(offsetParam) : 0)
        const offset = Number.isInteger(rawOffset) && rawOffset >= 0 ? rawOffset : 0
        page = allVersions.slice(offset, offset + limit)
        hasMore = offset + page.length < allVersions.length
      }
      const lastItem = page[page.length - 1]
      return jsonResponse({
        artifactId: artId,
        versions: page,
        total: allVersions.length,
        nextCursor: hasMore && lastItem !== undefined ? `rev:${lastItem.revision}` : null,
      })
    }
    const artDetailMatch = /^\/api\/artifacts\/([^/]+)$/.exec(pathname)
    if (artDetailMatch?.[1] && method === 'GET') {
      const artId = decodeURIComponent(artDetailMatch[1])
      const stored = state.artifacts.get(artId)
      if (!stored || !stored.versions[0]) return errorResponse(404, 'ARTIFACT_NOT_FOUND', `Artifact ${artId} not found`)
      return jsonResponse({ artifact: stored.summary, latestVersion: stored.versions[0] })
    }

    // ── Clinical Changesets & Action Proposals (Unified Middle-Pane Review) ──
    if (pathname === '/api/his/v1/agent-actions/proposals' && method === 'GET') {
      const rawLimit = Number(parsedUrl.searchParams.get('limit') ?? '50')
      const rawOffset = Number(parsedUrl.searchParams.get('offset') ?? '0')
      const limit = Number.isInteger(rawLimit) && rawLimit >= 1 ? Math.min(100, rawLimit) : 50
      const offset = Number.isInteger(rawOffset) && rawOffset >= 0 ? rawOffset : 0
      return jsonResponse({ items: [], total: 0, limit, offset })
    }
    if (pathname === '/api/his/v1/clinical-changesets/my-items' && method === 'GET') {
      return jsonResponse({ items: [] })
    }
    if (pathname === '/api/his/v1/clinical-changesets' && method === 'GET') {
      const subjectKind = (parsedUrl.searchParams.get('subjectKind') ?? 'outpatient') as ClinicalChangesetSubjectKind
      const subjectId = parsedUrl.searchParams.get('subjectId') ?? ''
      const found = state.changesets.get(changesetKey(subjectKind, subjectId)) ?? null
      return jsonResponse({
        subjectKind,
        subjectId,
        changeset: found === null ? null : cloneValue(found),
      })
    }
    if (pathname === '/api/his/v1/clinical-changesets/actions/propose' && method === 'POST') {
      const parsed = proposeClinicalChangesetRequestSchema.safeParse(body)
      if (!parsed.success) {
        return errorResponse(400, 'INVALID_INPUT', parsed.error.issues.map(issue => issue.message).join('; '))
      }
      const result = applyProposal(
        parsed.data.input,
        requestSession.actor.actorId,
        requestSession.actor.practitionerRoleId ?? null,
      )
      if (!result.ok) return errorResponse(result.status, result.code, result.message)
      return jsonResponse(result.response)
    }
    if (pathname === '/api/his/v1/clinical-changesets/actions/edit' && method === 'POST') {
      const parsed = editClinicalChangesetRequestSchema.safeParse(body)
      if (!parsed.success) {
        return errorResponse(400, 'INVALID_INPUT', parsed.error.issues.map(issue => issue.message).join('; '))
      }
      const { input } = parsed.data
      const key = changesetKey(input.subjectKind, input.subjectId)
      const existing = state.changesets.get(key)
      const currentRev = existing?.rev ?? 0
      if (input.expectedRev !== currentRev) {
        return errorResponse(409, 'CHANGESET_REV_CONFLICT', '待签批变更已更新，请核对后重试。')
      }
      const ts = nowIso()
      const next: ClinicalChangesetView = existing === undefined
        ? {
            changesetId: nextId('cs-landing'),
            patientId: state.doctorCase.patient.id,
            subjectKind: input.subjectKind,
            subjectId: input.subjectId,
            rev: 1,
            status: 'open',
            attentionReason: null,
            lastPreviewRev: null,
            lastPreviewAt: null,
            lastPreview: null,
            openedByActorId: requestSession.actor.actorId,
            closedReason: null,
            createdAt: ts,
            updatedAt: ts,
            closedAt: null,
            groups: [],
          }
        : {
            ...cloneValue(existing),
            rev: existing.rev + 1,
            lastPreview: null,
            lastPreviewRev: null,
            lastPreviewAt: null,
            updatedAt: ts,
          }
      const adoptedEntries: AdoptedDraftAuditEntry[] = []

      for (const edit of input.edits) {
        if (!isEnabledChangesetGroupKind(edit.groupKind)) {
          return errorResponse(400, 'CHANGESET_GROUP_KIND_NOT_ENABLED', `暂不支持的变更组类型：${edit.groupKind}`)
        }
        const investigationKind = edit.investigationKind ?? null
        const orderAction = edit.orderAction ?? null
        const idx = next.groups.findIndex(group => (
          group.status === 'draft'
          && (edit.groupId !== undefined
            ? group.groupId === edit.groupId
            : group.groupKind === edit.groupKind
              && group.investigationKind === investigationKind
              && group.orderAction === orderAction)
        ))
        if (edit.action === 'discard-group') {
          if (idx >= 0) next.groups.splice(idx, 1)
          continue
        }
        let group: ClinicalChangesetGroupView
        if (idx >= 0) {
          group = next.groups[idx]!
        } else {
          const createdSeq = next.groups.reduce((max, item) => Math.max(max, item.createdSeq), 0) + 1
          group = {
            groupId: edit.groupId ?? nextId(`grp-${edit.groupKind}`),
            groupKind: edit.groupKind,
            investigationKind,
            orderAction,
            stepNo: CHANGESET_GROUP_STEP_NO[edit.groupKind],
            createdSeq,
            status: 'draft',
            payload: createEmptyGroupPayload(edit.groupKind),
            lockedFieldPaths: [],
            agentDrafts: [],
            executionBinding: null,
            downstreamStatus: null,
            downstreamSource: null,
            downstreamReason: null,
            returnResolution: null,
            createdAt: ts,
            updatedAt: ts,
          }
          next.groups.push(group)
        }
        const payload = cloneValue(group.payload)
        const locked = new Set(group.lockedFieldPaths)
        let drafts = [...group.agentDrafts]

        for (const op of edit.operations ?? []) {
          const parsedPath = parseChangesetFieldPath(edit.groupKind, op.fieldPath, {
            investigationKind: group.investigationKind,
            orderAction: group.orderAction,
          })
          if (parsedPath === undefined) {
            return errorResponse(400, 'CHANGESET_INVALID_FIELD_PATH', `非法字段路径：${op.fieldPath}`)
          }
          if ((op.kind === 'set' || op.kind === 'clear') && parsedPath.kind === 'list-row-field') {
            const items = Array.isArray(payload.items) ? [...(payload.items as Record<string, unknown>[])] : []
            payload.items = items.map(item => {
              if (item.rowId !== parsedPath.rowId) return item
              const updated = { ...item }
              if (op.kind === 'set') updated[parsedPath.subField] = op.value
              else delete updated[parsedPath.subField]
              return updated
            })
            locked.add(parsedPath.canonicalPath)
          } else if (op.kind === 'set' && parsedPath.kind === 'scalar') {
            payload[parsedPath.field] = op.value
            locked.add(parsedPath.canonicalPath)
          } else if (op.kind === 'clear' && parsedPath.kind === 'scalar') {
            delete payload[parsedPath.field]
            locked.add(parsedPath.canonicalPath)
          } else if (op.kind === 'upsert-row') {
            const items = Array.isArray(payload.items) ? [...(payload.items as Record<string, unknown>[])] : []
            const row = { ...op.value, rowId: op.rowId }
            const rowIdx = items.findIndex(item => item.rowId === op.rowId)
            if (rowIdx >= 0) items[rowIdx] = row
            else items.push(row)
            payload.items = items
            locked.add(`${parsedPath.canonicalPath}[${op.rowId}]`)
          } else if (op.kind === 'delete-row') {
            const items = Array.isArray(payload.items) ? [...(payload.items as Record<string, unknown>[])] : []
            payload.items = items.filter(item => item.rowId !== op.rowId)
            locked.add(`${parsedPath.canonicalPath}[${op.rowId}]`)
          }

          if ('adoptedFromDraftId' in op && op.adoptedFromDraftId !== undefined) {
            const targetDraft = drafts.find(item => item.draftId === op.adoptedFromDraftId)
            if (targetDraft === undefined) {
              return errorResponse(409, 'CHANGESET_REV_CONFLICT', '待采纳草稿不存在或已处理。')
            }
            if (targetDraft.stale && op.confirmStale !== true) {
              return errorResponse(409, 'CHANGESET_DRAFT_STALE_CONFIRMATION_REQUIRED', '资料已更新，请核对后确认。', { draftId: targetDraft.draftId })
            }
            drafts = drafts.filter(item => item.draftId !== targetDraft.draftId)
            adoptedEntries.push({
              draftId: targetDraft.draftId,
              groupId: group.groupId,
              fieldPath: targetDraft.fieldPath,
              kind: targetDraft.kind,
              proposedByActorId: targetDraft.proposedByActorId,
              proposedByPractitionerRoleId: targetDraft.proposedByPractitionerRoleId,
              adoptedByActorId: requestSession.actor.actorId,
              adoptedByPractitionerRoleId: requestSession.actor.practitionerRoleId ?? null,
              mode: 'direct-edit',
              staleConfirmed: targetDraft.stale && op.confirmStale === true,
            })
          }
        }

        const validation = validateChangesetGroupPayload(edit.groupKind, payload, {
          investigationKind: group.investigationKind,
          orderAction: group.orderAction,
        })
        if (!validation.success) {
          return errorResponse(400, 'CHANGESET_INVALID_FIELD_PATH', validation.issues.join('；'))
        }
        group.payload = validation.data
        group.lockedFieldPaths = [...locked]
        group.agentDrafts = drafts
        group.updatedAt = ts
      }

      state.changesets.set(key, next)
      return jsonResponse({
        auditId: nextId('aud-sandbox'),
        data: {
          changeset: cloneValue(next),
          importedLegacyGroupKinds: [],
          adoptedEntries,
        },
        effects: [{
          kind: existing === undefined ? 'created' : 'updated',
          reference: `ClinicalChangeset/${next.changesetId}`,
          versionId: String(next.rev),
        }],
        requestId: nextId('req-sandbox'),
        warnings: [],
      })
    }
    if (pathname === '/api/his/v1/clinical-changesets/actions/adopt' && method === 'POST') {
      const parsed = adoptClinicalChangesetRequestSchema.safeParse(body)
      if (!parsed.success) {
        return errorResponse(400, 'INVALID_INPUT', parsed.error.issues.map(issue => issue.message).join('; '))
      }
      const { input } = parsed.data
      const key = changesetKey(input.subjectKind, input.subjectId)
      const existing = state.changesets.get(key)
      if (existing === undefined) {
        return errorResponse(404, 'CHANGESET_NOT_FOUND', '未找到待签批变更。')
      }
      if (input.expectedRev !== existing.rev) {
        return errorResponse(409, 'CHANGESET_REV_CONFLICT', '待签批变更已更新，请重新读取后再采纳。')
      }
      const ts = nowIso()
      const next: ClinicalChangesetView = {
        ...cloneValue(existing),
        rev: existing.rev + 1,
        lastPreview: null,
        lastPreviewRev: null,
        lastPreviewAt: null,
        updatedAt: ts,
      }
      const targets: Array<{ group: ClinicalChangesetGroupView; draft: ChangesetAgentDraftEntry }> = []

      if (input.scope === 'section') {
        const group = next.groups.find(item => item.groupId === input.groupId && item.status === 'draft')
        if (group === undefined) {
          return errorResponse(409, 'CHANGESET_REV_CONFLICT', '目标草稿组不存在或已签批。')
        }
        for (const draftId of input.draftIds ?? []) {
          const draft = group.agentDrafts.find(item => item.draftId === draftId)
          if (draft === undefined) {
            return errorResponse(409, 'CHANGESET_REV_CONFLICT', '所选草稿已变动，请刷新后重试。')
          }
          targets.push({ group, draft })
        }
      } else if (input.scope === 'entry') {
        const candidates = next.groups.filter(item => item.status === 'draft' && (input.groupId === undefined || item.groupId === input.groupId))
        for (const group of candidates) {
          const draft = group.agentDrafts.find(item => item.draftId === input.draftId)
          if (draft !== undefined) targets.push({ group, draft })
        }
        if (targets.length === 0) {
          return errorResponse(404, 'CHANGESET_DRAFT_NOT_FOUND', '未找到目标草稿条目。')
        }
        if (targets.length > 1) {
          return errorResponse(409, 'CHANGESET_REV_CONFLICT', '草稿编号跨组重号，请指定组号。')
        }
      } else {
        for (const group of next.groups) {
          if (group.status !== 'draft') continue
          if (input.groupId !== undefined && group.groupId !== input.groupId) continue
          for (const draft of group.agentDrafts) {
            if (input.scope === 'field' && draft.fieldPath !== input.fieldPath) continue
            if (input.scope === 'row' && draft.rowId !== input.rowId) continue
            targets.push({ group, draft })
          }
        }
      }

      const adoptedEntries: AdoptedDraftAuditEntry[] = []
      const skippedStaleDraftIds: string[] = []
      const adoptedIdsByGroup = new Map<string, Set<string>>()

      for (const { group, draft } of targets) {
        if (draft.stale && input.confirmStale !== true) {
          skippedStaleDraftIds.push(draft.draftId)
          continue
        }
        const payload = cloneValue(group.payload)
        const locked = new Set(group.lockedFieldPaths)
        if (!isEnabledChangesetGroupKind(group.groupKind)) continue
        const parsedPath = parseChangesetFieldPath(group.groupKind, draft.fieldPath, {
          investigationKind: group.investigationKind,
          orderAction: group.orderAction,
        })
        if (parsedPath === undefined) {
          return errorResponse(400, 'CHANGESET_INVALID_FIELD_PATH', `非法字段路径：${draft.fieldPath}`)
        }

        if (group.groupKind === 'diagnosis-set' || group.groupKind === 'investigation-batch' || group.groupKind === 'prescription-sheet') {
          const items = Array.isArray(payload.items) ? [...(payload.items as Record<string, unknown>[])] : []
          if (draft.kind === 'list-remove') {
            const targetRowId = draft.rowId ?? (parsedPath.kind === 'list-row' ? parsedPath.rowId : undefined)
            payload.items = items.filter(item => item.rowId !== targetRowId)
          } else if (draft.value !== null && typeof draft.value === 'object' && !Array.isArray(draft.value)) {
            const rawRow = draft.value as Record<string, unknown>
            const rowId = typeof rawRow.rowId === 'string' && rawRow.rowId.trim().length > 0
              ? rawRow.rowId.trim()
              : draft.rowId ?? (parsedPath.kind === 'list-row' ? parsedPath.rowId : undefined)
            if (rowId === undefined) {
              return errorResponse(400, 'CHANGESET_INVALID_FIELD_PATH', '列表草稿缺少 rowId')
            }
            const nextRow = { ...rawRow, rowId }
            const rowIdx = items.findIndex(item => item.rowId === rowId)
            if (rowIdx >= 0) items[rowIdx] = nextRow
            else items.push(nextRow)
            payload.items = items
          }
          locked.add(parsedPath.canonicalPath)
        } else if (parsedPath.kind === 'scalar') {
          payload[parsedPath.field] = draft.value
          locked.add(parsedPath.canonicalPath)
        }

        const validation = validateChangesetGroupPayload(group.groupKind, payload, {
          investigationKind: group.investigationKind,
          orderAction: group.orderAction,
        })
        if (!validation.success) {
          return errorResponse(400, 'CHANGESET_INVALID_FIELD_PATH', validation.issues.join('；'))
        }
        group.payload = validation.data
        group.lockedFieldPaths = [...locked]
        group.updatedAt = ts

        let consumed = adoptedIdsByGroup.get(group.groupId)
        if (consumed === undefined) {
          consumed = new Set()
          adoptedIdsByGroup.set(group.groupId, consumed)
        }
        consumed.add(draft.draftId)
        adoptedEntries.push({
          draftId: draft.draftId,
          groupId: group.groupId,
          fieldPath: draft.fieldPath,
          kind: draft.kind,
          proposedByActorId: draft.proposedByActorId,
          proposedByPractitionerRoleId: draft.proposedByPractitionerRoleId,
          adoptedByActorId: requestSession.actor.actorId,
          adoptedByPractitionerRoleId: requestSession.actor.practitionerRoleId ?? null,
          mode: 'explicit-adopt',
          staleConfirmed: draft.stale && input.confirmStale === true,
        })
      }

      for (const group of next.groups) {
        const consumed = adoptedIdsByGroup.get(group.groupId)
        if (consumed !== undefined) {
          group.agentDrafts = group.agentDrafts.filter(item => !consumed.has(item.draftId))
        }
      }

      state.changesets.set(key, next)
      return jsonResponse({
        auditId: nextId('aud-sandbox'),
        data: {
          changeset: cloneValue(next),
          adoptedEntries,
          skippedStaleDraftIds,
        },
        effects: [{
          kind: 'updated',
          reference: `ClinicalChangeset/${next.changesetId}`,
          versionId: String(next.rev),
        }],
        requestId: nextId('req-sandbox'),
        warnings: [],
      })
    }
    if (pathname === '/api/his/v1/clinical-changesets/actions/dismiss' && method === 'POST') {
      const parsed = dismissClinicalChangesetRequestSchema.safeParse(body)
      if (!parsed.success) {
        return errorResponse(400, 'INVALID_INPUT', parsed.error.issues.map(issue => issue.message).join('; '))
      }
      const { input } = parsed.data
      const key = changesetKey(input.subjectKind, input.subjectId)
      const existing = state.changesets.get(key)
      if (existing === undefined) {
        return errorResponse(404, 'CHANGESET_NOT_FOUND', '未找到待签批变更。')
      }
      if (input.expectedRev !== existing.rev) {
        return errorResponse(409, 'CHANGESET_REV_CONFLICT', '待签批变更已更新，请重新读取后再丢弃。')
      }
      const ts = nowIso()
      const next: ClinicalChangesetView = {
        ...cloneValue(existing),
        rev: existing.rev + 1,
        lastPreview: null,
        lastPreviewRev: null,
        lastPreviewAt: null,
        updatedAt: ts,
      }
      const dismissedDraftIds: string[] = []

      if (input.mode === 'entries') {
        const requested = input.draftIds ?? []
        const candidates = next.groups.filter(group => group.status === 'draft' && (input.groupId === undefined || group.groupId === input.groupId))
        for (const draftId of requested) {
          const matches = candidates.filter(group => group.agentDrafts.some(item => item.draftId === draftId))
          if (matches.length === 0) {
            return errorResponse(404, 'CHANGESET_DRAFT_NOT_FOUND', `未找到待丢弃草稿：${draftId}`)
          }
          if (matches.length > 1) {
            return errorResponse(409, 'CHANGESET_REV_CONFLICT', '草稿编号跨组重号，请指定组号。')
          }
          const targetGroup = matches[0]!
          const removed = targetGroup.agentDrafts.filter(item => item.draftId === draftId)
          targetGroup.agentDrafts = targetGroup.agentDrafts.filter(item => item.draftId !== draftId)
          targetGroup.dismissedAgentDrafts = [...(targetGroup.dismissedAgentDrafts ?? []).filter(item => item.draftId !== draftId), ...removed].slice(-32)
          targetGroup.updatedAt = ts
          dismissedDraftIds.push(draftId)
        }
      } else {
        for (const group of next.groups) {
          if (group.status !== 'draft') continue
          const removed: typeof group.agentDrafts = []
          const kept = group.agentDrafts.filter(item => {
            if (item.turnId === input.turnId) {
              dismissedDraftIds.push(item.draftId)
              removed.push(item)
              return false
            }
            return true
          })
          if (kept.length !== group.agentDrafts.length) {
            group.agentDrafts = kept
            const removedIds = new Set(removed.map(item => item.draftId))
            group.dismissedAgentDrafts = [...(group.dismissedAgentDrafts ?? []).filter(item => !removedIds.has(item.draftId)), ...removed].slice(-32)
            group.updatedAt = ts
          }
        }
      }

      state.changesets.set(key, next)
      return jsonResponse({
        auditId: nextId('aud-sandbox'),
        data: {
          changeset: cloneValue(next),
          dismissedDraftIds,
        },
        effects: [{
          kind: 'updated',
          reference: `ClinicalChangeset/${next.changesetId}`,
          versionId: String(next.rev),
        }],
        requestId: nextId('req-sandbox'),
        warnings: [],
      })
    }
    if (pathname === '/api/his/v1/clinical-changesets/actions/restore' && method === 'POST') {
      const parsed = restoreClinicalChangesetRequestSchema.safeParse(body)
      if (!parsed.success) {
        return errorResponse(400, 'INVALID_INPUT', parsed.error.issues.map(issue => issue.message).join('; '))
      }
      const { input } = parsed.data
      const key = changesetKey(input.subjectKind, input.subjectId)
      const existing = state.changesets.get(key)
      if (existing === undefined) {
        return errorResponse(404, 'CHANGESET_NOT_FOUND', '未找到待签批变更。')
      }
      if (input.expectedRev !== existing.rev) {
        return errorResponse(409, 'CHANGESET_REV_CONFLICT', '待签批变更已更新，请重新读取后再恢复。')
      }
      const ts = nowIso()
      const next: ClinicalChangesetView = {
        ...cloneValue(existing),
        rev: existing.rev + 1,
        lastPreview: null,
        lastPreviewRev: null,
        lastPreviewAt: null,
        updatedAt: ts,
      }
      const restoredDraftIds: string[] = []
      const candidates = next.groups.filter(group =>
        (group.status === 'draft' || group.status === 'discarded')
        && (input.groupId === undefined || group.groupId === input.groupId),
      )
      for (const draftId of input.draftIds) {
        const matches = candidates.filter(group => (group.dismissedAgentDrafts ?? []).some(item => item.draftId === draftId))
        if (matches.length === 0) {
          return errorResponse(404, 'CHANGESET_DRAFT_NOT_FOUND', `未找到待恢复草稿：${draftId}`)
        }
        if (matches.length > 1) {
          return errorResponse(409, 'CHANGESET_REV_CONFLICT', '草稿编号跨组重号，请指定组号。')
        }
        const targetGroup = matches[0]!
        const item = (targetGroup.dismissedAgentDrafts ?? []).find(entry => entry.draftId === draftId)!
        targetGroup.dismissedAgentDrafts = (targetGroup.dismissedAgentDrafts ?? []).filter(entry => entry.draftId !== draftId)
        if (targetGroup.dismissedAgentDrafts.length === 0) delete targetGroup.dismissedAgentDrafts
        targetGroup.updatedAt = ts
        if (targetGroup.status === 'draft') {
          if (!targetGroup.agentDrafts.some(entry => entry.draftId === draftId)) {
            targetGroup.agentDrafts.push(item)
          }
        } else {
          const targetSlot = changesetGroupSlotKey(targetGroup.groupKind, targetGroup.investigationKind)
          const existingDraft = targetSlot === null
            ? undefined
            : next.groups.find(group =>
                group.status === 'draft' && changesetGroupSlotKey(group.groupKind, group.investigationKind) === targetSlot,
              )
          if (existingDraft) {
            if (!existingDraft.agentDrafts.some(entry => entry.draftId === draftId)) {
              existingDraft.agentDrafts.push(item)
            }
            existingDraft.updatedAt = ts
          } else {
            next.groups.push({
              ...cloneValue(targetGroup),
              groupId: nextId('grp-sandbox'),
              createdSeq: Math.max(0, ...next.groups.map(group => group.createdSeq)) + 1,
              status: 'draft',
              payload: {},
              agentDrafts: [item],
              dismissedAgentDrafts: undefined,
              createdAt: ts,
              updatedAt: ts,
            })
          }
        }
        restoredDraftIds.push(draftId)
      }
      state.changesets.set(key, next)
      return jsonResponse({
        auditId: nextId('aud-sandbox'),
        data: {
          changeset: cloneValue(next),
          restoredDraftIds,
        },
        effects: [{
          kind: 'updated',
          reference: `ClinicalChangeset/${next.changesetId}`,
          versionId: String(next.rev),
        }],
        requestId: nextId('req-sandbox'),
        warnings: [],
      })
    }
    if (pathname === '/api/his/v1/clinical-changesets/actions/preview-sign' && method === 'POST') {
      const parsed = previewClinicalChangesetSignRequestSchema.safeParse(body)
      if (!parsed.success) {
        return errorResponse(400, 'INVALID_INPUT', parsed.error.issues.map(issue => issue.message).join('; '))
      }
      const { input } = parsed.data
      const key = changesetKey(input.subjectKind, input.subjectId)
      const existing = state.changesets.get(key)
      if (existing === undefined) {
        return errorResponse(404, 'CHANGESET_NOT_FOUND', '未找到待签批变更。')
      }
      if (input.expectedRev !== existing.rev) {
        return errorResponse(409, 'CHANGESET_REV_CONFLICT', '待签批变更已更新，请刷新后再核对。')
      }

      const selectedGroups: ClinicalChangesetGroupView[] = []
      for (const groupId of input.selectedGroupIds) {
        const group = existing.groups.find(item => item.groupId === groupId && item.status === 'draft')
        if (group === undefined || !hasAdoptedContent(group.groupKind, group.payload)) {
          return errorResponse(409, 'CHANGESET_NO_ADOPTED_CONTENT', '所选变更组缺少已采纳内容。')
        }
        selectedGroups.push(group)
      }

      const needsPrerequisites = selectedGroups.some(group => (
        group.groupKind === 'prescription-sheet' || group.groupKind === 'investigation-batch'
      ))
      const clinicalNoteSigned = (state.doctorCase.clinicalDocument?.signed.length ?? 0) > 0
      const primaryDiagnosisConfirmed = state.doctorCase.diagnosis?.confirmation?.entries.some(
        entry => entry.role === 'primary',
      ) === true
      if (needsPrerequisites && (!clinicalNoteSigned || !primaryDiagnosisConfirmed)) {
        return errorResponse(409, 'CHANGESET_PREREQUISITE_UNSIGNED', '开立检查或处方前需先签署病历并确认主诊断。', {
          clinicalNoteSigned,
          primaryDiagnosisConfirmed,
        })
      }

      const expectedVersions: Record<string, string> = {
        ...input.expectedVersions,
        [`Encounter/${state.doctorCase.encounter.id}`]: state.doctorCase.encounter.versionId,
      }
      const previewGroups: ChangesetSignPreviewGroupResult[] = []
      let canSign = true
      for (const group of selectedGroups) {
        const payloadSha256 = await sha256Hex(canonicalJsonStringify(group.payload))
        const opId = defaultCatalogOperationForGroup(group.groupKind, group.investigationKind)
        previewGroups.push({
          groupId: group.groupId,
          groupKind: group.groupKind,
          investigationKind: group.investigationKind,
          orderAction: group.orderAction,
          stepNo: group.stepNo,
          executionBinding: 'internal-command',
          catalogOperationId: opId,
          commandOperation: opId,
          payloadSha256,
          status: 'ready',
          issues: [],
          unadoptedAgentDraftCount: group.agentDrafts.length,
        })
      }

      const totalUnadopted = existing.groups
        .filter(group => group.status === 'draft')
        .reduce((sum, group) => sum + group.agentDrafts.length, 0)
      const payloadDigest = await sha256Hex(canonicalJsonStringify({
        changesetId: existing.changesetId,
        rev: existing.rev,
        selectedGroupIds: input.selectedGroupIds,
        expectedVersions,
        groups: previewGroups.map(group => ({
          groupId: group.groupId,
          payloadSha256: group.payloadSha256,
          status: group.status,
          issues: group.issues,
        })),
      }))
      const checkedAt = nowIso()
      const preview: ClinicalChangesetSignPreviewResult = {
        changesetId: existing.changesetId,
        subjectKind: existing.subjectKind,
        subjectId: existing.subjectId,
        rev: existing.rev,
        selectedGroupIds: [...input.selectedGroupIds],
        payloadDigest,
        expectedVersions,
        canSign,
        degraded: false,
        degradedMessage: null,
        requiresSummaryConfirmation: input.subjectKind === 'outpatient' || selectedGroups.length > 1,
        unadoptedAgentDraftCount: totalUnadopted,
        checkedAt,
        groups: previewGroups,
      }

      existing.lastPreview = cloneValue(preview)
      existing.lastPreviewRev = preview.rev
      existing.lastPreviewAt = preview.checkedAt
      existing.updatedAt = checkedAt
      return jsonResponse(preview)
    }
    if (pathname === '/api/his/v1/clinical-changesets/actions/sign' && method === 'POST') {
      const parsed = signClinicalChangesetRequestSchema.safeParse(body)
      if (!parsed.success) {
        return errorResponse(400, 'INVALID_INPUT', parsed.error.issues.map(issue => issue.message).join('; '))
      }
      const { input } = parsed.data
      const key = changesetKey(input.subjectKind, input.subjectId)
      const existing = state.changesets.get(key)
      if (existing === undefined) {
        return errorResponse(404, 'CHANGESET_NOT_FOUND', '未找到待签批变更。')
      }
      if (input.expectedRev !== existing.rev) {
        return errorResponse(409, 'CHANGESET_REV_CONFLICT', '待签批变更已更新，请重新核对后再签批。')
      }
      const activePreview = existing.lastPreview
      const selectionMatches = activePreview !== null
        && activePreview !== undefined
        && existing.lastPreviewRev === existing.rev
        && activePreview.payloadDigest === input.previewDigest
        && activePreview.selectedGroupIds.length === input.selectedGroupIds.length
        && activePreview.selectedGroupIds.every((id, index) => id === input.selectedGroupIds[index])
      if (!selectionMatches || activePreview === null || activePreview === undefined) {
        return errorResponse(409, 'CHANGESET_PREVIEW_STALE', '预演快照已失效，请重新预演后再签署。')
      }
      if (!activePreview.canSign) {
        return errorResponse(409, 'CLINICAL_QUALITY_RED_LINE', '存在不可放行的硬拦截项，无法签署。')
      }

      const ts = nowIso()
      const idemKey = requestHeaders.get('idempotency-key')?.trim() || nextId('idem-sandbox')
      const next: ClinicalChangesetView = {
        ...cloneValue(existing),
        rev: existing.rev + 1,
        lastPreview: null,
        lastPreviewRev: null,
        lastPreviewAt: null,
        updatedAt: ts,
      }
      const orderedGroups = input.selectedGroupIds
        .map(id => next.groups.find(item => item.groupId === id && item.status === 'draft'))
        .filter((group): group is ClinicalChangesetGroupView => group !== undefined)
        .toSorted((left, right) => left.stepNo - right.stepNo || left.createdSeq - right.createdSeq)
      if (orderedGroups.length !== input.selectedGroupIds.length) {
        return errorResponse(409, 'CHANGESET_PREVIEW_STALE', '待签批组状态已变更，请重新核对。')
      }

      const catalog = createClinicalCatalog()
      const outcomes: ChangesetSignGroupOutcome[] = []
      const effects: Array<{ kind: 'created' | 'updated'; reference: string; versionId: string }> = []
      let nextEncounterVersion = Number(state.doctorCase.encounter.versionId) + 1

      for (const group of orderedGroups) {
        const opId = defaultCatalogOperationForGroup(group.groupKind, group.investigationKind)
        const payloadSha256 = await sha256Hex(canonicalJsonStringify(group.payload))
        let receipt: Record<string, unknown> = {}

        if (group.groupKind === 'prescription-sheet') {
          const parsedPayload = prescriptionSheetGroupPayloadSchema.safeParse(group.payload)
          if (!parsedPayload.success || parsedPayload.data.items.length === 0) {
            return errorResponse(409, 'CHANGESET_NO_ADOPTED_CONTENT', '处方草稿为空，无法签发。')
          }
          const rxId = 'rx-sandbox-001'
          const rxNumber = 'RX-20261130-001'
          const activeRole = requestSession.availableRoles.find(role => role.id === requestSession.actor.practitionerRoleId)
          const authoredByName = activeRole?.practitionerName ?? requestSession.user.name
          const authoredByRoleId = requestSession.actor.practitionerRoleId ?? 'role-outpatient-doctor'
          const items = parsedPayload.data.items.map((item, idx) => {
            const parsedItem = prescriptionGroupItemSchema.parse(item)
            const med = catalog.medications.find(entry => entry.id === parsedItem.catalogItemId)
            return {
              item: parsedItem,
              med,
              medReqId: `medreq-sandbox-${idx + 1}`,
              unitPriceFen: med?.priceFen ?? 0,
            }
          })
          const totalFen = items.reduce((sum, entry) => sum + entry.unitPriceFen * entry.item.quantity, 0)
          const issuedPrescription = {
            authoredAt: ts,
            authoredByName,
            authoredByPractitionerRoleId: authoredByRoleId,
            id: rxId,
            number: rxNumber,
            status: 'signed' as const,
            version: 1,
            items: items.map(({ item, med, medReqId }) => ({
              catalogItemId: item.catalogItemId,
              courseDays: item.courseDays ?? med?.defaultCourseDays ?? 14,
              display: med?.nameZh ?? item.catalogItemId,
              doseText: item.doseText,
              frequencyCode: item.frequencyCode,
              ...(item.instructions === undefined ? {} : { instructions: item.instructions }),
              medicationRequestId: medReqId,
              medicationRequestVersion: '1',
              quantity: item.quantity,
              routeCode: item.routeCode,
              ...(med?.strength === undefined ? {} : { strength: med.strength }),
              ...(med?.unit === undefined ? {} : { unit: med.unit }),
            })),
          }

          state.doctorCase = {
            ...state.doctorCase,
            encounter: {
              ...state.doctorCase.encounter,
              versionId: String(nextEncounterVersion),
            },
            medicationConclusion: {
              draftVersion: (state.doctorCase.medicationConclusion?.draftVersion ?? 0) + 1,
              prescriptions: [
                ...(state.doctorCase.medicationConclusion?.prescriptions ?? []),
                issuedPrescription,
              ],
            },
          }
          state.billingQueueItems = [
            {
              accountId: 'acc-landing-001',
              amountFen: totalFen,
              caseId: state.doctorCase.caseId,
              category: 'medication',
              chargeItemId: 'chg-sandbox-001',
              chargeVersion: 1,
              descriptionEn: `Outpatient prescription (${items.length} medications)`,
              descriptionZh: `门诊处方（${items.length} 味药）`,
              encounterId: state.doctorCase.encounter.id,
              sourceReference: `Prescription/${rxId}`,
              lines: items.map(({ item, med, medReqId, unitPriceFen }) => ({
                descriptionEn: med?.nameEn ?? item.catalogItemId,
                descriptionZh: med?.nameZh ?? item.catalogItemId,
                quantity: item.quantity,
                sourceReference: `MedicationRequest/${medReqId}`,
                subtotalFen: unitPriceFen * item.quantity,
                unitPriceFen,
              })),
              patient: state.doctorCase.patient,
              status: 'unpaid',
            },
            ...state.billingQueueItems.filter(entry => entry.chargeItemId !== 'chg-sandbox-001'),
          ]
          state.pharmacyQueueItems = [
            {
              allergyWarnings: [],
              authoredBy: authoredByName,
              caseId: state.doctorCase.caseId,
              encounterId: state.doctorCase.encounter.id,
              encounterStatus: state.doctorCase.encounter.status,
              encounterVersion: String(nextEncounterVersion),
              medications: items.map(({ item, med, medReqId, unitPriceFen }, idx) => ({
                doseText: item.doseText,
                dispensedQuantity: 0,
                frequencyCode: item.frequencyCode,
                lots: [{
                  expiresOn: '2028-06-30',
                  id: `lot-sandbox-${idx + 1}`,
                  locationId: 'loc-outpatient-pharmacy',
                  lotNumber: `Y202611${idx + 1}A`,
                  quantityOnHand: 200,
                  version: 1,
                }],
                medicationId: item.catalogItemId,
                medicationRequestId: medReqId,
                medicationRequestVersion: '1',
                nameEn: med?.nameEn ?? item.catalogItemId,
                nameZh: med?.nameZh ?? item.catalogItemId,
                quantity: item.quantity,
                remainingQuantity: item.quantity,
                routeCode: item.routeCode,
                unitPriceFen,
              })),
              patient: state.doctorCase.patient,
              prescriptionId: rxId,
              prescriptionNumber: rxNumber,
              prescriptionStatus: 'signed',
              prescriptionVersion: 1,
              status: 'awaiting-review',
            },
            ...state.pharmacyQueueItems.filter(entry => entry.prescriptionId !== rxId),
          ]
          receipt = {
            prescriptionId: rxId,
            prescriptionNumber: rxNumber,
            billingChargeFen: totalFen,
          }
          effects.push(
            { kind: 'created', reference: `Prescription/${rxId}`, versionId: '1' },
            { kind: 'created', reference: 'ChargeItem/chg-sandbox-001', versionId: '1' },
            { kind: 'updated', reference: `Encounter/${state.doctorCase.encounter.id}`, versionId: String(nextEncounterVersion) },
          )
          nextEncounterVersion += 1
        } else if (group.groupKind === 'medication-conclusion') {
          state.doctorCase = {
            ...state.doctorCase,
            encounter: {
              ...state.doctorCase.encounter,
              versionId: String(nextEncounterVersion),
            },
            medicationConclusion: {
              draftVersion: (state.doctorCase.medicationConclusion?.draftVersion ?? 0) + 1,
              noMedication: {
                authoredAt: ts,
                authoredByActorId: requestSession.actor.actorId,
                authoredByPractitionerRoleId: requestSession.actor.practitionerRoleId ?? 'role-outpatient-doctor',
                id: 'nomed-sandbox-001',
                version: 1,
              },
            },
          }
          receipt = { conclusionId: 'nomed-sandbox-001' }
          nextEncounterVersion += 1
        }

        group.status = 'committed'
        group.executionBinding = 'internal-command'
        group.executionIdempotencyKey = idemKey
        group.attemptActorId = requestSession.actor.actorId
        group.attemptPractitionerRoleId = requestSession.actor.practitionerRoleId ?? null
        group.updatedAt = ts
        outcomes.push({
          groupId: group.groupId,
          groupKind: group.groupKind,
          investigationKind: group.investigationKind,
          orderAction: group.orderAction,
          stepNo: group.stepNo,
          status: 'committed',
          executionBinding: 'internal-command',
          catalogOperationId: opId,
          commandOperation: opId,
          executionIdempotencyKey: idemKey,
          frozenPayloadSha256: payloadSha256,
          receipt,
          error: null,
        })
      }

      effects.push({
        kind: 'updated',
        reference: `ClinicalChangeset/${next.changesetId}`,
        versionId: String(next.rev),
      })
      state.changesets.set(key, next)
      return jsonResponse({
        auditId: nextId('aud-sandbox'),
        data: {
          runId: nextId('run-sign'),
          outcome: 'committed',
          changeset: cloneValue(next),
          groups: outcomes,
        },
        effects,
        requestId: nextId('req-sandbox'),
        warnings: [],
      })
    }

    // ── Doctor Workbench & Clinical HIS ──
    if (pathname === '/api/sim/v1/scenario-runs/current' && method === 'GET') {
      return jsonResponse(createScenarioState())
    }
    if (pathname === '/api/his/v1/catalogs/clinical' && method === 'GET') {
      return jsonResponse(createClinicalCatalog())
    }
    if (pathname === '/api/his/v1/doctor/queue' && method === 'GET') {
      const view = parsedUrl.searchParams.get('view')
      const activeItem = {
        caseId: state.doctorCase.caseId,
        registrationNumber: state.doctorCase.registrationNumber ?? 'GH-20261129-0018',
        encounterId: state.doctorCase.encounter.id,
        encounterVersion: state.doctorCase.encounter.versionId,
        patient: state.doctorCase.patient,
        presentation: state.doctorCase.presentation,
        status: 'first-visit' as const,
        taskId: state.doctorCase.taskId,
        taskVersion: state.doctorCase.taskVersion,
        ...(state.doctorCase.triage ? {
          triage: {
            acuityCode: state.doctorCase.triage.acuityCode,
            chiefComplaint: state.doctorCase.triage.chiefComplaint,
            temperatureC: state.doctorCase.triage.temperatureC,
          },
        } : {}),
      }
      const items = view === 'waiting' ? [] : [activeItem]
      const queueRes: DoctorQueue = {
        items,
        page: 1,
        pageSize: 20,
        total: items.length,
      }
      return jsonResponse(queueRes)
    }
    if (pathname === '/api/his/v1/doctor/completed-cases' && method === 'GET') {
      const completed: DoctorCompletedCaseList = {
        items: [],
        page: 1,
        pageSize: 20,
        total: 0,
      }
      return jsonResponse(completed)
    }
    if (/^\/api\/his\/v1\/doctor\/cases\/[^/]+$/.test(pathname) && method === 'GET') {
      return jsonResponse(state.doctorCase)
    }
    if (/^\/api\/his\/v1\/encounters\/[^/]+\/completion$/.test(pathname) && method === 'GET') {
      const counts = countChangesetDraftTotals(state.changesets.get(changesetKey('outpatient', state.doctorCase.caseId)))
      return jsonResponse(createEncounterCompletion(state.doctorCase, counts.unadopted, counts.adoptedGroups))
    }
    if (pathname === '/api/his/v1/workspace/clock' && method === 'GET') {
      return jsonResponse({
        mode: 'virtual',
        now: BASE_TIMESTAMP,
        revision: 1,
      })
    }
    if (/^\/api\/his\/v1\/outpatient\/cases\/([^/]+)\/disease-packs$/.test(pathname) && method === 'GET') {
      const match = /^\/api\/his\/v1\/outpatient\/cases\/([^/]+)\/disease-packs$/.exec(pathname)
      return jsonResponse({
        evaluatedAt: BASE_TIMESTAMP,
        packs: [],
        subjectId: decodeURIComponent(match?.[1] ?? state.doctorCase.caseId),
        subjectKind: 'outpatient',
      })
    }
    if (/^\/api\/his\/v1\/doctor\/cases\/[^/]+\/clinical-prompts$/.test(pathname) && method === 'GET') {
      return jsonResponse(createClinicalPromptBundle(
        state.doctorCase,
        parsedUrl.searchParams.get('timing'),
      ))
    }
    if (/^\/api\/his\/v1\/doctor\/cases\/[^/]+\/previsit$/.test(pathname) && method === 'GET') {
      return jsonResponse({ sessions: [] })
    }
    if (/^\/api\/his\/v1\/doctor\/cases\/[^/]+\/external-documents$/.test(pathname) && method === 'GET') {
      return jsonResponse({ documents: [] })
    }
    if (/^\/api\/his\/v1\/doctor\/cases\/[^/]+\/encounter-review$/.test(pathname) && method === 'GET') {
      return jsonResponse({
        caseId: state.doctorCase.caseId,
        encounterId: state.doctorCase.encounter.id,
        patientName: state.doctorCase.patient.name,
        paused: false,
        activeTriggerStatus: 'idle',
        timeline: [],
        recordChanges: [],
        agentWorkLog: [],
        adviceHistory: [],
      })
    }
    if (/^\/api\/his\/v1\/doctor\/cases\/[^/]+\/clinical-scores$/.test(pathname) && method === 'GET') {
      return jsonResponse(createClinicalScores(state.doctorCase))
    }
    if (/^\/api\/his\/v1\/doctor\/cases\/[^/]+\/order-set-drafts$/.test(pathname) && method === 'GET') {
      return jsonResponse(createOrderSetDraftBundle(state.doctorCase))
    }
    if (/^\/api\/his\/v1\/doctor\/cases\/[^/]+\/(examination|imaging|pathology)-services$/.test(pathname) && method === 'GET') {
      return jsonResponse({ caseId: state.doctorCase.caseId, items: [] })
    }
    if (/^\/api\/his\/v1\/doctor\/cases\/[^/]+\/history$/.test(pathname) && method === 'GET') {
      return jsonResponse({ items: [], page: 1, pageSize: 10, total: 0 })
    }
    if (pathname === '/api/his/v1/patients' && method === 'GET') {
      const q = (parsedUrl.searchParams.get('query') ?? '').trim().toLowerCase()
      const all = createCohortPatients()
      const filtered = q.length === 0
        ? all.items
        : all.items.filter(p => p.name.toLowerCase().includes(q) || p.identifier.toLowerCase().includes(q))
      return jsonResponse({ items: filtered, page: 1, pageSize: 20, total: filtered.length })
    }
    if (pathname === '/api/his/v1/triage/queue' && method === 'GET') {
      return jsonResponse({ items: [], page: 1, pageSize: 20, total: 0 })
    }
    if (pathname === '/api/his/v1/registrations' && method === 'GET') {
      return jsonResponse({ items: [], page: 1, pageSize: 20, total: 0 })
    }
    if (pathname === '/api/his/v1/billing/queue' && method === 'GET') {
      const items = cloneValue(state.billingQueueItems)
      return jsonResponse({ items, page: 1, pageSize: 20, total: items.length })
    }
    if (pathname === '/api/his/v1/pharmacy/queue' && method === 'GET') {
      const items = cloneValue(state.pharmacyQueueItems)
      return jsonResponse({ items, page: 1, pageSize: 20, total: items.length })
    }
    if (pathname === '/api/his/v1/inpatient/admissions' && method === 'GET') {
      return jsonResponse({ items: [], page: 1, pageSize: 20, total: 0 })
    }

    return errorResponse(404, 'SANDBOX_ENDPOINT_UNAVAILABLE', `Static sandbox endpoint not modeled: ${method} ${pathname}`)
  }

  const subscribeSession = (sessionId: string, listener: (event: AgentSessionSseEvent) => void): (() => void) => {
    let set = subscribers.get(sessionId)
    if (!set) {
      set = new Set()
      subscribers.set(sessionId, set)
    }
    let seq = 0
    const emitToSubscriber = (detail: AgentSessionDetail): void => {
      seq += 1
      listener({ type: 'snapshot', seq, detail })
    }
    set.add(emitToSubscriber)
    const detail = state.sessions.get(sessionId)
    if (detail) {
      queueMicrotask(() => {
        if (set?.has(emitToSubscriber)) {
          emitToSubscriber(cloneDetail(detail))
        }
      })
    }
    return () => {
      set?.delete(emitToSubscriber)
    }
  }

  const reset = (): void => {
    for (const sessionId of activeTimers.keys()) clearSessionTimers(sessionId)
    activeTimers.clear()
    state = createInitialState()
    for (const sessionId of subscribers.keys()) emitSnapshot(sessionId)
  }

  const dispose = (): void => {
    for (const sessionId of activeTimers.keys()) clearSessionTimers(sessionId)
    activeTimers.clear()
    subscribers.clear()
  }

  return {
    handleFetch,
    subscribeSession,
    getPrimarySessionId: () => SANDBOX_PRIMARY_SESSION_ID,
    reset,
    dispose,
  }
}

export interface BrowserDemoRuntimeHandle {
  readonly runtime: DemoApiRuntime
  readonly uninstall: () => void
}

/**
 * Installs deterministic browser `window.fetch` + `window.EventSource` interception for `/sandbox/`.
 * Non-API requests (static JS/CSS/images) pass straight through to the original browser fetch.
 */
export function installBrowserDemoRuntime(options?: DemoRuntimeOptions): BrowserDemoRuntimeHandle {
  const runtime = createDemoApiRuntime(options)
  const originalFetch = window.fetch.bind(window)
  const OriginalEventSource = window.EventSource

  window.fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const handled = await runtime.handleFetch(input, init)
    if (handled !== null) return handled
    return originalFetch(input, init)
  }

  class DemoEventSource extends EventTarget {
    static readonly CONNECTING = 0
    static readonly OPEN = 1
    static readonly CLOSED = 2
    readonly CONNECTING = 0
    readonly OPEN = 1
    readonly CLOSED = 2

    readonly url: string
    readonly withCredentials: boolean
    readyState = 1
    onopen: ((this: EventSource, ev: Event) => unknown) | null = null
    onmessage: ((this: EventSource, ev: MessageEvent) => unknown) | null = null
    onerror: ((this: EventSource, ev: Event) => unknown) | null = null

    private readonly unsub: (() => void) | null

    constructor(url: string | URL, eventSourceInitDict?: EventSourceInit) {
      super()
      this.url = typeof url === 'string' ? url : url.href
      this.withCredentials = Boolean(eventSourceInitDict?.withCredentials)

      let parsedPath = this.url
      try {
        parsedPath = new URL(this.url, window.location.origin).pathname
      } catch {
        parsedPath = this.url
      }

      const match = /^\/api\/agents\/sessions\/([^/]+)\/events$/.exec(parsedPath)
      if (match?.[1]) {
        const sessionId = decodeURIComponent(match[1])
        this.unsub = runtime.subscribeSession(sessionId, event => {
          if (this.readyState === 2) return
          const msg = new MessageEvent(event.type, {
            data: JSON.stringify(event),
          })
          this.dispatchEvent(msg)
          if (
            (event.type === 'snapshot' || event.type === 'live-delta' || event.type === 'status-patch')
            && this.onmessage
          ) {
            this.onmessage.call(this as unknown as EventSource, msg)
          }
        })
      } else {
        this.unsub = null
      }

      queueMicrotask(() => {
        if (this.readyState === 2) return
        const openEv = new Event('open')
        this.dispatchEvent(openEv)
        if (this.onopen) this.onopen.call(this as unknown as EventSource, openEv)
      })
    }

    close(): void {
      this.readyState = 2
      this.unsub?.()
    }
  }

  window.EventSource = DemoEventSource as unknown as typeof EventSource

  return {
    runtime,
    uninstall: () => {
      runtime.dispose()
      window.fetch = originalFetch
      window.EventSource = OriginalEventSource
    },
  }
}
