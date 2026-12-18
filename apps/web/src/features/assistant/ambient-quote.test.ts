// @vitest-environment jsdom
import { expect, it, vi } from 'vitest'
import { useActiveEncounterStore } from '../../shell/active-encounter-context.tsx'
import { askAdvice, deferAmbientQuotes, receiveAmbientQuote } from './ambient-quote.ts'

it('首次从建议进入助手对话，加载完毕只发送一次当前版，切换就诊取消等待中的追问', () => {
  const active = { caseId: 'case-1', patientId: 'patient-1', encounterId: 'encounter', patientName: '合成' }
  useActiveEncounterStore.getState().setActiveEncounter(active)
  const advice = {
    ...active, packId: 'pack', packVersion: 'v1', revision: 2,
    recordedAt: '2026-12-15T09:00:00Z', respondent: 'self' as const, sessionId: 'session',
    complaint: { answerId: 'answer', turn: 1, quote: '耳鸣', version: 1 }, evidence: [],
    guidance: { title: '当前判断', explanation: '尚需补问诱因', limitation: '待核验', clause: '1.3' },
  }
  const expand = vi.fn()
  const close = deferAmbientQuotes(expand)
  const accept = vi.fn(() => true)
  try {
    expect(askAdvice(active.caseId, advice)).toBe(true)
    expect(expand).toHaveBeenCalledOnce()
    receiveAmbientQuote(accept, false)()
    expect(accept).not.toHaveBeenCalled()
    receiveAmbientQuote(accept, true)()
    expect(accept).toHaveBeenCalledWith(active.caseId, expect.stringContaining('第 2 版'), true)
    expect(accept).toHaveBeenCalledWith(active.caseId, expect.stringContaining('尚需补问诱因'), true)
    expect(askAdvice(active.caseId, advice)).toBe(true)
    useActiveEncounterStore.getState().setActiveEncounter({ ...active, encounterId: 'other' })
    receiveAmbientQuote(accept, true)()
    expect(accept).toHaveBeenCalledOnce()
  } finally {
    close()
  }
})
