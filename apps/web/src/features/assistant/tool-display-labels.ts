import { toAgentHisToolName } from '@clinmesh/contracts/agent-capabilities'
import { hisOperationCatalog } from '@clinmesh/contracts/his-operations'
import type { AssistantWaitingPhase } from './assistant-waiting-line.tsx'

interface BilingualLabel {
  zh: string
  en: string
  phase?: AssistantWaitingPhase
}

const STATIC_TOOL_LABELS: Readonly<Record<string, BilingualLabel>> = {
  // Legacy Step 3 eager read tools
  read_visible_case_summary: { zh: '读取可见病例摘要', en: 'Read visible case summary' },
  read_lab_results: { zh: '读取可见检验报告', en: 'Read visible lab results' },
  read_imaging_reports: { zh: '读取影像与检查报告', en: 'Read imaging & exam reports' },
  read_medication_orders: { zh: '读取处方与过敏史', en: 'Read medications & allergies' },
  read_vital_trends: { zh: '读取生命体征与问诊', en: 'Read vitals & consultation' },
  propose_clinician_preference: { zh: '提议医生偏好记忆', en: 'Propose clinician preference' },

  // Discovery, sandbox & playbooks / platform skills
  tool_search: { zh: '按需检索全平台能力目录', en: 'Search platform tool catalog' },
  codemode: { zh: '沙箱并行核查与计算', en: 'Sandboxed parallel query' },
  list_platform_skills: { zh: '浏览平台领域 Skill 目录', en: 'List platform skills' },
  read_platform_skill: { zh: '读取平台领域操作 Skill', en: 'Read platform skill' },
  read_clinical_playbook: { zh: '查阅临床操作指引', en: 'Read clinical playbook' },
  list_agent_capabilities: { zh: '核查当前岗位能力清单', en: 'List role capabilities' },
  dev_reflect_friction: { zh: '记录开发期摩擦反思', en: 'Record dev friction reflection' },

  // Deterministic outpatient clinical macros & batch confirmation
  macro_clinical_briefing: { zh: '执行接诊全景核查宏', en: 'Run clinical briefing macro' },
  macro_consultation_ask: { zh: '向虚拟患者发起问诊', en: 'Ask virtual patient' },
  macro_search_clinical_catalog: { zh: '检索医院诊断/药品/检查目录', en: 'Search clinical catalogs' },
  macro_outpatient_write_preflight: { zh: '核验门诊开立前置条件', en: 'Run outpatient write preflight' },
  macro_safety_completion_audit: { zh: '执行完诊与质控安全审计', en: 'Run safety & completion audit' },
  batch_confirm_clinical_orders: {
    zh: '批量确认高危临床提交',
    en: 'Batch confirm clinical orders',
    phase: 'approval',
  },

  // UI-SDK Park+Signal workspace bridge tools
  ui_get_platform_state: { zh: '识别当前平台空间与页面状态', en: 'Read platform space & view state' },
  ui_open_space: { zh: '跨空间跳转并接力协同视图', en: 'Open platform space & hand off' },
  ui_read_workspace: { zh: '感知当前工作区界面与草稿', en: 'Read workspace UI & draft' },
  ui_navigate_workspace: { zh: '切换工作区栏位与页签', en: 'Navigate workspace tab' },
  ui_stage_form_draft: { zh: '预填当前页面表单草稿', en: 'Stage form draft in workspace' },
  ui_act_workspace: { zh: '执行工作区交互动作', en: 'Act on workspace control' },
  ui_undo_agent_edits: { zh: '撤销助手表单修改', en: 'Undo assistant form edits' },

  // Compute Runtime tools
  compute_list_providers: { zh: '查看计算运行时与信任档位', en: 'List compute providers' },
  compute_list_jobs: { zh: '列举计算作业列表', en: 'List compute jobs' },
  compute_get_job: { zh: '查看计算作业状态与产物', en: 'Inspect compute job' },
  compute_get_logs: { zh: '读取计算作业日志', en: 'Read compute job logs' },
  compute_submit_job: { zh: '提交受控计算作业', en: 'Submit compute job' },
  compute_cancel_job: { zh: '取消运行中计算作业', en: 'Cancel compute job' },

  // Clinical Data Projection tools
  clinical_records_list: { zh: '列举患者纵向病历快照', en: 'List patient record snapshots' },
  clinical_record_get: { zh: '读取患者纵向病历快照', en: 'Inspect patient record snapshot' },
  clinical_record_create_snapshot: { zh: '生成不可变患者病历快照', en: 'Create patient record snapshot' },
  clinical_trajectories_list: { zh: '列举人机协作轨迹', en: 'List collaboration trajectories' },
  clinical_trajectory_get: { zh: '读取协作轨迹与编辑 Diff', en: 'Inspect collaboration trajectory' },

  // Research Radar & Wiki + Data Studio & Automation extensions
  research_radar_feed: { zh: '读取科研雷达今日前沿', en: 'Read Research Radar feed' },
  research_radar_subscriptions: { zh: '管理科研期刊与专题订阅', en: 'Manage Radar subscriptions' },
  research_radar_generate_digest: { zh: '生成医学前沿简报', en: 'Generate research digest' },
  research_wiki_list: { zh: '检索科研知识笔记 Wiki', en: 'Search LLM Wiki pages' },
  research_wiki_get: { zh: '读取科研知识笔记正文', en: 'Read LLM Wiki page' },
  research_wiki_upsert: { zh: '整理更新科研知识笔记', en: 'Update LLM Wiki page' },
  automation_schedule_list: { zh: '列举定时提醒与简报任务', en: 'List automation schedules' },
  automation_schedule_toggle: { zh: '暂停/恢复/删除定时任务', en: 'Toggle automation schedule' },
  automation_inbox_list: { zh: '查看顶栏提醒与简报信箱', en: 'List actor inbox items' },
  automation_inbox_ack: { zh: '标记已读/归档或稍后提醒', en: 'Acknowledge inbox item' },
  data_query_preview: { zh: '执行受控数据集聚合预览', en: 'Preview dataset aggregation' },
  data_list_sources: { zh: '查看数据工作室数据源', en: 'List Data Studio sources' },
  data_get_policy: { zh: '核查工作区数据治理策略', en: 'Inspect workspace data policy' },

  // Presentation / GenUI & Artifacts tools (Slice B)
  load_ui_guidelines: {
    zh: '加载临床可视化规范',
    en: 'Load UI visualization guidelines',
    phase: 'visualizing',
  },
  show_widget: {
    zh: '生成交互画布视图',
    en: 'Render Interactive Canvas',
    phase: 'visualizing',
  },
  show_openui_widget: {
    zh: '生成智能视图',
    en: 'Render Intelligence UI',
    phase: 'visualizing',
  },
  create_artifact: {
    zh: '创建持久化分析产物',
    en: 'Create persisted artifact',
    phase: 'visualizing',
  },
  read_artifact: {
    zh: '读取已有分析产物',
    en: 'Read persisted artifact',
    phase: 'visualizing',
  },
  update_artifact: {
    zh: '迭代更新分析产物版本',
    en: 'Update artifact to new version',
    phase: 'visualizing',
  },

  // Optional exploration modules (Mirage VFS & DuckLake Lakehouse)
  mirage_status: { zh: '查看 Mirage 挂载状态', en: 'Inspect Mirage VFS status' },
  mirage_exec: { zh: '执行 Mirage 只读探索', en: 'Run Mirage read-only shell' },
  lakehouse_status: { zh: '查看 DuckLake 湖仓状态', en: 'Inspect DuckLake status' },
  lakehouse_list_tables: { zh: '列出 DuckLake 宽表与快照', en: 'List DuckLake tables & snapshots' },
  lakehouse_query_table: { zh: '查询 DuckLake 分析宽表', en: 'Query DuckLake table' },

  // Interactive Canvas rich editor tools
  Artifact: {
    zh: '操作协作画布',
    en: 'Manage Canvas',
    phase: 'visualizing',
  },
  ArtifactData: {
    zh: '读写画布结构化数据',
    en: 'Read/write Canvas data',
    phase: 'visualizing',
  },
  ArtifactComments: {
    zh: '处理画布页面批注',
    en: 'Handle Canvas comments',
    phase: 'visualizing',
  },
  oa_list_files: {
    zh: '列出画布文件',
    en: 'List Canvas files',
    phase: 'visualizing',
  },
  oa_read_file: {
    zh: '读取画布文件或模板指南',
    en: 'Read Canvas file or guide',
    phase: 'visualizing',
  },
  oa_write_file: {
    zh: '写入画布文件',
    en: 'Write Canvas file',
    phase: 'visualizing',
  },

  // Agent-native Application Platform (App Builder tools)
  app_list: { zh: '列举临床应用与语义分析模型', en: 'List clinical apps & analytical models' },
  app_read: { zh: '读取临床应用 Manifest 与体检报告', en: 'Read clinical app manifest & health' },
  app_create_draft: { zh: '创建自定义临床应用草稿', en: 'Create custom clinical app draft', phase: 'visualizing' },
  app_upsert_draft: { zh: '更新自定义临床应用草稿', en: 'Update custom clinical app draft', phase: 'visualizing' },
  app_validate_draft: { zh: '执行应用静态体检与影响面分析', en: 'Validate clinical app draft' },
  app_compile_tsx: { zh: 'esbuild 编译 React 19 TSX 沙箱', en: 'Compile React 19 TSX sandbox', phase: 'visualizing' },
  app_run_analytical_query: { zh: '执行受控语义分析查询 (DuckDB/HIS)', en: 'Run semantic analytical query' },
}

