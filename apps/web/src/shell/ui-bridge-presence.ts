import type { AgentActivityEventCategory } from '@clinmesh/contracts/agent-capabilities'
import { useAgentPresenceStore, type AgentPresenceRect } from './agent-presence-store.ts'

export function readElementRect(el: HTMLElement | null | undefined): AgentPresenceRect | null {
  if (!el || typeof el.getBoundingClientRect !== 'function') return null
  const r = el.getBoundingClientRect()
  if (r.width <= 0 || r.height <= 0) return null
  return { left: r.left, top: r.top, width: r.width, height: r.height }
}

function shouldDelayVisualBeat(): boolean {
  if (typeof window === 'undefined') return false
  if (useAgentPresenceStore.getState().effectsPaused) return false
  try {
    if (typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
      return false
    }
  } catch {
    // Ignore jsdom matchMedia quirks
  }
  const mainRect = document.querySelector('main')?.getBoundingClientRect()
  return Boolean(mainRect && mainRect.width > 0 && mainRect.height > 0)
}

export function waitVisualBeat(ms: number): Promise<void> {
  if (!shouldDelayVisualBeat()) return Promise.resolve()
  return new Promise(resolve => {
    window.setTimeout(resolve, ms)
  })
}

export function clearAgentDraftMarks(): void {
  if (typeof document === 'undefined') return
  for (const el of document.querySelectorAll('[data-agent-draft="true"]')) {
    el.removeAttribute('data-agent-draft')
  }
}

