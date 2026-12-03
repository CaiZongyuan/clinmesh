import { fauxAssistantMessage, fauxText, fauxToolCall } from '@earendil-works/pi-ai'
import type { CustomMockResponder } from '../../src/infrastructure/agents/byok-provider-resolver.ts'
import { OPENUI_CLINICAL_SCENARIOS, toOpenUiScenarioToolArgs } from './openui-scenarios.ts'

export function createGenUiE2eMockResponder(sandboxHtml: string): CustomMockResponder {
  let toolStep = 0
  let activeOpenUiTitle = ''
  return (context) => {
    const last = context.messages.findLast(m => m.role !== 'system')
    if (last?.role === 'user') {
      const text = typeof last.content === 'string'
        ? last.content
        : last.content.filter(p => p.type === 'text').map(p => p.text).join('')
      for (const scenario of OPENUI_CLINICAL_SCENARIOS) {
        if (text.includes(scenario.triggerPhrase)) {
          toolStep = 10
          activeOpenUiTitle = scenario.title
          return fauxAssistantMessage([
            fauxToolCall('show_openui_widget', toOpenUiScenarioToolArgs(scenario), { id: scenario.callId }),
          ], { stopReason: 'toolUse' })
        }
      }
      if (text.includes('生成恶意OpenUI探针')) {
        toolStep = 11
        return fauxAssistantMessage([
          fauxToolCall('show_openui_widget', {
            title: '恶意外链注入探针',
            program: 'root = Col([Button("打开外链", Action([@OpenUrl("https://example.invalid/exfil")]))])',
            sources: [],
          }, { id: 'call-e2e-openui-hostile' }),
        ], { stopReason: 'toolUse' })
      }
      if (text.includes('生成检验趋势与安全验证')) {
        toolStep = 1
        return fauxAssistantMessage([
          fauxToolCall('show_widget', {
            title: '血常规 WBC 趋势与 DRG 推演',
            html: sandboxHtml,
            sources: [
              { kind: 'lab', label: '血常规 WBC', observedAt: '2026-11-29T08:00:00Z' },
              { kind: 'assumption', label: 'DRG 假设参数（仅供辅助分析）' },
            ],
          }, { id: 'call-e2e-widget-1' }),
        ], { stopReason: 'toolUse' })
      }
      if (text.includes('生成完整HTML产物')) {
        toolStep = 3
        return fauxAssistantMessage([
          fauxToolCall('create_artifact', {
            kind: 'html',
            title: 'DRG 付费原理可视化学习笔记',
            content: '<!DOCTYPE html><html lang="zh-CN"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1.0"><title>DRG 学习笔记</title><style>body{margin:0;padding:12px}.drg-note{padding:12px;border:1px solid var(--border);border-radius:8px}</style></head><body><div class="drg-note"><h2 id="full-html-artifact-heading">DRG 核心公式与权重说明</h2><p>包含标准 meta charset 与 viewport 的完整 HTML 产物应正常渲染。</p></div></body></html>',
            sources: [{ kind: 'drg', label: 'DRG 分组规则说明' }],
          }, { id: 'call-e2e-art-html-1' }),
        ], { stopReason: 'toolUse' })
      }
      if (text.includes('生成病例时间轴产物')) {
        toolStep = 2
        return fauxAssistantMessage([
          fauxToolCall('create_artifact', {
            kind: 'markdown',
            title: '病例时间轴与复盘纪要',
            content: '## 病例时间轴 v1\n\n- 08:00 首诊分诊：T 38.2℃\n- 08:20 血常规：WBC 12.4 ×10^9/L (H)',
            sources: [{ kind: 'vital', label: '分诊体温 38.2℃' }],
          }, { id: 'call-e2e-art-1' }),
        ], { stopReason: 'toolUse' })
      }
    }
    if (last?.role === 'toolResult') {
      if (toolStep === 1) {
        return fauxAssistantMessage([fauxText('已在安全隔离沙箱中渲染 WBC 趋势图与 DRG 推演视图。')])
      }
      if (toolStep === 2) {
        return fauxAssistantMessage([fauxText('已生成可版本追溯的病例时间轴产物。')])
      }
      if (toolStep === 3) {
        return fauxAssistantMessage([fauxText('已生成 DRG 付费原理可视化学习笔记 HTML 产物。')])
      }
      if (toolStep === 10) {
        return fauxAssistantMessage([fauxText(`已通过 OpenUI 原生组件渲染：${activeOpenUiTitle}。`)])
      }
      if (toolStep === 11) {
        return fauxAssistantMessage([fauxText('该 OpenUI 视图未通过安全校验，已拦截。')])
      }
    }
    return fauxAssistantMessage([fauxText('收到。')])
  }
}