const PRESENTATION_TOOL_NAMES = new Set([
  'load_ui_guidelines',
  'show_widget',
  'show_openui_widget',
  'create_artifact',
  'read_artifact',
  'update_artifact',
  'Artifact',
  'ArtifactData',
  'ArtifactComments',
  'oa_list_files',
  'oa_read_file',
  'oa_write_file',
])

let catalogLabelMap: Map<string, BilingualLabel> | null = null

function getCatalogLabelMap(): Map<string, BilingualLabel> {
  if (catalogLabelMap !== null) return catalogLabelMap
  const map = new Map<string, BilingualLabel>()
  for (const op of hisOperationCatalog) {
    const toolName = toAgentHisToolName(op.id)
    const rawSummary = op.summary.trim()
    const concise = rawSummary.length > 36 ? `${rawSummary.slice(0, 35)}…` : rawSummary
    map.set(toolName, {
      zh: concise.length > 0 ? concise : op.id,
      en: concise.length > 0 ? concise : op.id,
      phase: op.risk === 'high-risk-write' ? 'approval' : 'tools',
    })
  }
  catalogLabelMap = map
  return map
}

export function isPresentationToolName(name: string): boolean {
  return PRESENTATION_TOOL_NAMES.has(name)
}

export function formatToolDisplayName(name: string, zh: boolean): string {
  const staticEntry = STATIC_TOOL_LABELS[name]
  if (staticEntry !== undefined) {
    return zh ? staticEntry.zh : staticEntry.en
  }
  const catalogEntry = getCatalogLabelMap().get(name)
  if (catalogEntry !== undefined) {
    return zh ? catalogEntry.zh : catalogEntry.en
  }
  return name
}

