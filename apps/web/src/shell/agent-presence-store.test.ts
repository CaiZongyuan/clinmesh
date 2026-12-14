// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AGENT_PRESENCE_SCAN_DURATION_MS, useAgentPresenceStore } from './agent-presence-store.ts'

describe('useAgentPresenceStore scan sweep lifecycle', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    useAgentPresenceStore.getState().clearPresence()
  })

  afterEach(() => {
    useAgentPresenceStore.getState().clearPresence()
    vi.useRealTimers()
  })

  it('lets an in-flight UI scan finish even when a subsequent non-scanning UI edit starts', () => {
    const store = useAgentPresenceStore.getState()
    store.beginUiAction({
      category: 'perceive',
      headline: '正在感知当前工作区界面与人工编辑状态',
      scan: true,
    })

    expect(useAgentPresenceStore.getState().scanning).toBe(true)
    const initialSeq = useAgentPresenceStore.getState().scanSequence

    vi.advanceTimersByTime(500)

    // Subsequent form draft edit must not cut off the in-flight perception scan mid-screen.
    store.beginUiAction({
      category: 'draft',
      headline: '正在预填「主诉」',
      targetRect: { top: 120, left: 200, width: 320, height: 48 },
    })

    expect(useAgentPresenceStore.getState().scanning).toBe(true)
    expect(useAgentPresenceStore.getState().scanSequence).toBe(initialSeq)

    // Still sweeping right before the full sweep completes.
    vi.advanceTimersByTime(AGENT_PRESENCE_SCAN_DURATION_MS - 550)
    expect(useAgentPresenceStore.getState().scanning).toBe(true)

    // Completes cleanly once the full scan sweep finishes.
    vi.advanceTimersByTime(100)
    expect(useAgentPresenceStore.getState().scanning).toBe(false)
  })

  it('completes a full session scan without jitter and replays on a later scanning tool', () => {
    const store = useAgentPresenceStore.getState()

    store.syncSessionPresence({
      active: true,
      phase: 'perceive',
      headline: '正在读取当前病例临床资料',
      sublabel: 'doctor_case_get',
      scanning: true,
    })
    const firstSeq = useAgentPresenceStore.getState().scanSequence
    expect(useAgentPresenceStore.getState().scanning).toBe(true)

    // Repeated SSE renders for the same tool must not restart or jitter the active sweep.
    vi.advanceTimersByTime(250)
    store.syncSessionPresence({
      active: true,
      phase: 'perceive',
      headline: '正在读取当前病例临床资料',
      sublabel: 'doctor_case_get',
      scanning: true,
    })
    expect(useAgentPresenceStore.getState().scanSequence).toBe(firstSeq)

    // Transitioning to thinking/compute while the first sweep is mid-flight preserves the sweep.
    vi.advanceTimersByTime(250)
    store.syncSessionPresence({
      active: true,
      phase: 'compute',
      headline: '临床助手正在分析当前病例并规划执行步骤',
      scanning: false,
    })
    expect(useAgentPresenceStore.getState().scanning).toBe(true)

    // After the full sweep duration elapses, scanning resets so future scans can replay.
    vi.advanceTimersByTime(AGENT_PRESENCE_SCAN_DURATION_MS - 450)
    expect(useAgentPresenceStore.getState().scanning).toBe(false)

    // A later verify/audit tool triggers a fresh full sweep.
    store.syncSessionPresence({
      active: true,
      phase: 'verify',
      headline: '正在执行临床安全与完诊质控核验',
      sublabel: 'macro_safety_completion_audit',
      scanning: true,
    })
    expect(useAgentPresenceStore.getState().scanning).toBe(true)
    expect(useAgentPresenceStore.getState().scanSequence).toBe(firstSeq + 1)
  })

  it('cancels scanning immediately when the session stops cleanly', () => {
    const store = useAgentPresenceStore.getState()
    store.syncSessionPresence({
      active: true,
      phase: 'perceive',
      headline: '正在读取当前病例临床资料',
      sublabel: 'doctor_case_get',
      scanning: true,
    })
    expect(useAgentPresenceStore.getState().scanning).toBe(true)

    store.syncSessionPresence({
      active: false,
      phase: 'idle',
      headline: '',
    })
    expect(useAgentPresenceStore.getState().active).toBe(false)
    expect(useAgentPresenceStore.getState().scanning).toBe(false)
  })
})
