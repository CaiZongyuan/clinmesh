import { it, expect, vi } from 'vitest'
import { pauseRecording } from './privacy-pause.ts'

it('stops immediately, waits for a concurrent speaker or lane receipt and pauses its revision', async () => {
  let complete!: (value: { sessionId: string; revision: number; status: string }) => void
  const pending = new Promise<{ sessionId: string; revision: number; status: string }>(resolve => { complete = resolve })
  const stop = vi.fn()
  const pause = vi.fn()
  const session = { sessionId:'s',revision:1,status:'recording' }
  const done = pauseRecording(stop, session, pending, pause, vi.fn())
  expect(stop).toHaveBeenCalledOnce()
  expect(pause).not.toHaveBeenCalled()
  complete({...session,revision:2})
  await done
  expect(pause).toHaveBeenCalledExactlyOnceWith(2)
})

it('never retries a conflicting pause against a replacement session', async () => {
  const session = { sessionId:'s',revision:1,status:'recording' }
  const pause = vi.fn().mockRejectedValue({code:'AMBIENT_SCRIBE_CONFLICT'})
  const read = vi.fn().mockResolvedValue({...session,sessionId:'new',revision:2})
  await pauseRecording(vi.fn(), session, undefined, pause, read)
  expect(read).toHaveBeenCalledOnce()
  expect(pause).toHaveBeenCalledExactlyOnceWith(1)
})
