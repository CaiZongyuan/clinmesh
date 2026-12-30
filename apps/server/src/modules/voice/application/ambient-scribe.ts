import { randomUUID } from 'node:crypto'
import { AmbientRepository } from '../infra/ambient-repository.ts'
import { voiceSegmentSchema, type AmbientBinding, type VoiceSegment } from '@clinmesh/contracts/voice'
import { shanghaiBusinessDate } from '@clinmesh/contracts/scenario'
import {
  ambientSessionSchema,
  ambientViewSchema,
  type AmbientAction,
  type AmbientInput,
  type AmbientManualSegmentInput,
  type AmbientSession,
} from '@clinmesh/contracts/voice'
import { WorkspaceContextError, type ActorContext, type UnitOfWork } from '../../../kernel/index.ts'

export class AmbientError extends Error {
  constructor(readonly code: string, readonly status: 403 | 409 = 409) { super(code) }
}

/** 停录后逐句自动标注，静默这么久才算一轮标完。 */
const SPEAKER_MARK_QUIET_MS = 1_500

function conflict(): never { throw new AmbientError('AMBIENT_SCRIBE_CONFLICT') }
export class AmbientScribeService {
  private readonly grants = new Map<string, { actor: ActorContext; revision: number; file: boolean; close?: () => void; toggle?: (revision: number | null) => void }>()
  private readonly repository: AmbientRepository
  private readonly speakerMarkTimers = new Map<string, NodeJS.Timeout>()
  private readonly segmentListeners = new Set<(payload: { readonly actor: ActorContext; readonly caseId: string }) => void>()
  constructor(private readonly work: UnitOfWork, private readonly responsible: (actor: ActorContext, caseId: string) => boolean) {
    this.repository = new AmbientRepository(work.database.driver)
  }

  onSegmentSaved(listener: (payload: { readonly actor: ActorContext; readonly caseId: string }) => void): () => void {
    this.segmentListeners.add(listener)
    return () => {
      this.segmentListeners.delete(listener)
    }
  }

  private emitSegmentSaved(actor: ActorContext, caseId: string): void {
    for (const listener of this.segmentListeners) {
      try {
        listener({ actor, caseId })
      } catch {
        // Non-blocking downstream listeners never break voice capture.
      }
    }
  }

  /** 说话人决定句段能否作依据，标完后再整理一次；连续标注合并，避免逐句调用模型。 */
  private emitAfterSpeakerMarks(actor: ActorContext, caseId: string): void {
    const key = JSON.stringify([actor.workspaceId, actor.epoch, caseId])
    clearTimeout(this.speakerMarkTimers.get(key))
    this.speakerMarkTimers.set(key, setTimeout(() => {
      this.speakerMarkTimers.delete(key)
      this.emitSegmentSaved(actor, caseId)
    }, SPEAKER_MARK_QUIET_MS).unref())
  }

  private check(actor: ActorContext, caseId: string) {
    if (actor.actorKind !== 'human' || actor.agentGrantId || actor.delegatedSessionId || actor.roleCode !== 'outpatient-doctor'
      || !this.responsible(actor, caseId)) throw new AmbientError('AMBIENT_SCRIBE_FORBIDDEN', 403)
  }

  read(actor: ActorContext, caseId: string) {
    this.check(actor, caseId)
    return this.repository.read(actor, caseId)
  }

  readForEncounterReview(actor: ActorContext, caseId: string) {
    if (actor.roleCode !== 'outpatient-doctor' || !this.responsible(actor, caseId)) {
      throw new AmbientError('AMBIENT_SCRIBE_FORBIDDEN', 403)
    }
    return this.repository.read(actor, caseId)
  }

  bind(actor: ActorContext, binding: AmbientBinding, close: () => void, file = false) {
    const { caseId, sessionId, revision } = binding
    this.check(actor, caseId)
    this.work.workspaces.assertActive(actor, actor.scenarioRunId)
    const current = this.repository.latest(actor, caseId)
    const grant = this.grants.get(sessionId)
    if (current?.status === 'declined') throw new AmbientError('AMBIENT_SCRIBE_DECLINED')
    if (!grant || grant.file !== file || grant.close || grant.actor.actorId !== actor.actorId || grant.actor.practitionerRoleId !== actor.practitionerRoleId
      || grant.revision !== revision || current?.sessionId !== sessionId || current.status !== 'recording') conflict()
    const streamId = randomUUID()
    const scope = [actor.workspaceId, actor.epoch, sessionId]
    let bytes = 0
    const lanes: { start: number; end?: number }[] = []
    grant.close = close
    let awaitingBoundary: number | null = null
    grant.toggle = next => {
      const last = lanes.at(-1)
      if (last && last.end === undefined) last.end = bytes
      awaitingBoundary = next
    }
    const valid = () => {
      if (this.grants.get(sessionId) !== grant) return false
      try {
        this.work.workspaces.assertActive(actor, actor.scenarioRunId)
        return this.responsible(actor, caseId)
      } catch (error) {
        if (error instanceof WorkspaceContextError) return false
        throw error
      }
    }
    return {
      browser: binding.browser === true,
      valid,
      release: () => { if (this.grants.get(sessionId) === grant) this.grants.delete(sessionId) },
      audio: (size: number) => { bytes += size },
      boundary: (confirmed: number) => {
        if (confirmed !== awaitingBoundary) return
        awaitingBoundary = null
        lanes.push({ start: bytes })
      },
      save: (segments: VoiceSegment[]) => {
        let finalizedAny = false
        for (const value of segments) {
          const { finalized, timing } = voiceSegmentSchema.parse(value)
          const known = timing.status === 'known'
          // 16 kHz mono PCM16: 32 bytes/ms. Never infer missing provider timestamps.
          const exam = finalized && known && timing.endMs > timing.startMs && lanes.some(lane =>
            timing.startMs * 32 >= lane.start && timing.endMs * 32 <= (lane.end ?? bytes))
          this.repository.saveSegment(scope, streamId, value, exam, this.work.businessClock.now(actor))
          if (finalized) finalizedAny = true
        }
        if (finalizedAny) this.emitSegmentSaved(actor, caseId)
      },
    }
  }

