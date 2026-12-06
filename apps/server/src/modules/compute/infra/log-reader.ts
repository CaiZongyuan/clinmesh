import { existsSync } from 'node:fs'
import { appendFile, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import {
  computeJobLogBatchSchema,
  type ComputeJobLogBatch,
  type ComputeJobLogLine,
  type ComputeLogStream,
} from '@clinmesh/contracts/compute-job'
import { z } from 'zod'

export const COMBINED_LOG_FILENAME = 'logs.jsonl'

const logRecordLineSchema = z.object({
  stream: z.enum(['stdout', 'stderr']),
  text: z.string(),
  timestamp: z.string().optional(),
})

export interface LogRecordLine {
  readonly stream: 'stdout' | 'stderr'
  readonly text: string
  readonly timestamp: string
}

export function combinedLogPath(workDir: string): string {
  return join(workDir, COMBINED_LOG_FILENAME)
}

/**
 * Appends structured stdout/stderr lines into `logs.jsonl` AND raw `stdout.log`/`stderr.log`
 * so streaming cursor reads stay chronological and line-indexed across restarts.
 */
export async function appendComputeLogChunk(input: {
  readonly workDir: string
  readonly stdoutPath: string
  readonly stderrPath: string
  readonly stream: 'stdout' | 'stderr'
  readonly chunk: string
  readonly timestamp?: string
}): Promise<void> {
  if (input.chunk.length === 0) return
  const rawPath = input.stream === 'stdout' ? input.stdoutPath : input.stderrPath
  const ts = input.timestamp ?? new Date().toISOString()

  const normalized = input.chunk.replace(/\r\n/g, '\n')
  const parts = normalized.split('\n')
  // Drop a single trailing empty element produced by a trailing newline
  if (parts.length > 1 && parts[parts.length - 1] === '') {
    parts.pop()
  }

  const jsonlPayload = parts
    .map(text => JSON.stringify({ stream: input.stream, text, timestamp: ts } satisfies LogRecordLine))
    .join('\n')

  await Promise.all([
    appendFile(rawPath, input.chunk, 'utf8'),
    jsonlPayload.length > 0
      ? appendFile(combinedLogPath(input.workDir), `${jsonlPayload}\n`, 'utf8')
      : Promise.resolve(),
  ])
}

async function readFallbackRawLines(
  filePath: string | undefined,
  stream: 'stdout' | 'stderr',
): Promise<LogRecordLine[]> {
  if (filePath === undefined || !existsSync(filePath)) return []
  const raw = await readFile(filePath, 'utf8')
  if (raw.length === 0) return []
  const parts = raw.replace(/\r\n/g, '\n').split('\n')
  if (parts.length > 1 && parts[parts.length - 1] === '') parts.pop()
  return parts.map(text => ({
    stream,
    text,
    timestamp: new Date(0).toISOString(),
  }))
}

export async function readComputeJobLogs(input: {
  readonly jobId: string
  readonly attemptNumber?: number
  readonly workDir: string
  readonly stdoutPath?: string
  readonly stderrPath?: string
  readonly cursor?: number
  readonly limit?: number
  readonly stream?: ComputeLogStream
}): Promise<ComputeJobLogBatch> {
  const cursor = Math.max(0, Math.floor(input.cursor ?? 0))
  const limit = Math.min(1_000, Math.max(1, Math.floor(input.limit ?? 200)))
  const stream: ComputeLogStream = input.stream ?? 'combined'

  const jsonlFile = combinedLogPath(input.workDir)
  let allRecords: LogRecordLine[] = []

  if (existsSync(jsonlFile)) {
    const raw = await readFile(jsonlFile, 'utf8')
    for (const line of raw.split(/\r?\n/)) {
      if (line.trim().length === 0) continue
      try {
        const parsed = logRecordLineSchema.safeParse(JSON.parse(line))
        if (parsed.success) {
          allRecords.push({
            stream: parsed.data.stream,
            text: parsed.data.text,
            timestamp: parsed.data.timestamp ?? new Date(0).toISOString(),
          })
        }
      } catch {
        // Ignore partial trailing line written concurrently
      }
    }
  } else {
    const [stdoutLines, stderrLines] = await Promise.all([
      readFallbackRawLines(input.stdoutPath, 'stdout'),
      readFallbackRawLines(input.stderrPath, 'stderr'),
    ])
    allRecords = [...stdoutLines, ...stderrLines]
  }

  const filtered = stream === 'combined'
    ? allRecords
    : allRecords.filter(entry => entry.stream === stream)

  const sliced = filtered.slice(cursor, cursor + limit)
  const lines: ComputeJobLogLine[] = sliced.map((entry, idx) => ({
    offset: cursor + idx,
    stream: entry.stream,
    text: entry.text,
    timestamp: entry.timestamp,
  }))
  const nextCursor = cursor + lines.length
  const hasMore = nextCursor < filtered.length

  return computeJobLogBatchSchema.parse({
    jobId: input.jobId,
    ...(input.attemptNumber !== undefined ? { attemptNumber: input.attemptNumber } : {}),
    stream,
    cursor,
    nextCursor,
    hasMore,
    lines,
  })
}
