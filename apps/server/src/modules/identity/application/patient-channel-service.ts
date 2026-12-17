import { createHash, randomBytes, randomUUID } from 'node:crypto'
import {
  PREVISIT_TRIAL_MAX_SLOTS,
  patientSessionSchema,
  previsitTrialIssueResponseSchema,
  resolvePrevisitTrialProfile,
  type PatientChannelScope,
  type PatientChannelScopeKind,
  type PrevisitTrialIssueResponse,
  type PrevisitTrialProfileId,
} from '@clinmesh/contracts/patient-channel'
import { issueEntryDataSchema } from '@clinmesh/contracts/patient-channel-issue'
import type { ActorContext, UnitOfWork } from '../../../kernel/index.ts'
import { IdentityError } from '../domain/accounts.ts'
import { PatientChannelRepository } from '../infra/patient-channel-repository.ts'
import {
  createPatientChannelAuditActor,
  type PatientChannelExchangeResult,
  type PatientChannelPort,
  type PatientChannelResolver,
  type PatientChannelSession,
  type PatientChannelTarget,
} from '../ports.ts'

const sha256Hex = (value: string): string => createHash('sha256').update(value).digest('hex')
const randomCredential = (): string => randomBytes(32).toString('base64url')
const TRIAL_WORKSPACE_ID = 'workspace-demo'

function trialCookieName(slotNumber: number): string {
  return `cm_patient_t_${slotNumber}`
}

function formatShanghaiDate(date: Date): string {
  return new Date(date.getTime() + 8 * 3_600_000).toISOString().slice(0, 10)
}

function readCookieFromHeader(cookieHeader: string, name: string): string {
  if (!cookieHeader) return ''
  for (const part of cookieHeader.split(';')) {
    const trimmed = part.trim()
    const separator = trimmed.indexOf('=')
    if (separator <= 0 || trimmed.slice(0, separator).trim() !== name) continue
    const rawValue = trimmed.slice(separator + 1).trim()
    try {
      return decodeURIComponent(rawValue)
    } catch {
      return rawValue
    }
  }
  return ''
}

interface TrialSessionRecord {
  readonly sequence: number
  readonly slotNumber: number
  readonly workspaceId: string
  readonly epoch: string
  readonly scenarioRunId: string
  readonly sessionId: string
  readonly patientId: string
  readonly scopeId: string
  readonly departmentId: string
  readonly departmentNameZh: string
  readonly departmentNameEn: string
  readonly profile: PrevisitTrialProfileId
  readonly visitDate: string
  readonly expiresAt: string
  readonly entryHash: string
  cookieHash?: string | undefined
  exchangedAt?: string | undefined
  writeCount: number
}

function isDeceased(patient: Record<string, unknown>): boolean {
  return patient.deceasedBoolean === true || Boolean(patient.deceasedDateTime)
}

function invalid(): never {
  throw new IdentityError('PATIENT_CHANNEL_ENTRY_INVALID', '患者入口无效或已过期')
}

function denied(): never {
  throw new IdentityError('PATIENT_CHANNEL_SCOPE_DENIED', '无权处理该事项')
}

function limited(): never {
  throw new IdentityError('PATIENT_CHANNEL_RATE_LIMITED', '请求过于频繁或已达到会话上限')
}

export interface PatientChannelServiceOptions {
  readonly unit: UnitOfWork
  readonly publicOrigin?: string | undefined
  readonly now?: () => Date
  readonly trialEntryEnabled?: boolean | undefined
  readonly virtualTimeForEpoch?: (scope: {
    readonly workspaceId: string
    readonly epoch: string
    readonly scenarioRunId: string
  }) => string | undefined
}

export class PatientChannelService implements PatientChannelPort {
  readonly #resolvers = new Map<PatientChannelScopeKind, PatientChannelResolver>()
  readonly #repository: PatientChannelRepository
  readonly #unit: UnitOfWork
  readonly #publicOrigin: string | undefined
  readonly #now: () => Date
  readonly #trialEntryEnabled: boolean
  readonly #virtualTimeForEpoch: PatientChannelServiceOptions['virtualTimeForEpoch']
  readonly #rates = new Map<string, number>()
  readonly #trials = new Map<string, TrialSessionRecord>()
  readonly #trialEvictionListeners = new Set<(sessionId: string) => void>()
  #minute = 0
  #nextTrialSequence = 0

  constructor(options: PatientChannelServiceOptions) {
    this.#unit = options.unit
    this.#publicOrigin = options.publicOrigin
    this.#now = options.now ?? (() => new Date())
    this.#trialEntryEnabled = options.trialEntryEnabled === true
    this.#virtualTimeForEpoch = options.virtualTimeForEpoch
    this.#repository = new PatientChannelRepository(options.unit.database)
  }

