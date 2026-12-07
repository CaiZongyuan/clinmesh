import { describe, expect, it } from 'vitest'
import { describeToolPresence } from './clinician-assistant-sidebar.tsx'
import { formatToolDisplayName } from './tool-display-labels.ts'

describe('Assistant tool display labels & presence headlines for optional read-only code execution', () => {
  it('labels codemode as optional read-only code execution without sandbox jargon', () => {
    expect(formatToolDisplayName('codemode', true)).toBe('只读代码执行')
    expect(formatToolDisplayName('codemode', false)).toBe('Read-only code execution')
  })

  it('separates codemode presence headline from tool discovery tools so default-off sessions never show sandbox wording', () => {
    const codemodeZh = describeToolPresence('codemode', true)
    const codemodeEn = describeToolPresence('codemode', false)
    expect(codemodeZh.phase).toBe('compute')
    expect(codemodeZh.headline).toContain('只读')
    expect(codemodeZh.headline).not.toContain('沙箱')
    expect(codemodeEn.headline).toMatch(/read-only/i)

    for (const toolName of ['tool_search', 'read_clinical_playbook', 'list_agent_capabilities']) {
      const zh = describeToolPresence(toolName, true)
      const en = describeToolPresence(toolName, false)
      expect(zh.phase).toBe('compute')
      expect(zh.headline).not.toMatch(/沙箱|codemode|代码执行/i)
      expect(en.headline).not.toMatch(/sandbox|codemode/i)
    }
  })
})