  control(actor: ActorContext, action: AmbientAction, input: AmbientInput, idempotencyKey: string) {
    let changed = false
    let remarked = false
    const result = this.work.commands.execute({
      context: actor, operation: `voice.ambient-scribe.${action}`, idempotencyKey, expectedVersions: {}, input,
      dataSchema: ambientSessionSchema, authorize: () => this.check(actor, input.caseId),
    }, () => {
      const { caseId } = input
      const old = this.repository.latest(actor, caseId)
      if (old?.status === 'declined' && action !== 'withdraw-decline' && action !== 'speaker' && action !== 'decline') {
        throw new AmbientError('AMBIENT_SCRIBE_DECLINED')
      }
      if (action !== 'decline' && (old?.revision ?? 0) !== input.revision) conflict()
      const now = this.work.businessClock.tryNow(actor) ?? conflict()
      const at = new Date(now).toISOString()
      const create = !old || (old.status === 'ended' && action !== 'speaker')
      const session: AmbientSession = create ? {
        sessionId: randomUUID(), caseId, businessDate: shanghaiBusinessDate(at), status: 'pending',
        pauseCount: 0, declinedAt: null, examActive: false, revision: 0,
      } : old
      const { status, sessionId } = session
      switch (action) {
        case 'start':
          if (status !== 'pending' && status !== 'recording') conflict()
          session.status = 'recording'
          session.examActive = false
          break
        case 'pause':
          if (status !== 'recording') conflict()
          session.status = 'paused'
          session.pauseCount++
          break
        case 'resume':
          if (status !== 'paused') conflict()
          session.status = 'recording'
          break
        case 'decline':
          session.status = 'declined'
          session.declinedAt = at
          break
        case 'withdraw-decline':
          if (status !== 'declined') conflict()
          session.status = 'pending'
          break
        case 'end':
          if (create) conflict()
          session.status = 'ended'
          break
        case 'exam-lane.toggle':
          if (status !== 'recording' || !('active' in input)) conflict()
          session.examActive = input.active
          break
        case 'speaker': {
          if (!('speaker' in input)) conflict()
          const segment = this.repository.read(actor, caseId).segments
            .find(item => item.sessionId === input.sessionId && item.seq === input.seq)
          if (!this.repository.markSpeaker(actor, input)) conflict()
          remarked = segment?.finalized === true && segment.speaker !== input.speaker
          break
        }
      }
      if (session.status !== 'recording') session.examActive = false
      session.revision = (old?.revision ?? 0) + 1
      this.repository.save(actor, session, at)
      changed = true
      return { data: session, effects: [{ kind: create ? 'created' : 'updated', reference: `AmbientScribeSession/${sessionId}`, versionId: String(session.revision) }] }
    })
    if (remarked) this.emitAfterSpeakerMarks(actor, input.caseId)
    if (changed && action !== 'speaker') {
      const { sessionId, revision, examActive } = result.data
      const grant = this.grants.get(sessionId)
      if (action === 'exam-lane.toggle') grant?.toggle?.(examActive ? revision : null)
      else {
        this.grants.delete(sessionId)
        grant?.close?.()
        if (action === 'start' || action === 'resume') this.grants.set(sessionId, { actor, revision, file: action === 'start' && 'fileConsent' in input && input.fileConsent === true })
      }
    }
    return result
  }

  recordManualSegment(actor: ActorContext, input: AmbientManualSegmentInput, idempotencyKey: string) {
    return this.work.commands.execute({
      context: actor,
      operation: 'voice.ambient-scribe.manual-segment',
      idempotencyKey,
      expectedVersions: {},
      input,
      dataSchema: ambientViewSchema,
      authorize: () => this.check(actor, input.caseId),
    }, transaction => {
      const { caseId, speaker, text } = input
      const examLane = speaker === 'doctor' && input.examLane === true
      const now = this.work.businessClock.tryNow(actor) ?? conflict()
      const at = new Date(now).toISOString()
      const existing = this.repository.latest(actor, caseId)
      const session: AmbientSession = existing && existing.status !== 'ended'
        ? existing
        : {
            sessionId: randomUUID(),
            caseId,
            businessDate: shanghaiBusinessDate(at),
            status: 'pending',
            pauseCount: 0,
            declinedAt: null,
            examActive: false,
            revision: (existing?.revision ?? 0) + 1,
          }
      if (!existing || existing.sessionId !== session.sessionId) {
        this.repository.save(actor, session, at)
      }
      const segmentId = randomUUID()
      this.repository.saveManualSegment([actor.workspaceId, actor.epoch, session.sessionId], segmentId, speaker, text, examLane, now)
      transaction.onCommit(() => {
        this.emitSegmentSaved(actor, caseId)
      })
      return {
        data: this.repository.read(actor, caseId),
        effects: [{ kind: 'created' as const, reference: `AmbientScribeSegment/${segmentId}`, versionId: '1' }],
      }
    })
  }
}