export function resolveToolWaitingPhase(name: string): AssistantWaitingPhase {
  const staticEntry = STATIC_TOOL_LABELS[name]
  if (staticEntry?.phase !== undefined) return staticEntry.phase
  const catalogEntry = getCatalogLabelMap().get(name)
  if (catalogEntry?.phase !== undefined) return catalogEntry.phase
  return 'tools'
}

function formatByteSize(bytes: number): string {
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KiB`
  return `${bytes} B`
}

/**
 * Produces a compact, safe one-line argument summary for the tool step header.
 * Never dumps raw multi-kilobyte HTML/content payloads into process rows.
 */
export function summarizeToolArguments(
  toolName: string,
  argumentsJson: string,
  zh: boolean,
): string | null {
  const trimmed = argumentsJson.trim()
  if (trimmed.length === 0 || trimmed === '{}') return null
  try {
    const parsed: unknown = JSON.parse(trimmed)
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null
    const obj = parsed as Record<string, unknown>

    if (
      toolName === 'show_widget'
      || toolName === 'show_openui_widget'
      || toolName === 'create_artifact'
      || toolName === 'update_artifact'
    ) {
      const title = typeof obj.title === 'string' && obj.title.trim().length > 0 ? obj.title.trim() : null
      const kind = toolName === 'show_openui_widget'
        ? (zh ? '智能视图' : 'Intelligence UI')
        : typeof obj.kind === 'string'
          ? obj.kind
          : null
      const bodyStr = typeof obj.html === 'string'
        ? obj.html
        : typeof obj.program === 'string'
          ? obj.program
          : typeof obj.content === 'string'
            ? obj.content
            : null
      const parts: string[] = []
      if (title) parts.push(title)
      if (kind) parts.push(toolName === 'show_openui_widget' ? kind : kind.toUpperCase())
      if (bodyStr !== null) {
        parts.push(formatByteSize(new TextEncoder().encode(bodyStr).byteLength))
      }
      return parts.length > 0 ? parts.join(' · ') : null
    }

    if (toolName === 'load_ui_guidelines' && Array.isArray(obj.modules)) {
      const mods = obj.modules.filter((m): m is string => typeof m === 'string')
      return mods.length > 0 ? mods.join(', ') : null
    }

    for (const key of ['command', 'tableName', 'title', 'query', 'section', 'playbook', 'question', 'artifactId', 'caseId', 'encounterId']) {
      const val = obj[key]
      if (typeof val === 'string' && val.trim().length > 0) {
        const text = val.trim()
        return text.length > 48 ? `${text.slice(0, 47)}…` : text
      }
    }

    const keys = Object.keys(obj)
    if (keys.length === 0) return null
    return zh ? `${keys.length} 项参数` : `${keys.length} params`
  } catch {
    if (isPresentationToolName(toolName) && trimmed.length > 160) {
      return zh
        ? `流式载荷 ${formatByteSize(new TextEncoder().encode(trimmed).byteLength)}`
        : `Streaming payload ${formatByteSize(new TextEncoder().encode(trimmed).byteLength)}`
    }
    return null
  }
}

/**
 * Formats tool arguments safely for expanded detail inspection: redacts/truncates huge
 * HTML/Markdown widget payloads so the WorkProcessBlock never freezes layout.
 */
export function formatToolArgumentsForDetail(
  toolName: string,
  argumentsJson: string,
  zh: boolean,
): string {
  if (!isPresentationToolName(toolName) || argumentsJson.length <= 1_200) {
    return argumentsJson
  }
  try {
    const parsed: unknown = JSON.parse(argumentsJson)
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
      const clone: Record<string, unknown> = { ...(parsed as Record<string, unknown>) }
      for (const bigKey of ['html', 'program', 'content']) {
        const val = clone[bigKey]
        if (typeof val === 'string' && val.length > 320) {
          const bytes = new TextEncoder().encode(val).byteLength
          clone[bigKey] = `${val.slice(0, 240)}\n… (${zh ? '已折叠展示载荷，总计' : 'payload folded, total'} ${formatByteSize(bytes)})`
        }
      }
      return JSON.stringify(clone, null, 2)
    }
  } catch {
    // Fall through to bounded slice
  }
  return `${argumentsJson.slice(0, 400)}\n… (${argumentsJson.length} chars)`
}