export function describeToolPresence(toolName: string, zh: boolean): {
  phase: AgentActivityEventCategory
  headline: string
  sectionHint?: string
  scanning?: boolean
} {
  if (toolName === 'ui_get_platform_state') {
    return {
      phase: 'perceive',
      headline: zh ? '正在识别当前平台空间与页面状态' : 'Reading platform space state',
      scanning: true,
    }
  }
  if (toolName === 'ui_open_space') {
    return {
      phase: 'navigate',
      headline: zh ? '正在跨空间跳转并接力协同视图' : 'Opening target platform space',
    }
  }
  if (toolName === 'macro_consultation_ask' || toolName.includes('consultation')) {
    return {
      phase: 'draft',
      headline: zh ? '正在向患者发起补充问诊' : 'Asking patient follow-up question',
      sectionHint: '问诊记录',
    }
  }
  if (toolName === 'batch_confirm_clinical_orders') {
    return {
      phase: 'approval',
      headline: zh ? '正在整理批量临床确认清单' : 'Preparing batch clinical confirmation',
    }
  }
  if (toolName === 'macro_search_clinical_catalog') {
    return {
      phase: 'compute',
      headline: zh ? '正在并行检索临床目录项目' : 'Searching clinical service catalog',
    }
  }
  if (toolName === 'ui_read_workspace') {
    return { phase: 'perceive', headline: zh ? '正在扫描当前工作区控件与表单' : 'Scanning workspace controls', scanning: true }
  }
  if (toolName === 'ui_navigate_workspace') {
    return { phase: 'navigate', headline: zh ? '正在切换工作区栏位' : 'Switching workspace tab' }
  }
  if (toolName === 'ui_stage_form_draft') {
    return { phase: 'draft', headline: zh ? '正在实时预填页面表单草稿' : 'Staging live form draft' }
  }
  if (toolName === 'ui_act_workspace') {
    return { phase: 'navigate', headline: zh ? '正在协同操作工作台控件' : 'Operating workspace control' }
  }
  if (toolName === 'ui_undo_agent_edits') {
    return { phase: 'revert', headline: zh ? '正在撤销助手填写内容' : 'Reverting assistant edits' }
  }
  if (toolName.startsWith('data_') || toolName === 'explorer_generate_view' || toolName === 'virtual_patient_draft') {
    return {
      phase: toolName === 'explorer_generate_view' ? 'navigate' : 'perceive',
      headline: zh ? '正在检索与分析数据工作室资产' : 'Inspecting Data Studio assets',
      scanning: true,
    }
  }
  if (toolName.startsWith('research_') || toolName.startsWith('retrieval_')) {
    return {
      phase: toolName.includes('verify') ? 'verify' : 'perceive',
      headline: zh ? '正在检索临床科研文献与课题证据' : 'Querying Research Studio & literature',
      scanning: true,
    }
  }
  if (toolName.startsWith('compute_')) {
    return {
      phase: 'compute',
      headline: zh ? '正在调度与查看计算运行时作业' : 'Orchestrating compute runtime jobs',
    }
  }
  if (toolName.startsWith('clinical_')) {
    return {
      phase: 'perceive',
      headline: zh ? '正在读取临床数据快照与协作轨迹' : 'Reading clinical snapshots & trajectories',
      scanning: true,
    }
  }
  if (toolName.startsWith('app_')) {
    return {
      phase: toolName.includes('validate') || toolName.includes('compile') ? 'verify' : 'draft',
      headline: zh ? '正在构建与校验自定义临床应用' : 'Building & validating clinical app',
    }
  }
  if (toolName.startsWith('automation_')) {
    return {
      phase: 'compute',
      headline: zh ? '正在管理定时提醒与简报信箱' : 'Managing schedules & actor inbox',
    }
  }
  if (toolName.includes('clinical_document')) {
    return {
      phase: toolName.includes('preview') ? 'verify' : toolName.endsWith('_sign') ? 'approval' : 'draft',
      headline: toolName.includes('preview')
        ? (zh ? '正在执行病历签署预检' : 'Running sign preview')
        : toolName.endsWith('_sign')
          ? (zh ? '准备签署病历（等待医生确认）' : 'Awaiting clinician signature')
          : (zh ? '正在起草结构化病历' : 'Drafting structured medical record'),
      sectionHint: '病历记录',
    }
  }
  if (toolName.includes('diagnosis')) {
    return {
      phase: toolName.includes('confirm') ? 'approval' : 'draft',
      headline: toolName.includes('confirm')
        ? (zh ? '准备确认临床诊断（等待医生确认）' : 'Awaiting diagnosis confirmation')
        : (zh ? '正在起草临床诊断' : 'Drafting clinical diagnosis'),
      sectionHint: '诊断',
    }
  }
  if (toolName.includes('prescription') || toolName.includes('medication')) {
    return {
      phase: toolName.includes('issue') || toolName.includes('confirm') ? 'approval' : 'draft',
      headline: toolName.includes('issue') || toolName.includes('confirm')
        ? (zh ? '准备签发处方/用药结论（等待医生确认）' : 'Awaiting prescription approval')
        : (zh ? '正在起草用药与处方方案' : 'Drafting prescription'),
      sectionHint: '处方',
    }
  }
  if (toolName.includes('laboratory') || toolName.includes('imaging') || toolName.includes('pathology') || toolName.includes('examination')) {
    return {
      phase: toolName.includes('read') || toolName.includes('get') ? 'perceive' : 'draft',
      headline: toolName.includes('read') || toolName.includes('get')
        ? (zh ? '正在核对检验检查报告' : 'Reviewing lab & imaging reports')
        : (zh ? '正在起草检验检查申请' : 'Drafting investigation request'),
      sectionHint: '检验检查',
      scanning: toolName.includes('read') || toolName.includes('get'),
    }
  }
  if (toolName.includes('audit') || toolName.includes('preview') || toolName.includes('quality')) {
    return { phase: 'verify', headline: zh ? '正在执行临床安全与完诊质控核验' : 'Running clinical safety audit', scanning: true }
  }
  if (
    toolName === 'codemode'
    || toolName === 'tool_search'
    || toolName === 'read_clinical_playbook'
    || toolName === 'list_platform_skills'
    || toolName === 'read_platform_skill'
    || toolName === 'list_agent_capabilities'
  ) {
    return { phase: 'compute', headline: zh ? '正在检索平台工具与执行规范' : 'Discovering platform tools & skills' }
  }
  return { phase: 'perceive', headline: zh ? '正在读取当前工作区资料' : 'Reading visible workspace context', scanning: true }
}
