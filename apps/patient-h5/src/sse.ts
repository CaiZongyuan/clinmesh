import * as z from 'zod/mini'
import { taskSchema, type StreamState, type Task } from './task.ts'

const progressEventSchema = z.object({
  phase: z.string(),
})

const previewEventSchema = z.object({
  text: z.string(),
})

const errorEventSchema = z.object({
  code: z.string(),
  message: z.optional(z.string()),
  recoverable: z.optional(z.boolean()),
})

export interface PrevisitSseError {
  code: string
  message?: string | undefined
  recoverable?: boolean | undefined
}

export interface PrevisitSseHandlers {
  onProgress: (phase: StreamState['phase'], label: string) => void
  onPreview: (text: string) => void
  onComplete: (task: Task) => void
  onError: (error: PrevisitSseError) => void
}

const PROGRESS_LABELS: Record<Exclude<StreamState['phase'], 'sending'>, string> = {
  accepted: '已收到，正在理解并整理回复',
  thinking: '正在理解并整理回复',
  tool: '正在整理关键信息…',
  composing: '正在组织回复…',
}

function mapProgress(phase: string): { phase: StreamState['phase']; label: string } {
  if (phase === 'accepted' || phase === 'thinking' || phase === 'tool' || phase === 'composing') {
    return { phase, label: PROGRESS_LABELS[phase] }
  }
  return { phase: 'thinking', label: PROGRESS_LABELS.thinking }
}

function sanitizePreview(raw: string): string | undefined {
  const trimmed = raw.trim()
  if (!trimmed || /^[`[{]/u.test(trimmed)) return undefined
  return trimmed
}

function dispatchBlock(block: string, handlers: PrevisitSseHandlers): boolean {
  let eventName = 'message'
  const dataLines: string[] = []
  for (const line of block.split('\n')) {
    if (!line || line.startsWith(':')) continue
    const sep = line.indexOf(':')
    const field = sep === -1 ? line : line.slice(0, sep)
    let value = sep === -1 ? '' : line.slice(sep + 1)
    if (value.startsWith(' ')) value = value.slice(1)
    if (field === 'event') eventName = value.trim()
    else if (field === 'data') dataLines.push(value)
  }
  if (!dataLines.length) return false
  let parsed: unknown
  try {
    parsed = JSON.parse(dataLines.join('\n'))
  } catch {
    return false
  }
  if (eventName === 'progress') {
    const result = progressEventSchema.safeParse(parsed)
    if (result.success) {
      const mapped = mapProgress(result.data.phase)
      handlers.onProgress(mapped.phase, mapped.label)
    }
    return false
  }
  if (eventName === 'preview') {
    const result = previewEventSchema.safeParse(parsed)
    if (result.success) {
      const safe = sanitizePreview(result.data.text)
      if (safe) handlers.onPreview(safe)
    }
    return false
  }
  if (eventName === 'complete') {
    const task = taskSchema.parse(parsed)
    handlers.onComplete(task)
    return true
  }
  if (eventName === 'error') {
    const result = errorEventSchema.safeParse(parsed)
    handlers.onError(result.success ? result.data : { code: 'PREVISIT_ERROR', recoverable: true })
    return true
  }
  return false
}

export async function readPrevisitSse(
  body: ReadableStream<Uint8Array>,
  signal: AbortSignal,
  handlers: PrevisitSseHandlers,
): Promise<'completed' | 'error' | 'eof'> {
  const reader = body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  let outcome: 'completed' | 'error' | 'eof' = 'eof'
  const wrapped: PrevisitSseHandlers = {
    ...handlers,
    onComplete(task) {
      outcome = 'completed'
      handlers.onComplete(task)
    },
    onError(error) {
      outcome = 'error'
      handlers.onError(error)
    },
  }
  const onAbort = () => {
    void reader.cancel().catch(() => undefined)
  }
  signal.addEventListener('abort', onAbort, { once: true })
  try {
    while (true) {
      signal.throwIfAborted()
      const { value, done } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true }).replace(/\r\n?/g, '\n')
      let boundary = buffer.indexOf('\n\n')
      while (boundary !== -1) {
        const block = buffer.slice(0, boundary)
        buffer = buffer.slice(boundary + 2)
        if (dispatchBlock(block, wrapped)) return outcome
        boundary = buffer.indexOf('\n\n')
      }
    }
    buffer += decoder.decode().replace(/\r\n?/g, '\n')
    const tail = buffer.trim()
    if (tail) dispatchBlock(tail, wrapped)
    return outcome
  } finally {
    signal.removeEventListener('abort', onAbort)
    try {
      reader.releaseLock()
    } catch {
      // 读取器可能已被取消或释放。
    }
  }
}
