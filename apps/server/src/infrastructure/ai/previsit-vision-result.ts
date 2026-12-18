import type { PrevisitRecognitionResult, PrevisitRecognized } from '@clinmesh/contracts/patient-channel'
import type { AssistantMessage } from '@earendil-works/pi-ai'

// Reasoning is never part of the JSON answer. Never accept a truncated or tool-bearing reply.
export function readVisionReply(
  reply: Pick<AssistantMessage, 'stopReason' | 'content'>,
  parse: (raw: string) => PrevisitRecognized | undefined,
): PrevisitRecognitionResult {
  if (reply.stopReason === 'length') return { status: 'unavailable', reason: 'length' }
  if (reply.stopReason !== 'stop') return { status: 'unavailable', reason: 'provider' }
  const parts = reply.content.filter(part => part.type !== 'thinking')
  if (parts.length === 0 || parts.some(part => part.type !== 'text')) return { status: 'unavailable' }
  const text = parts.length === 1
    ? (parts[0]?.type === 'text' ? parts[0].text : '')
    : parts.map(part => (part.type === 'text' ? part.text.trim() : '')).filter(Boolean).join('\n')
  if (text.trim().length === 0) return { status: 'unavailable' }
  return parse(text) ?? { status: 'unavailable' }
}