  #limit(key: string, maximum: number): void {
    const minute = Math.floor(this.#now().getTime() / 60_000)
    if (minute !== this.#minute) {
      this.#rates.clear()
      this.#minute = minute
    }
    const count = this.#rates.get(key) ?? 0
    if (count >= maximum || (count === 0 && this.#rates.size >= 50_000)) {
      limited()
    }
    this.#rates.set(key, count + 1)
  }

  registerResolver(kind: PatientChannelScopeKind, resolve: PatientChannelResolver): void {
    if (this.#resolvers.has(kind)) {
      throw new Error(`Duplicate patient channel resolver: ${kind}`)
    }
    this.#resolvers.set(kind, resolve)
  }

  unregisterResolver(kind: PatientChannelScopeKind): void {
    this.#resolvers.delete(kind)
  }

  #subject(target: PatientChannelTarget, issuer?: ActorContext) {
    const { workspaceId, epoch, scopeKind } = target
    const ws = this.#unit.workspaces.getWorkspaceState(workspaceId)
    if (ws?.activeEpoch !== epoch) return undefined
    const scenarioRunId = this.#unit.workspaces.getActiveScenarioRunId(workspaceId, epoch)
    if (scenarioRunId === undefined) return undefined
    const resolved = this.#resolvers.get(scopeKind)?.(target, issuer)
    if (resolved === undefined || (issuer !== undefined && !resolved.canIssue)) return undefined
    const patient = this.#unit.fhir.tryRead({ workspaceId, epoch }, 'Patient', resolved.patientId)
    if (patient === undefined || patient.active === false || isDeceased(patient)) return undefined
    const nowIso = this.#virtualTimeForEpoch?.({ workspaceId, epoch, scenarioRunId }) ?? this.#now().toISOString()
    if (!resolved.visitDate) return undefined
    const expiresAt = new Date(Date.parse(`${resolved.visitDate}T00:00:00+08:00`) + 86_400_000).toISOString()
    if (Date.parse(nowIso) >= Date.parse(expiresAt)) return undefined
    return { ...resolved, scenarioRunId, now: nowIso, expiresAt }
  }

