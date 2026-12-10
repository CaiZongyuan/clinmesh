import { describe, expect, it } from 'vitest'
import { isVoiceSegmentCitable, voiceSegmentSchema, voiceSttServerMessageSchema, voiceTranscriptSchema } from '../src/voice.ts'

const segment = { id: 'segment-1', text: '合成口述', finalized: true }

describe('voice segment provenance', () => {
  it.each([
    { status: 'known', startMs: -1, endMs: 5 },
    { status: 'known', startMs: 1.5, endMs: 5 },
    { status: 'known', startMs: 10, endMs: 5 },
    { status: 'known', startMs: 1, endMs: null },
    { status: 'known', startMs: 1, endMs: 2.5 },
    { status: 'unknown', startMs: 0, endMs: 0 },
  ])('rejects invalid acoustic timing %j', timing => {
    expect(voiceSegmentSchema.safeParse({ ...segment, timing }).success).toBe(false)
  })
  it('requires both upstream finalization and known timing for a citable source', () => {
    const known = voiceSegmentSchema.parse({ ...segment, timing: { status: 'known', startMs: 0, endMs: 80 } })
    expect(isVoiceSegmentCitable(known)).toBe(true)
    expect(isVoiceSegmentCitable({ ...known, finalized: false })).toBe(false)
    expect(isVoiceSegmentCitable({ ...known, timing: { status: 'unknown' } })).toBe(false)
  })
  it('preserves mixed segment states and rejects transcripts that discard them', () => {
    const transcript = {
      text: '定稿尾句', segments: [
        { id: '1', text: '定稿', finalized: true, timing: { status: 'known', startMs: 0, endMs: 80 } },
        { id: '2', text: '尾句', finalized: false, timing: { status: 'unknown' } },
      ],
    }
    expect(voiceTranscriptSchema.parse(transcript)).toEqual(transcript)
    expect(voiceTranscriptSchema.safeParse({ ...transcript, text: '另一个文本' }).success).toBe(false)
    expect(voiceSttServerMessageSchema.safeParse({ type: 'final', text: '普通文本' }).success).toBe(false)
  })
})
