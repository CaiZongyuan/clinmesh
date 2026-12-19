import { randomUUID } from 'node:crypto'
import {
  previsitRecognitionInputSchema,
  previsitRecognitionResultSchema,
  type PrevisitRecognitionInput,
  type PrevisitRecognitionResult,
} from '@clinmesh/contracts/patient-channel'
import type { PatientChannelSession } from '../../identity/ports.ts'
import type { PrevisitAttachmentBinary, PrevisitVisionPort } from '../ports.ts'
import { PrevisitConflictError } from '../domain/previsit.ts'
import {
  parsePrevisitRecognition,
  type MedicationParseStats,
  type ReportParseStats,
  type VisionRejection,
} from '../domain/previsit-ai.ts'

interface RecognitionContext {
  session: PatientChannelSession
  caseId: string
  attachment: PrevisitAttachmentBinary
  expectedRevision: number
  vision: PrevisitVisionPort
  assertCurrent: () => void
  timeoutMs: number
  signal: AbortSignal
}

// Only the patient send/retry path can bind the approved attachment. No image or URL tool arguments.
export function bindPrevisitRecognitionTool(context: RecognitionContext) {
  async function execute(input: PrevisitRecognitionInput): Promise<PrevisitRecognitionResult> {
    const { session, caseId, attachment, vision, signal, assertCurrent, timeoutMs } = context
    if (!attachment.visionAllowed || input.attachmentId !== attachment.ref.attachmentId
      || input.expectedRevision !== context.expectedRevision) {
      throw new PrevisitConflictError('资料已变化，请重新确认附件')
    }
    assertCurrent()
    if (signal.aborted) return { status: 'unavailable' }
    let rejection: VisionRejection | undefined
    let reportStats: ReportParseStats | undefined
    let medicationStats: MedicationParseStats | undefined
    const taskId = `previsit-vision:${randomUUID()}`
    let result: PrevisitRecognitionResult
    try {
      result = await vision.recognize({
        sessionId: session.sessionId,
        attachment, assertCurrent, signal: AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]),
        parse: raw => parsePrevisitRecognition(
          raw, attachment.ref.kind, reason => { rejection = reason }, stats => { medicationStats = stats },
          stats => { reportStats = stats },
        ),
        usageContext: {
          workspaceId: session.workspaceId, epoch: session.epoch, taskId,
          caseId, stage: 'previsit-vision', trigger: 'manual',
          sources: [{ kind: 'case', id: caseId, relationship: 'trigger' }],
        },
      })
    } catch {
      // Provider errors can contain the image or provider response. Never forward or log either.
      result = { status: 'unavailable', reason: 'provider' }
    }
    assertCurrent()
    if (signal.aborted) return { status: 'unavailable' }
    if (process.env.VITEST === undefined) {
      // Only correlation ID, enums and aggregate counts. Never log the image or model text.
      const metrics = { taskId, kind: attachment.ref.kind, isTrial: session.trial !== undefined, ...medicationStats, ...reportStats }
      if (result.status !== 'recognized') {
        console.warn('[previsit-vision] unavailable', { ...metrics, reason: result.reason ?? rejection ?? 'no-usable-reply' })
      } else if (medicationStats) {
        console.info('[previsit-vision] medication', metrics)
      }
    }
    if (result.status === 'unavailable' && !result.reason && rejection === 'no-readable-items') {
      return { status: 'unavailable', reason: 'no-readable-items' }
    }
    return previsitRecognitionResultSchema.parse(result)
  }

  return {
    name: 'recognize_previsit_attachment',
    inputSchema: previsitRecognitionInputSchema,
    outputSchema: previsitRecognitionResultSchema,
    execute,
  } as const
}