  issue(actor: ActorContext, input: PatientChannelScope, idempotencyKey: string) {
    let entryToken: string | undefined
    const receipt = this.#unit.commands.execute({
      context: actor,
      operation: 'identity.patient-channel.entry.issue',
      idempotencyKey,
      expectedVersions: {},
      contextRequirement: 'active',
      input,
      dataSchema: issueEntryDataSchema,
      authorize: () => {
        if (actor.agentGrantId !== undefined || actor.actorId.startsWith('system:')) {
          denied()
        }
      },
    }, () => {
      const { workspaceId, epoch } = actor
      const subject = this.#subject({ ...input, workspaceId, epoch }, actor) ?? denied()
      const sessionId = randomUUID()
      entryToken = randomCredential()
      this.#repository.replace(
        { workspaceId, epoch, patientId: subject.patientId, ...input },
        sessionId,
        sha256Hex(entryToken),
        subject.now,
        subject.expiresAt,
      )
      return {
        data: { sessionId, expiresAt: subject.expiresAt },
        effects: [{ kind: 'created' as const, reference: `PatientChannelSession/${sessionId}`, versionId: '1' }],
      }
    })
    if (entryToken === undefined) return receipt
    const entryPath = `/p/previsit#${entryToken}`
    const entryUrl = this.#publicOrigin === undefined
      ? undefined
      : new URL(entryPath, this.#publicOrigin).toString()
    return {
      ...receipt,
      entryToken,
      entryPath,
      ...(entryUrl === undefined ? {} : { entryUrl }),
    }
  }

  #evictTrial(sessionId: string): void {
    const removed = this.#trials.get(sessionId)
    if (removed === undefined) return
    this.#trials.delete(sessionId)
    for (const listener of this.#trialEvictionListeners) {
      try {
        listener(sessionId)
      } catch {
        // Eviction hooks must never disrupt subsequent trial issuance.
      }
    }
  }

  #pruneExpiredTrials(nowMs: number): void {
    for (const [sessionId, record] of this.#trials) {
      if (nowMs >= Date.parse(record.expiresAt)) {
        this.#evictTrial(sessionId)
      }
    }
  }

  #allocateTrialSlot(): number {
    const usedSlots = new Set(Array.from(this.#trials.values(), record => record.slotNumber))
    for (let slot = 1; slot <= PREVISIT_TRIAL_MAX_SLOTS; slot += 1) {
      if (!usedSlots.has(slot)) return slot
    }
    let oldest: TrialSessionRecord | undefined
    for (const record of this.#trials.values()) {
      if (oldest === undefined || record.sequence < oldest.sequence) {
        oldest = record
      }
    }
    if (oldest === undefined) return 1
    const recycledSlot = oldest.slotNumber
    this.#evictTrial(oldest.sessionId)
    return recycledSlot
  }

  onTrialSessionEvicted(listener: (sessionId: string) => void): () => void {
    this.#trialEvictionListeners.add(listener)
    return () => {
      this.#trialEvictionListeners.delete(listener)
    }
  }

  clearTrialSessions(): void {
    for (const sessionId of Array.from(this.#trials.keys())) {
      this.#evictTrial(sessionId)
    }
  }

  issueTrial(input: {
    readonly profile?: PrevisitTrialProfileId | undefined
    readonly source: string
  }): PrevisitTrialIssueResponse {
    if (!this.#trialEntryEnabled) {
      throw new IdentityError('PATIENT_CHANNEL_SCOPE_DENIED', '当前环境未启用免挂号预问诊试用入口')
    }
    this.#limit(`trial-source:${input.source}`, 60)
    const ws = this.#unit.workspaces.getWorkspaceState(TRIAL_WORKSPACE_ID)
    const epoch = ws?.activeEpoch ?? undefined
    const scenarioRunId = epoch === undefined
      ? undefined
      : this.#unit.workspaces.getActiveScenarioRunId(TRIAL_WORKSPACE_ID, epoch)
    if (epoch === undefined || scenarioRunId === undefined) denied()

    const resolved = resolvePrevisitTrialProfile(input.profile)
    const nowDate = this.#now()
    const nowMs = nowDate.getTime()
    this.#pruneExpiredTrials(nowMs)

    const slotNumber = this.#allocateTrialSlot()
    const sessionId = randomUUID()
    const entryToken = randomCredential()
    const expiresAt = new Date(nowMs + 86_400_000).toISOString()
    const visitDate = formatShanghaiDate(nowDate)

    this.#trials.set(sessionId, {
      sequence: ++this.#nextTrialSequence,
      slotNumber,
      workspaceId: TRIAL_WORKSPACE_ID,
      epoch,
      scenarioRunId,
      sessionId,
      patientId: `trial-patient:${sessionId}`,
      scopeId: `trial:slot-${slotNumber}:${sessionId}`,
      departmentId: resolved.departmentId,
      departmentNameZh: resolved.nameZh,
      departmentNameEn: resolved.nameEn,
      profile: resolved.profile,
      visitDate,
      expiresAt,
      entryHash: sha256Hex(entryToken),
      writeCount: 0,
    })

    return previsitTrialIssueResponseSchema.parse({
      entryToken,
      entryPath: `/p/previsit#${entryToken}`,
      sessionId,
      expiresAt,
      slotNumber,
      activeCount: this.#trials.size,
      maxSlots: PREVISIT_TRIAL_MAX_SLOTS,
      profile: resolved.profile,
      departmentNameZh: resolved.nameZh,
    })
  }

  #findTrialByEntryHash(entryHash: string): TrialSessionRecord | undefined {
    for (const record of this.#trials.values()) {
      if (record.entryHash === entryHash && record.exchangedAt === undefined) {
        return record
      }
    }
    return undefined
  }

  #authenticateTrialRecord(
    record: TrialSessionRecord,
    cookie: string,
    usage?: 'write',
  ): PatientChannelSession {
    const nowDate = this.#now()
    if (nowDate.getTime() >= Date.parse(record.expiresAt)) {
      this.#evictTrial(record.sessionId)
      invalid()
    }
    if (!cookie || record.cookieHash === undefined || sha256Hex(cookie) !== record.cookieHash) {
      invalid()
    }
    const ws = this.#unit.workspaces.getWorkspaceState(record.workspaceId)
    const activeScenarioRunId = ws?.activeEpoch === record.epoch
      ? this.#unit.workspaces.getActiveScenarioRunId(record.workspaceId, record.epoch)
      : undefined
    if (activeScenarioRunId !== record.scenarioRunId) {
      this.#evictTrial(record.sessionId)
      invalid()
    }
    if (usage === 'write') {
      this.#limit(`write:${record.sessionId}`, 30)
      if (record.writeCount >= 300) limited()
      record.writeCount += 1
    }
    return {
      workspaceId: record.workspaceId,
      epoch: record.epoch,
      scenarioRunId: record.scenarioRunId,
      patientId: record.patientId,
      scopeKind: 'previsit',
      scopeId: record.scopeId,
      sessionId: record.sessionId,
      expiresAt: record.expiresAt,
      departmentId: record.departmentId,
      visitDate: record.visitDate,
      now: nowDate.toISOString(),
      trial: {
        slotNumber: record.slotNumber,
        activeCount: this.#trials.size,
        maxSlots: PREVISIT_TRIAL_MAX_SLOTS,
        profile: record.profile,
        departmentNameZh: record.departmentNameZh,
        departmentNameEn: record.departmentNameEn,
      },
    }
  }

  #lookup(secret: string, kind: 'entry' | 'cookie') {
    if (!secret) invalid()
    const session = this.#repository.find(sha256Hex(secret), kind) ?? invalid()
    const subject = this.#subject(session) ?? invalid()
    if (Date.parse(subject.now) >= Date.parse(session.expiresAt) || subject.patientId !== session.patientId) {
      invalid()
    }
    return { session, subject }
  }

  exchange(entryToken: string, source: string): PatientChannelExchangeResult {
    this.#limit(`source:${source}`, 60)
    const entryHash = sha256Hex(entryToken)
    this.#limit(`credential:${entryHash}`, 6)
    const trial = entryToken ? this.#findTrialByEntryHash(entryHash) : undefined
    if (trial !== undefined) {
      const nowDate = this.#now()
      if (nowDate.getTime() >= Date.parse(trial.expiresAt)) {
        this.#evictTrial(trial.sessionId)
        invalid()
      }
      const cookie = randomCredential()
      trial.exchangedAt = nowDate.toISOString()
      trial.cookieHash = sha256Hex(cookie)
      return {
        cookie,
        cookieName: trialCookieName(trial.slotNumber),
        pageId: trial.sessionId,
        data: patientSessionSchema.parse({
          scopeKind: 'previsit',
          scopeId: trial.scopeId,
          expiresAt: trial.expiresAt,
        }),
      }
    }
    return this.#unit.runInTransaction(() => {
      const { session, subject } = this.#lookup(entryToken, 'entry')
      const cookie = randomCredential()
      const { scopeKind, scopeId, expiresAt } = session
      if (!this.#repository.exchange(sha256Hex(entryToken), sha256Hex(cookie), subject.now)) {
        invalid()
      }
      this.#unit.commands.recordAuditEvent(
        createPatientChannelAuditActor({
          workspaceId: session.workspaceId,
          epoch: session.epoch,
          scenarioRunId: subject.scenarioRunId,
        }),
        'identity.patient-channel.entry.exchange',
        { sessionId: session.sessionId, scopeKind, scopeId },
        'success',
        {
          action: 'E',
          entityReference: `PatientChannelSession/${session.sessionId}`,
          entityRole: 'patient-channel-session',
        },
      )
      return {
        cookie,
        cookieName: 'cm_patient',
        pageId: session.sessionId,
        data: patientSessionSchema.parse({ scopeKind, scopeId, expiresAt }),
      }
    })
  }

  authenticate(cookie: string, pageId: string, usage?: 'write'): PatientChannelSession {
    const trial = pageId ? this.#trials.get(pageId) : undefined
    if (trial !== undefined) {
      return this.#authenticateTrialRecord(trial, cookie, usage)
    }
    const { session, subject } = this.#lookup(cookie, 'cookie')
    if (!pageId || pageId !== session.sessionId) denied()
    if (usage === 'write') {
      this.#limit(`write:${session.sessionId}`, 30)
      if (!this.#repository.consumeWrite(session)) limited()
    }
    return {
      workspaceId: session.workspaceId,
      epoch: session.epoch,
      scenarioRunId: subject.scenarioRunId,
      patientId: session.patientId,
      scopeKind: session.scopeKind,
      scopeId: session.scopeId,
      sessionId: session.sessionId,
      expiresAt: session.expiresAt,
      departmentId: subject.departmentId,
      visitDate: subject.visitDate,
      now: subject.now,
    }
  }

  authenticateCookieHeader(cookieHeader: string, pageId: string, usage?: 'write'): PatientChannelSession {
    const trial = pageId ? this.#trials.get(pageId) : undefined
    if (trial !== undefined) {
      const cookie = readCookieFromHeader(cookieHeader, trialCookieName(trial.slotNumber))
      return this.#authenticateTrialRecord(trial, cookie, usage)
    }
    const cookie = readCookieFromHeader(cookieHeader, 'cm_patient')
    return this.authenticate(cookie, pageId, usage)
  }
}
