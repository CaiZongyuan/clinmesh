// @vitest-environment jsdom
import { act, render, screen, waitFor } from '@testing-library/react'
import { expect, it, vi } from 'vitest'
import { quoteAmbientSegment } from '../features/assistant/ambient-quote.ts'
import { useActiveEncounterStore } from './active-encounter-context.tsx'
import { registerRoleWorkspaceDomHooks, stubEmptyDoctorWorkspace } from './role-workspaces.fixture.ts'
import { WebApp } from './web-app.tsx'

registerRoleWorkspaceDomHooks()
const segment = { sessionId: 'session', streamId: 'stream', seq: 2, id: 'seg', finalized: true, speaker: null,
  examLane: true, text: '心律齐', timing: { status: 'known' as const, startMs: 100, endMs: 350 } }
function selectCase(caseId: string) {
  useActiveEncounterStore.getState().setActiveEncounter({ caseId, encounterId: 'enc-' + caseId, patientId: 'patient-' + caseId, patientName: '合成患者' })
}

it.each([false, true])('首次引用唤起助手且仅投递到原诊次，加载期间切走再返回=%s', async switched => {
  stubEmptyDoctorWorkspace()
  const request = fetch
  let release!: () => void
  const sessions = new Promise<void>(resolve => { release = resolve })
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    if (String(input).includes('/api/agents/sessions')) {
      await sessions
      return Response.json({ sessions: [] })
    }
    return request(input, init)
  }))
  render(<WebApp />)
  await screen.findAllByText('当前没有在诊病例', {}, { timeout: 5000 })
  act(() => selectCase('a'))
  expect(screen.queryByRole('textbox', { name: '向临床助手提问' })).toBeNull()
  act(() => {
    expect(quoteAmbientSegment('b', segment)).toBe(false)
    expect(quoteAmbientSegment('a', segment)).toBe(true)
  })
  const composer = await screen.findByRole<HTMLTextAreaElement>('textbox', { name: '向临床助手提问' })
  expect(composer.value).toBe('')
  if (switched) {
    act(() => {
      selectCase('b')
      selectCase('a')
    })
  }
  act(() => { expect(quoteAmbientSegment('a', { ...segment, text: '新引用' })).toBe(true) })
  expect(composer.value).toBe('')
  release()
  if (switched) {
    await waitFor(() => expect(composer.value).toContain('新引用'))
    expect(composer.value).not.toContain('心律齐')
    return
  }
  await waitFor(() => expect(composer.value.match(/心律齐/g)).toHaveLength(1))
  expect(composer.value).toContain('ambientSource')
  expect(composer.value.indexOf('新引用')).toBeGreaterThan(composer.value.indexOf('心律齐'))
  act(() => selectCase('b'))
  expect(screen.getByRole('textbox', { name: '向临床助手提问' })).toHaveProperty('value', '')
}, 15000)
